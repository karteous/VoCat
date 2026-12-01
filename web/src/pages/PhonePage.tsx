import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDownLeftRegular,
  ArrowSyncRegular,
  ArrowUpRightRegular,
  BackspaceRegular,
  CallDismissRegular,
  CallRegular,
  DeleteRegular,
  ArrowDownloadRegular,
  MicOffRegular,
  MicRegular,
  RecordRegular,
  Speaker2Regular,
} from "@fluentui/react-icons";
import { api } from "../api";
import { useI18n } from "../lib/i18n";
import { PcmCallAudioBridge } from "../lib/pcmAudio";
import { message } from "../components/ui";
import type { DevicesResponse, DeviceListItem } from "../types";

interface NormalizedCall {
  id: string;
  number: string;
  direction: "inbound" | "outbound";
  state: "active" | "dialing" | "alerting" | "ringing" | "held";
}

interface CallRecordItem {
  id: number;
  deviceId: string;
  deviceName: string;
  localNumber: string;
  peerNumber: string;
  direction: string;
  transport: string;
  status: string;
  startedAt: number;
  endedAt: number;
  durationSeconds: number;
  recordingFile: string;
  recordingBytes: number;
  hasRecording: boolean;
}

const KEYPAD_ROWS: Array<Array<{ digit: string; sub: string }>> = [
  [
    { digit: "1", sub: " " },
    { digit: "2", sub: "ABC" },
    { digit: "3", sub: "DEF" },
  ],
  [
    { digit: "4", sub: "GHI" },
    { digit: "5", sub: "JKL" },
    { digit: "6", sub: "MNO" },
  ],
  [
    { digit: "7", sub: "PQRS" },
    { digit: "8", sub: "TUV" },
    { digit: "9", sub: "WXYZ" },
  ],
  [
    { digit: "*", sub: "" },
    { digit: "0", sub: "+" },
    { digit: "#", sub: "" },
  ],
];

const DTMF_FREQS: Record<string, [number, number]> = {
  "1": [697, 1209],
  "2": [697, 1336],
  "3": [697, 1477],
  "4": [770, 1209],
  "5": [770, 1336],
  "6": [770, 1477],
  "7": [852, 1209],
  "8": [852, 1336],
  "9": [852, 1477],
  "*": [941, 1209],
  "0": [941, 1336],
  "#": [941, 1477],
};

function playDtmfTone(digit: string) {
  const pair = DTMF_FREQS[digit];
  if (!pair) return;
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new AudioCtx();
    const osc1 = ctx.createOscillator();
    const osc2 = ctx.createOscillator();
    const gain = ctx.createGain();
    osc1.frequency.value = pair[0];
    osc2.frequency.value = pair[1];
    gain.gain.setValueAtTime(0.05, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.11);
    osc1.connect(gain);
    osc2.connect(gain);
    gain.connect(ctx.destination);
    osc1.start();
    osc2.start();
    osc1.stop(ctx.currentTime + 0.12);
    osc2.stop(ctx.currentTime + 0.12);
    window.setTimeout(() => void ctx.close().catch(() => {}), 200);
  } catch {
    // Ignore audio context autoplay restrictions.
  }
}

