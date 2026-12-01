import { useCallback, useEffect, useRef, useState } from "react";
import { CallDismissRegular, CallRegular, MicOffRegular, MicRegular, Speaker2Regular } from "@fluentui/react-icons";
import { api } from "../../api";
import { useI18n } from "../../lib/i18n";
import { PcmCallAudioBridge } from "../../lib/pcmAudio";
import { Button, Input, Tag, message } from "../ui";
import type { DeviceDetail } from "./types";

interface NormalizedCall {
  id: string;
  number: string;
  direction: "inbound" | "outbound";
  state: "active" | "dialing" | "alerting" | "ringing" | "held";
}

interface CallsApiResponse {
  device_id?: string;
  transport?: string;
  calls?: Array<Record<string, unknown>>;
}

function normalizeCalls(rawCalls: Array<Record<string, unknown>> | undefined): NormalizedCall[] {
  if (!Array.isArray(rawCalls)) return [];
  const out: NormalizedCall[] = [];
  for (const item of rawCalls) {
    // 3GPP TS 27.007 +CLCC mode: 0=voice, 1=data, 2=fax. Ignore non-voice bearers.
    if (typeof item.mode === "number" && item.mode !== 0) {
      continue;
    }
    const rawState = item.state;
    let state: NormalizedCall["state"] | null = null;
    if (typeof rawState === "number") {
      if (rawState === 0) state = "active";
      else if (rawState === 1) state = "held";
      else if (rawState === 2) state = "dialing";
      else if (rawState === 3) state = "alerting";
      else if (rawState === 4 || rawState === 5) state = "ringing";
    } else if (typeof rawState === "string") {
      const s = rawState.toLowerCase();
      if (s === "active" || s === "connected") state = "active";
      else if (s === "dialing") state = "dialing";
      else if (s === "alerting" || s === "ringing_remote") state = "alerting";
      else if (s === "ringing" || s === "incoming") state = "ringing";
      else if (s === "held") state = "held";
    }
    if (!state) continue;

    const rawDir = item.direction;
    const direction: NormalizedCall["direction"] =
      rawDir === 1 || rawDir === "inbound" || rawDir === "incoming" ? "inbound" : "outbound";

    const number = String(item.number || item.peer || "--");
    const id = String(item.id || item.index || "active");
    out.push({ id, number, direction, state });
  }
  return out;
}

