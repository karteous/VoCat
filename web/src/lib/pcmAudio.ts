const TARGET_SAMPLE_RATE = 8000;
const RING_BUFFER_CAPACITY = 8000 * 2; // 2 seconds at 8 kHz
const PLAYBACK_PREBUFFER_SAMPLES = 640; // 80 ms at 8 kHz
const UPLINK_FRAME_SAMPLES = 320; // 40 ms at 8 kHz (640 bytes)

export interface PcmAudioCallbacks {
  onStateChange?: (connected: boolean) => void;
  onError?: (message: string) => void;
}

export class PcmCallAudioBridge {
  private ws: WebSocket | null = null;
  private audioCtx: AudioContext | null = null;
  private micStream: MediaStream | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private processor: ScriptProcessorNode | null = null;
  private muted = false;
  private closed = false;

  // Simple ring buffer storing 8 kHz float samples [-1, 1] for downlink playback.
  private ring = new Float32Array(RING_BUFFER_CAPACITY);
  private readPos = 0;
  private writePos = 0;
  private buffered = 0;
  private playPhase = 0;
  private playing = false;
  private uplinkBuf = new Int16Array(UPLINK_FRAME_SAMPLES);
  private uplinkPos = 0;

  private callbacks: PcmAudioCallbacks;

  constructor(callbacks: PcmAudioCallbacks = {}) {
    this.callbacks = callbacks;
  }

  setMuted(muted: boolean) {
    this.muted = muted;
  }

  isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  async start(wsUrl: string): Promise<void> {
    this.stop();
    this.closed = false;

    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("当前浏览器环境不支持麦克风采集（外网请确保使用 HTTPS 访问）");
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      video: false,
    });
    if (this.closed) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    this.micStream = stream;

    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new AudioCtx();
    if (ctx.state === "suspended") {
      await ctx.resume();
    }
    this.audioCtx = ctx;

    const ws = new WebSocket(wsUrl);
    ws.binaryType = "arraybuffer";
    this.ws = ws;

    ws.onopen = () => {
      if (!this.closed) {
        this.callbacks.onStateChange?.(true);
      }
    };

    ws.onmessage = (event) => {
      if (!(event.data instanceof ArrayBuffer) || event.data.byteLength < 2) {
        return;
      }
      const view = new Int16Array(event.data);
      this.enqueueDownlink(view);
    };

    ws.onerror = () => {
      if (!this.closed) {
        this.callbacks.onError?.("语音音频通道连接异常");
      }
    };

    ws.onclose = () => {
      if (!this.closed) {
        this.callbacks.onStateChange?.(false);
      }
    };

    const source = ctx.createMediaStreamSource(stream);
    const processor = ctx.createScriptProcessor(2048, 1, 1);
    const inputRate = ctx.sampleRate;
    const ratio = inputRate / TARGET_SAMPLE_RATE;
    let micPhase = 0;

    processor.onaudioprocess = (event) => {
      const inBuf = event.inputBuffer.getChannelData(0);
      const outBuf = event.outputBuffer.getChannelData(0);

      // 1. Uplink: boxcar anti-aliased downsample to 8 kHz 16-bit signed PCM, framed in 640B chunks.
      if (ws.readyState === WebSocket.OPEN && !this.muted) {
        while (micPhase < inBuf.length) {
          const start = Math.floor(micPhase);
          const end = Math.min(inBuf.length, Math.max(start + 1, Math.floor(micPhase + ratio)));
          let sum = 0;
          for (let j = start; j < end; j++) {
            sum += inBuf[j];
          }
          const avg = Math.max(-1, Math.min(1, sum / (end - start)));
          this.uplinkBuf[this.uplinkPos++] = avg < 0 ? avg * 0x8000 : avg * 0x7fff;
          if (this.uplinkPos >= UPLINK_FRAME_SAMPLES) {
            ws.send(this.uplinkBuf.slice().buffer);
            this.uplinkPos = 0;
          }
          micPhase += ratio;
        }
        micPhase -= inBuf.length;
        if (micPhase < 0) micPhase = 0;
      } else {
        micPhase = 0;
        this.uplinkPos = 0;
      }

      // 2. Downlink: upsample buffered 8 kHz samples to AudioContext sampleRate.
      const step = TARGET_SAMPLE_RATE / inputRate;
      for (let i = 0; i < outBuf.length; i++) {
        if (!this.playing) {
          outBuf[i] = 0;
          continue;
        }
        if (this.buffered <= 0) {
          this.playing = false;
          outBuf[i] = 0;
          continue;
        }
        const curr = this.ring[this.readPos];
        const nextPos = (this.readPos + 1) % RING_BUFFER_CAPACITY;
        const next = this.buffered > 1 ? this.ring[nextPos] : curr;
        outBuf[i] = curr + (next - curr) * this.playPhase;

        this.playPhase += step;
        while (this.playPhase >= 1 && this.buffered > 0) {
          this.playPhase -= 1;
          this.readPos = (this.readPos + 1) % RING_BUFFER_CAPACITY;
          this.buffered--;
        }
      }
    };

    source.connect(processor);
    processor.connect(ctx.destination);
    this.micSource = source;
    this.processor = processor;
  }

  private enqueueDownlink(samples: Int16Array) {
    for (let i = 0; i < samples.length; i++) {
      if (this.buffered >= RING_BUFFER_CAPACITY) {
        // Drop oldest sample on overflow to keep latency low.
        this.readPos = (this.readPos + 1) % RING_BUFFER_CAPACITY;
        this.buffered--;
      }
      this.ring[this.writePos] = samples[i] / 32768;
      this.writePos = (this.writePos + 1) % RING_BUFFER_CAPACITY;
      this.buffered++;
    }
    if (!this.playing && this.buffered >= PLAYBACK_PREBUFFER_SAMPLES) {
      this.playing = true;
    }
  }

  stop() {
    this.closed = true;
    if (this.processor) {
      this.processor.disconnect();
      this.processor.onaudioprocess = null;
      this.processor = null;
    }
    if (this.micSource) {
      this.micSource.disconnect();
      this.micSource = null;
    }
    if (this.micStream) {
      this.micStream.getTracks().forEach((t) => t.stop());
      this.micStream = null;
    }
    if (this.audioCtx) {
      void this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // Ignore close errors.
      }
      this.ws = null;
    }
    this.readPos = 0;
    this.writePos = 0;
    this.buffered = 0;
    this.playPhase = 0;
    this.playing = false;
    this.uplinkPos = 0;
    this.callbacks.onStateChange?.(false);
  }
}