function normalizeCalls(rawCalls: Array<Record<string, unknown>> | undefined): NormalizedCall[] {
  if (!Array.isArray(rawCalls)) return [];
  const out: NormalizedCall[] = [];
  for (const item of rawCalls) {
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

function buildMediaWsUrl(deviceId: string, callId: string, recordId?: number): string {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const params = new URLSearchParams({ call_id: callId });
  if (recordId && recordId > 0) params.set("record_id", String(recordId));
  return `${proto}//${window.location.host}/api/devices/${encodeURIComponent(deviceId)}/calls/media?${params.toString()}`;
}

function formatDuration(sec: number): string {
  const m = Math.floor(sec / 60).toString().padStart(2, "0");
  const s = (sec % 60).toString().padStart(2, "0");
  return `${m}:${s}`;
}

function formatRecordTime(unixSec: number): string {
  if (!unixSec) return "--";
  const d = new Date(unixSec * 1000);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const timeStr = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (sameDay) return timeStr;
  return `${d.getMonth() + 1}/${d.getDate()} ${timeStr}`;
}

function deviceLineInfo(d: DeviceListItem) {
  const localNumber = d.modem?.phoneNumber || d.vowifiRuntime?.localPhone || "";
  const vowifiReady = !!d.vowifiRuntime?.imsReady;
  const offline = !d.controlOnline && !vowifiReady;
  const flightBlocked = !!d.flightMode && !vowifiReady;
  const transport = vowifiReady ? "vowifi" : "cellular";
  const ready = !offline && !flightBlocked;
  const label = d.name || d.id;
  const carrier = d.modem?.operator || d.vowifiRuntime?.carrierProfile || "";
  return { localNumber, vowifiReady, offline, flightBlocked, transport, ready, label, carrier };
}

export default function PhonePage() {
  const { t } = useI18n();
  const [devices, setDevices] = useState<DeviceListItem[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>("");
  const [dialNumber, setDialNumber] = useState("");
  const [calls, setCalls] = useState<NormalizedCall[]>([]);
  const [busy, setBusy] = useState(false);
  const [audioConnected, setAudioConnected] = useState(false);
  const [muted, setMuted] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [records, setRecords] = useState<CallRecordItem[]>([]);
  const [recordsLoading, setRecordsLoading] = useState(false);
  const [filter, setFilter] = useState<"all" | "outbound" | "inbound" | "recording">("all");
  const [mobileTab, setMobileTab] = useState<"dialer" | "history">("dialer");

  const bridgeRef = useRef<PcmCallAudioBridge | null>(null);
  const activeRecordIdRef = useRef<number>(0);

  const selectedDevice = useMemo(
    () => devices.find((d) => d.id === selectedDeviceId) || devices[0] || null,
    [devices, selectedDeviceId],
  );
  const selectedLine = selectedDevice ? deviceLineInfo(selectedDevice) : null;
  const activeCall = calls[0] ?? null;

  const loadDevices = useCallback(async () => {
    try {
      const res = await api<DevicesResponse>("/devices");
      const list = Array.isArray(res.devices) ? res.devices : [];
      setDevices(list);
      setSelectedDeviceId((prev) => {
        if (prev && list.some((d) => d.id === prev)) return prev;
        const firstReady = list.find((d) => deviceLineInfo(d).ready);
        return (firstReady || list[0])?.id || "";
      });
    } catch {
      // Ignore silent refresh error.
    }
  }, []);

  const loadRecords = useCallback(async () => {
    setRecordsLoading(true);
    try {
      const res = await api<{ records?: CallRecordItem[] }>("/call-records?limit=100");
      setRecords(Array.isArray(res.records) ? res.records : []);
    } catch {
      // Ignore load error.
    } finally {
      setRecordsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadDevices();
    void loadRecords();
    const timer = window.setInterval(() => void loadDevices(), 8000);
    return () => window.clearInterval(timer);
  }, [loadDevices, loadRecords]);

  const stopAudio = useCallback(() => {
    if (bridgeRef.current) {
      bridgeRef.current.stop();
      bridgeRef.current = null;
    }
    setAudioConnected(false);
  }, []);

  const startAudio = useCallback(
    async (deviceId: string, callId: string, recordId?: number) => {
      if (!deviceId) return;
      if (bridgeRef.current?.isConnected()) return;
      const bridge = new PcmCallAudioBridge({
        onStateChange: (connected) => {
          setAudioConnected(connected);
          if (!connected) {
            window.setTimeout(() => void loadRecords(), 600);
          }
        },
        onError: (msg) => message.warning(msg),
      });
      bridge.setMuted(muted);
      bridgeRef.current = bridge;
      try {
        await bridge.start(buildMediaWsUrl(deviceId, callId || "cellular", recordId));
      } catch (err) {
        stopAudio();
        message.error(err instanceof Error ? err.message : t("无法开启网页语音通道"));
      }
    },
    [loadRecords, muted, stopAudio, t],
  );

  const fetchCalls = useCallback(async () => {
    if (!selectedDevice || !selectedLine?.ready) {
      setCalls([]);
      return;
    }
    try {
      const res = await api<{ calls?: Array<Record<string, unknown>> }>(
        `/devices/${encodeURIComponent(selectedDevice.id)}/calls`,
      );
      const nextCalls = normalizeCalls(res.calls);
      setCalls(nextCalls);
      if (nextCalls.length === 0 && bridgeRef.current) {
        stopAudio();
        activeRecordIdRef.current = 0;
        void loadRecords();
      }
    } catch {
      // Ignore capability/transient poll errors.
    }
  }, [loadRecords, selectedDevice, selectedLine?.ready, stopAudio]);

  useEffect(() => {
    void fetchCalls();
    if (!selectedDevice || !selectedLine?.ready) return;
    const timer = window.setInterval(() => void fetchCalls(), 2000);
    return () => window.clearInterval(timer);
  }, [fetchCalls, selectedDevice, selectedLine?.ready]);

  useEffect(() => {
    if (activeCall?.state === "active") {
      const timer = window.setInterval(() => setElapsedSec((prev) => prev + 1), 1000);
      return () => window.clearInterval(timer);
    }
    setElapsedSec(0);
  }, [activeCall?.state, activeCall?.id]);

  useEffect(() => () => stopAudio(), [stopAudio]);

  const handleDial = async (targetNumber?: string) => {
    const num = (targetNumber ?? dialNumber).trim();
    if (!selectedDevice) {
      message.warning(t("请先选择拨号线路"));
      return;
    }
    if (!selectedLine?.ready) {
      message.warning(t("当前线路未就绪（离线或处于飞行模式）"));
      return;
    }
    if (!num) {
      message.warning(t("请输入要拨打的号码"));
      return;
    }
    setBusy(true);
    try {
      const res = await api<{ call_id?: string; callId?: string; record_id?: number; recordId?: number }>(
        `/devices/${encodeURIComponent(selectedDevice.id)}/calls/dial`,
        { method: "POST", body: { number: num } },
      );
      const recordId = res?.recordId ?? res?.record_id ?? 0;
      const callId = res?.callId ?? res?.call_id ?? "cellular";
      activeRecordIdRef.current = recordId;
      await startAudio(selectedDevice.id, callId, recordId);
      await fetchCalls();
      void loadRecords();
    } catch (err) {
      message.error(err instanceof Error ? err.message : t("拨号失败"));
    } finally {
      setBusy(false);
    }
  };

  const handleAnswer = async () => {
    if (!selectedDevice) return;
    setBusy(true);
    try {
      const res = await api<{ record_id?: number; recordId?: number }>(
        `/devices/${encodeURIComponent(selectedDevice.id)}/calls/answer`,
        {
          method: "POST",
          body: { call_id: activeCall?.id || "", number: activeCall?.number || "" },
        },
      );
      const recordId = res?.recordId ?? res?.record_id ?? 0;
      activeRecordIdRef.current = recordId;
      await startAudio(selectedDevice.id, activeCall?.id || "cellular", recordId);
      await fetchCalls();
      void loadRecords();
    } catch (err) {
      message.error(err instanceof Error ? err.message : t("接听失败"));
    } finally {
      setBusy(false);
    }
  };

  const handleHangup = async () => {
    if (!selectedDevice) return;
    setBusy(true);
    stopAudio();
    try {
      await api(`/devices/${encodeURIComponent(selectedDevice.id)}/calls/hangup`, {
        method: "POST",
        body: { call_id: activeCall?.id || "" },
      });
      activeRecordIdRef.current = 0;
      await fetchCalls();
      window.setTimeout(() => void loadRecords(), 400);
    } catch (err) {
      message.error(err instanceof Error ? err.message : t("挂断失败"));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteRecord = async (id: number) => {
    try {
      await api(`/call-records/${id}`, { method: "DELETE" });
      setRecords((prev) => prev.filter((r) => r.id !== id));
      message.success(t("已删除通话记录"));
    } catch (err) {
      message.error(err instanceof Error ? err.message : t("删除失败"));
    }
  };

  const toggleMute = () => {
    const next = !muted;
    setMuted(next);
    bridgeRef.current?.setMuted(next);
  };

  const pressDigit = (digit: string) => {
    playDtmfTone(digit);
    setDialNumber((prev) => prev + digit);
  };

  const filteredRecords = useMemo(() => {
    return records.filter((r) => {
      if (filter === "outbound") return r.direction === "outbound";
      if (filter === "inbound") return r.direction === "inbound";
      if (filter === "recording") return r.hasRecording;
      return true;
    });
  }, [records, filter]);

  const glassCard =
    "relative overflow-hidden rounded-[32px] border border-white/40 bg-white/65 shadow-[0_24px_60px_-15px_rgba(15,23,42,0.12),inset_0_1px_1px_rgba(255,255,255,0.7)] backdrop-blur-2xl dark:border-white/15 dark:bg-slate-900/55 dark:shadow-[0_24px_60px_-15px_rgba(0,0,0,0.55),inset_0_1px_1px_rgba(255,255,255,0.12)]";

  const glassKey =
    "flex h-[68px] w-[68px] flex-col items-center justify-center rounded-full border border-white/50 bg-white/55 text-slate-900 shadow-[0_6px_20px_rgba(15,23,42,0.06),inset_0_1px_1px_rgba(255,255,255,0.8)] backdrop-blur-xl transition-all duration-150 hover:bg-white/80 active:scale-90 dark:border-white/15 dark:bg-white/10 dark:text-white dark:shadow-[0_6px_20px_rgba(0,0,0,0.35),inset_0_1px_1px_rgba(255,255,255,0.18)] dark:hover:bg-white/20 select-none";

  return (
    <div className="relative mx-auto max-w-[1280px] space-y-5 pb-8">
      {/* iOS 27 Ambient Liquid Backdrop */}
      <div className="pointer-events-none fixed inset-0 -z-10 overflow-hidden opacity-45 dark:opacity-30">
        <div className="absolute -left-24 top-10 h-96 w-96 rounded-full bg-sky-300/40 blur-[110px] dark:bg-sky-600/25" />
        <div className="absolute right-0 top-1/4 h-96 w-96 rounded-full bg-emerald-300/35 blur-[120px] dark:bg-emerald-600/20" />
        <div className="absolute bottom-0 left-1/3 h-80 w-80 rounded-full bg-indigo-300/30 blur-[110px] dark:bg-indigo-600/20" />
      </div>

      {/* Header + Line Selector (Choose Number) */}
      <div className={`${glassCard} p-4 sm:p-5`}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-semibold tracking-tight text-slate-900 dark:text-white">
              {t("电话")}
            </h1>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              {t("选择本机号码线路拨打或接听，通话自动混音录制")}
            </p>
          </div>
          {/* Mobile Tab Switcher */}
          <div className="flex rounded-full border border-white/40 bg-slate-200/60 p-1 backdrop-blur-xl dark:border-white/10 dark:bg-white/10 lg:hidden">
            <button
              type="button"
              onClick={() => setMobileTab("dialer")}
              className={`rounded-full px-4 py-1.5 text-xs font-medium transition ${
                mobileTab === "dialer"
                  ? "bg-white text-slate-900 shadow-sm dark:bg-white/20 dark:text-white"
                  : "text-slate-600 dark:text-slate-300"
              }`}
            >
              {t("拨号键盘")}
            </button>
            <button
              type="button"
              onClick={() => setMobileTab("history")}
              className={`rounded-full px-4 py-1.5 text-xs font-medium transition ${
                mobileTab === "history"
                  ? "bg-white text-slate-900 shadow-sm dark:bg-white/20 dark:text-white"
                  : "text-slate-600 dark:text-slate-300"
              }`}
            >
              {t("通话记录")}
            </button>
          </div>
        </div>

        {/* Horizontal iOS 27 Line Pills */}
        <div className="mt-4 flex gap-2.5 overflow-x-auto pb-1">
          {devices.length === 0 ? (
            <div className="text-xs text-slate-500 dark:text-slate-400">{t("暂无可用设备线路")}</div>
          ) : (
            devices.map((d) => {
              const info = deviceLineInfo(d);
              const active = selectedDevice?.id === d.id;
              return (
                <button
                  key={d.id}
                  type="button"
                  onClick={() => setSelectedDeviceId(d.id)}
                  className={`flex min-w-[185px] flex-shrink-0 items-center justify-between gap-3 rounded-2xl border px-3.5 py-2.5 text-left transition-all ${
                    active
                      ? "border-sky-400/70 bg-sky-500/15 shadow-[0_4px_16px_rgba(14,165,233,0.18)] dark:border-sky-400/50 dark:bg-sky-400/20"
                      : "border-white/40 bg-white/45 hover:bg-white/70 dark:border-white/10 dark:bg-white/5 dark:hover:bg-white/10"
                  }`}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span
                        className={`h-2 w-2 rounded-full ${
                          info.ready ? "bg-emerald-500 shadow-[0_0_8px_#10b981]" : "bg-slate-400"
                        }`}
                      />
                      <span className="truncate text-xs font-semibold text-slate-900 dark:text-white">
                        {info.label}
                      </span>
                    </div>
                    <div className="mt-0.5 truncate font-mono text-[11px] text-slate-600 dark:text-slate-300">
                      {info.localNumber || info.carrier || d.id}
                    </div>
                  </div>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                      info.offline
                        ? "bg-slate-200/80 text-slate-500 dark:bg-white/10 dark:text-slate-400"
                        : info.flightBlocked
                          ? "bg-amber-500/15 text-amber-600 dark:text-amber-300"
                          : info.vowifiReady
                            ? "bg-sky-500/15 text-sky-600 dark:text-sky-300"
                            : "bg-emerald-500/15 text-emerald-600 dark:text-emerald-300"
                    }`}
                  >
                    {info.offline
                      ? t("离线")
                      : info.flightBlocked
                        ? t("飞行")
                        : info.vowifiReady
                          ? "VoWiFi"
                          : "VoLTE"}
                  </span>
                </button>
              );
            })
          )}
        </div>
      </div>

      {/* Main 2-Column Workspace */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[380px_minmax(0,1fr)]">
        {/* Left: iOS 27 Dialer / Active Call Card */}
        <div className={`${glassCard} flex flex-col justify-between p-6 ${mobileTab === "history" ? "hidden lg:flex" : "flex"}`}>
          {activeCall ? (
            /* Immersive In-Call / Incoming View */
            <div className="flex min-h-[470px] flex-col items-center justify-between py-4 text-center">
              <div className="space-y-2">
                <div className="inline-flex items-center gap-2 rounded-full border border-white/40 bg-white/50 px-3 py-1 text-xs font-medium text-slate-700 backdrop-blur-md dark:border-white/15 dark:bg-white/10 dark:text-slate-200">
                  <span>{selectedLine?.label}</span>
                  <span>·</span>
                  <span>{selectedLine?.vowifiReady ? "VoWiFi" : "VoLTE"}</span>
                </div>
                <div className="pt-2 font-mono text-3xl font-light tracking-tight text-slate-900 dark:text-white">
                  {activeCall.number}
                </div>
                <div className="text-sm font-medium text-slate-500 dark:text-slate-300">
                  {activeCall.state === "ringing"
                    ? t("来电振铃...")
                    : activeCall.state === "dialing"
                      ? t("正在拨号...")
                      : activeCall.state === "alerting"
                        ? t("对方响铃中...")
                        : formatDuration(elapsedSec)}
                </div>
                {audioConnected ? (
                  <div className="mt-2 inline-flex items-center gap-1.5 rounded-full bg-rose-500/15 px-3 py-1 text-xs font-medium text-rose-600 dark:text-rose-300">
                    <span className="h-2 w-2 animate-pulse rounded-full bg-rose-500" />
                    <RecordRegular className="text-sm" />
                    <span>{t("自动录音中")}</span>
                  </div>
                ) : null}
              </div>

              {/* Action Controls */}
              <div className="flex items-center justify-center gap-5">
                {activeCall.state === "active" || audioConnected ? (
                  <button
                    type="button"
                    onClick={toggleMute}
                    className={`${glassKey} !h-16 !w-16 ${
                      muted ? "!bg-slate-900 !text-white dark:!bg-white dark:!text-slate-900" : ""
                    }`}
                    title={muted ? t("取消静音") : t("静音")}
                  >
                    {muted ? <MicOffRegular className="text-2xl" /> : <MicRegular className="text-2xl" />}
                    <span className="mt-0.5 text-[10px]">{muted ? t("已静音") : t("静音")}</span>
                  </button>
                ) : null}

                {activeCall.state === "active" && !audioConnected && selectedDevice ? (
                  <button
                    type="button"
                    onClick={() => void startAudio(selectedDevice.id, activeCall.id, activeRecordIdRef.current)}
                    className={`${glassKey} !h-16 !w-16`}
                  >
                    <Speaker2Regular className="text-2xl" />
                    <span className="mt-0.5 text-[10px]">{t("连语音")}</span>
                  </button>
                ) : null}
              </div>

              <div className="flex items-center justify-center gap-8">
                {activeCall.state === "ringing" ? (
                  <>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleHangup()}
                      className="flex h-[70px] w-[70px] items-center justify-center rounded-full bg-[#FF3B30] text-white shadow-[0_10px_28px_rgba(255,59,48,0.45)] transition hover:brightness-110 active:scale-90 disabled:opacity-60"
                      title={t("拒接")}
                    >
                      <CallDismissRegular className="text-3xl" />
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleAnswer()}
                      className="flex h-[70px] w-[70px] items-center justify-center rounded-full bg-[#34C759] text-white shadow-[0_10px_28px_rgba(52,199,89,0.45)] transition hover:brightness-110 active:scale-90 disabled:opacity-60"
                      title={t("接听")}
                    >
                      <CallRegular className="text-3xl" />
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleHangup()}
                    className="flex h-[70px] w-[70px] items-center justify-center rounded-full bg-[#FF3B30] text-white shadow-[0_10px_28px_rgba(255,59,48,0.45)] transition hover:brightness-110 active:scale-90 disabled:opacity-60"
                    title={t("挂断")}
                  >
                    <CallDismissRegular className="text-3xl" />
                  </button>
                )}
              </div>
            </div>
          ) : (
            /* iOS 27 Keypad View */
            <div className="flex flex-col items-center">
              <div className="mb-5 w-full text-center">
                <input
                  type="tel"
                  value={dialNumber}
                  onChange={(e) => setDialNumber(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void handleDial();
                  }}
                  placeholder={t("输入号码")}
                  className="w-full bg-transparent text-center font-mono text-3xl font-light tracking-wider text-slate-900 outline-none placeholder:text-slate-400/70 dark:text-white dark:placeholder:text-slate-500"
                />
                <div className="mt-1.5 h-4 text-[11px] text-slate-500 dark:text-slate-400">
                  {selectedLine
                    ? selectedLine.ready
                      ? `${t("使用线路")}: ${selectedLine.label}${selectedLine.localNumber ? ` (${selectedLine.localNumber})` : ""}`
                      : t("当前线路处于离线或飞行模式")
                    : ""}
                </div>
              </div>

              <div className="grid grid-cols-3 gap-4">
                {KEYPAD_ROWS.flat().map((k) => (
                  <button
                    key={k.digit}
                    type="button"
                    onClick={() => pressDigit(k.digit)}
                    onContextMenu={(e) => {
                      if (k.digit === "0") {
                        e.preventDefault();
                        pressDigit("+");
                      }
                    }}
                    className={glassKey}
                  >
                    <span className="text-[26px] font-normal leading-none">{k.digit}</span>
                    {k.sub ? (
                      <span className="mt-1 text-[9px] font-semibold tracking-[0.18em] text-slate-500 dark:text-slate-400">
                        {k.sub}
                      </span>
                    ) : null}
                  </button>
                ))}
              </div>

              <div className="mt-5 grid w-[236px] grid-cols-3 items-center justify-items-center gap-4">
                <button
                  type="button"
                  onClick={() => pressDigit("+")}
                  className="flex h-12 w-12 items-center justify-center rounded-full text-lg font-medium text-slate-600 transition hover:bg-white/50 dark:text-slate-300 dark:hover:bg-white/10"
                  title="+"
                >
                  +
                </button>
                <button
                  type="button"
                  disabled={busy || !selectedLine?.ready}
                  onClick={() => void handleDial()}
                  className="flex h-[68px] w-[68px] items-center justify-center rounded-full bg-[#34C759] text-white shadow-[0_10px_28px_rgba(52,199,89,0.4)] transition hover:brightness-105 active:scale-90 disabled:opacity-45"
                  title={t("拨打")}
                >
                  <CallRegular className="text-3xl" />
                </button>
                <button
                  type="button"
                  onClick={() => setDialNumber((prev) => prev.slice(0, -1))}
                  onDoubleClick={() => setDialNumber("")}
                  disabled={!dialNumber}
                  className="flex h-12 w-12 items-center justify-center rounded-full text-slate-600 transition hover:bg-white/50 disabled:opacity-25 dark:text-slate-300 dark:hover:bg-white/10"
                  title={t("退格")}
                >
                  <BackspaceRegular className="text-2xl" />
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Right: Call History & Auto Recordings */}
        <div className={`${glassCard} flex flex-col p-5 ${mobileTab === "dialer" ? "hidden lg:flex" : "flex"}`}>
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap gap-1 rounded-full border border-white/40 bg-slate-200/55 p-1 backdrop-blur-xl dark:border-white/10 dark:bg-white/10">
              {(
                [
                  { id: "all", label: t("全部") },
                  { id: "outbound", label: t("呼出") },
                  { id: "inbound", label: t("呼入") },
                  { id: "recording", label: t("含录音") },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setFilter(tab.id)}
                  className={`rounded-full px-3.5 py-1 text-xs font-medium transition ${
                    filter === tab.id
                      ? "bg-white text-slate-900 shadow-sm dark:bg-white/20 dark:text-white"
                      : "text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white"
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={() => void loadRecords()}
              disabled={recordsLoading}
              className="inline-flex items-center gap-1.5 rounded-full border border-white/40 bg-white/55 px-3 py-1.5 text-xs font-medium text-slate-700 transition hover:bg-white/80 dark:border-white/15 dark:bg-white/10 dark:text-slate-200 dark:hover:bg-white/20"
            >
              <ArrowSyncRegular className={recordsLoading ? "animate-spin" : ""} />
              <span>{t("刷新")}</span>
            </button>
          </div>

          <div className="flex-1 space-y-2.5 overflow-y-auto pr-1" style={{ maxHeight: "540px" }}>
            {filteredRecords.length === 0 ? (
              <div className="flex h-64 flex-col items-center justify-center text-center text-sm text-slate-500 dark:text-slate-400">
                <CallRegular className="mb-2 text-3xl opacity-40" />
                <div>{t("暂无通话记录")}</div>
              </div>
            ) : (
              filteredRecords.map((rec) => {
                const isOutbound = rec.direction === "outbound";
                return (
                  <div
                    key={rec.id}
                    className="rounded-2xl border border-white/50 bg-white/50 p-3.5 backdrop-blur-lg transition hover:bg-white/75 dark:border-white/10 dark:bg-white/5 dark:hover:bg-white/10"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-3 min-w-0">
                        <div
                          className={`flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-full ${
                            isOutbound
                              ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-300"
                              : "bg-sky-500/15 text-sky-600 dark:text-sky-300"
                          }`}
                        >
                          {isOutbound ? <ArrowUpRightRegular className="text-lg" /> : <ArrowDownLeftRegular className="text-lg" />}
                        </div>
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="truncate font-mono text-sm font-semibold text-slate-900 dark:text-white">
                              {rec.peerNumber || t("未知号码")}
                            </span>
                            <span className="rounded-full bg-slate-200/70 px-2 py-0.5 text-[10px] font-medium text-slate-600 dark:bg-white/10 dark:text-slate-300">
                              {rec.transport === "vowifi" ? "VoWiFi" : "VoLTE"}
                            </span>
                            {rec.hasRecording ? (
                              <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/15 px-2 py-0.5 text-[10px] font-medium text-rose-600 dark:text-rose-300">
                                <RecordRegular className="text-[11px]" />
                                {t("已录音")}
                              </span>
                            ) : null}
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-slate-500 dark:text-slate-400">
                            <span>{rec.deviceName || rec.deviceId}</span>
                            {rec.localNumber ? <span>({rec.localNumber})</span> : null}
                            <span>·</span>
                            <span>{formatRecordTime(rec.startedAt)}</span>
                            {rec.durationSeconds > 0 ? (
                              <>
                                <span>·</span>
                                <span>{formatDuration(rec.durationSeconds)}</span>
                              </>
                            ) : null}
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5">
                        {rec.peerNumber ? (
                          <button
                            type="button"
                            onClick={() => {
                              setDialNumber(rec.peerNumber);
                              if (devices.some((d) => d.id === rec.deviceId)) {
                                setSelectedDeviceId(rec.deviceId);
                              }
                              setMobileTab("dialer");
                              void handleDial(rec.peerNumber);
                            }}
                            className="flex h-8 w-8 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-600 transition hover:bg-emerald-500/25 dark:text-emerald-300"
                            title={t("回拨")}
                          >
                            <CallRegular className="text-base" />
                          </button>
                        ) : null}
                        <button
                          type="button"
                          onClick={() => void handleDeleteRecord(rec.id)}
                          className="flex h-8 w-8 items-center justify-center rounded-full text-slate-400 transition hover:bg-rose-500/15 hover:text-rose-500"
                          title={t("删除")}
                        >
                          <DeleteRegular className="text-base" />
                        </button>
                      </div>
                    </div>

                    {rec.hasRecording ? (
                      <div className="mt-3 flex flex-wrap items-center gap-2 rounded-xl border border-white/40 bg-white/45 px-3 py-1.5 dark:border-white/10 dark:bg-black/20">
                        <audio
                          controls
                          preload="none"
                          src={`/api/call-records/${rec.id}/recording`}
                          className="h-8 flex-1 min-w-[200px]"
                        />
                        <a
                          href={`/api/call-records/${rec.id}/recording?download=1`}
                          className="inline-flex items-center gap-1 rounded-full bg-slate-900/10 px-2.5 py-1 text-[11px] font-medium text-slate-700 transition hover:bg-slate-900/20 dark:bg-white/10 dark:text-slate-200 dark:hover:bg-white/20"
                        >
                          <ArrowDownloadRegular />
                          <span>WAV</span>
                        </a>
                      </div>
                    ) : null}
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