function buildMediaWsUrl(deviceId: string, callId: string): string {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}/api/devices/${encodeURIComponent(deviceId)}/calls/media?call_id=${encodeURIComponent(callId)}`;
}

export function VoiceCallPanel({ device }: { device: DeviceDetail }) {
  const { t } = useI18n();
  const [dialNumber, setDialNumber] = useState("");
  const [calls, setCalls] = useState<NormalizedCall[]>([]);
  const [transport, setTransport] = useState<string>("cellular");
  const [unsupported, setUnsupported] = useState(false);
  const [busy, setBusy] = useState(false);
  const [audioConnected, setAudioConnected] = useState(false);
  const [muted, setMuted] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);

  const bridgeRef = useRef<PcmCallAudioBridge | null>(null);
  const activeCall = calls[0] ?? null;
  const isVowifiReady = !!device.vowifiRuntime?.imsReady;
  const canCall = !device.flightMode || isVowifiReady;

  const stopAudio = useCallback(() => {
    if (bridgeRef.current) {
      bridgeRef.current.stop();
      bridgeRef.current = null;
    }
    setAudioConnected(false);
  }, []);

  const startAudio = useCallback(async (callId: string) => {
    if (!device.id) return;
    if (bridgeRef.current?.isConnected()) return;
    const bridge = new PcmCallAudioBridge({
      onStateChange: (connected) => setAudioConnected(connected),
      onError: (msg) => message.warning(msg),
    });
    bridge.setMuted(muted);
    bridgeRef.current = bridge;
    try {
      await bridge.start(buildMediaWsUrl(device.id, callId || "cellular"));
    } catch (err) {
      stopAudio();
      message.error(err instanceof Error ? err.message : t("无法开启网页语音通道"));
    }
  }, [device.id, muted, stopAudio, t]);

  const fetchCalls = useCallback(async () => {
    if (!device.id || !canCall) {
      setCalls([]);
      return;
    }
    try {
      const res = await api<CallsApiResponse>(`/devices/${encodeURIComponent(device.id)}/calls`);
      setUnsupported(false);
      setTransport(res.transport || "cellular");
      const nextCalls = normalizeCalls(res.calls);
      setCalls(nextCalls);
      if (nextCalls.length === 0 && bridgeRef.current) {
        stopAudio();
      }
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === "clcc_unsupported" || code === "vowifi_voice_unavailable") {
        setUnsupported(true);
      }
    }
  }, [canCall, device.id, stopAudio]);

  useEffect(() => {
    void fetchCalls();
    if (!canCall || unsupported) return;
    const timer = window.setInterval(() => {
      void fetchCalls();
    }, 2000);
    return () => window.clearInterval(timer);
  }, [canCall, unsupported, fetchCalls]);

  useEffect(() => {
    if (activeCall?.state === "active") {
      const timer = window.setInterval(() => setElapsedSec((prev) => prev + 1), 1000);
      return () => window.clearInterval(timer);
    }
    setElapsedSec(0);
  }, [activeCall?.state, activeCall?.id]);

  useEffect(() => () => stopAudio(), [stopAudio]);

  const handleDial = async () => {
    const num = dialNumber.trim();
    if (!num) {
      message.warning(t("请输入要拨打的号码"));
      return;
    }
    setBusy(true);
    try {
      const res = await api<{ call_id?: string }>(`/devices/${encodeURIComponent(device.id)}/calls/dial`, {
        method: "POST",
        body: { number: num },
      });
      await startAudio(res?.call_id || "cellular");
      await fetchCalls();
    } catch (err) {
      message.error(err instanceof Error ? err.message : t("拨号失败"));
    } finally {
      setBusy(false);
    }
  };

  const handleAnswer = async () => {
    setBusy(true);
    try {
      await api(`/devices/${encodeURIComponent(device.id)}/calls/answer`, {
        method: "POST",
        body: { call_id: activeCall?.id || "" },
      });
      await startAudio(activeCall?.id || "cellular");
      await fetchCalls();
    } catch (err) {
      message.error(err instanceof Error ? err.message : t("接听失败"));
    } finally {
      setBusy(false);
    }
  };

  const handleHangup = async () => {
    setBusy(true);
    stopAudio();
    try {
      await api(`/devices/${encodeURIComponent(device.id)}/calls/hangup`, {
        method: "POST",
        body: { call_id: activeCall?.id || "" },
      });
      await fetchCalls();
    } catch (err) {
      message.error(err instanceof Error ? err.message : t("挂断失败"));
    } finally {
      setBusy(false);
    }
  };

  const toggleMute = () => {
    const next = !muted;
    setMuted(next);
    bridgeRef.current?.setMuted(next);
  };

  const formatDuration = (sec: number) => {
    const m = Math.floor(sec / 60).toString().padStart(2, "0");
    const s = (sec % 60).toString().padStart(2, "0");
    return `${m}:${s}`;
  };

  if (unsupported) {
    return null;
  }

  return (
    <div className="ui-panel-muted p-4">
      <div className="mb-3 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <CallRegular className="text-[16px] text-indigo-500" />
          <span className="text-xs font-bold uppercase tracking-wider text-gray-500">{t("语音通话")}</span>
          <Tag type={transport === "vowifi" ? "primary" : "success"}>
            {transport === "vowifi" ? "VoWiFi" : "VoLTE / 蜂窝"}
          </Tag>
        </div>
        {audioConnected ? (
          <Tag type="success">{t("网页语音已连接")}</Tag>
        ) : null}
      </div>

      {!canCall ? (
        <div className="text-xs text-gray-500 dark:text-gray-400">
          {t("当前处于飞行模式且 VoWiFi 未就绪，请先关闭飞行模式后再拨打或接听电话。")}
        </div>
      ) : activeCall ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-indigo-200/70 bg-indigo-50/50 p-3 dark:border-indigo-500/30 dark:bg-indigo-950/20">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="font-mono text-sm font-bold text-gray-900 dark:text-gray-100">{activeCall.number}</span>
              <Tag type={activeCall.state === "ringing" ? "warning" : activeCall.state === "active" ? "success" : "primary"}>
                {activeCall.state === "ringing"
                  ? t("来电振铃")
                  : activeCall.state === "dialing"
                    ? t("拨号中")
                    : activeCall.state === "alerting"
                      ? t("对方响铃中")
                      : `${t("通话中")} ${formatDuration(elapsedSec)}`}
              </Tag>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {activeCall.state === "ringing" ? (
              <Button variant="primary" size="small" icon={<CallRegular />} loading={busy} onClick={() => void handleAnswer()}>
                {t("接听")}
              </Button>
            ) : null}
            {activeCall.state === "active" && !audioConnected ? (
              <Button size="small" icon={<Speaker2Regular />} onClick={() => void startAudio(activeCall.id)}>
                {t("开启网页语音")}
              </Button>
            ) : null}
            {audioConnected ? (
              <Button size="small" icon={muted ? <MicOffRegular /> : <MicRegular />} onClick={toggleMute}>
                {muted ? t("已静音") : t("静音")}
              </Button>
            ) : null}
            <Button variant="danger" size="small" icon={<CallDismissRegular />} loading={busy} onClick={() => void handleHangup()}>
              {activeCall.state === "ringing" ? t("拒接") : t("挂断")}
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <div className="min-w-[200px] flex-1">
            <Input
              value={dialNumber}
              onChange={(e) => setDialNumber(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleDial();
              }}
              placeholder={t("输入电话号码，例如 +8613800138000 或 10010")}
              disabled={busy}
            />
          </div>
          <Button variant="primary" icon={<CallRegular />} loading={busy} onClick={() => void handleDial()}>
            {t("拨打电话")}
          </Button>
        </div>
      )}
    </div>
  );
}
