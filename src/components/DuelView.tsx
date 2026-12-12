import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Users,
  Crosshair,
  Trash2,
  ArrowRight,
  ArrowLeft,
  List,
  Timer,
  RotateCcw,
  Save,
  FolderOpen,
  Zap,
  Square,
  X,
  BarChart3,
  CheckCircle2,
  ShieldAlert,
  Clock,
  FlaskConical,
  ShieldCheck,
  Gauge,
  Loader2,
  Wifi,
  ChevronDown,
  ArrowUp01,
  ArrowDown10,
  Shuffle,
} from 'lucide-react';
import type { EngineSnapshot, KickMethod, TargetOrder } from '../types';
import type { UiThemeTokens } from '../lib/themes';
import { apiRequest, refreshEngineSnapshot } from '../lib/api';
import { isApkLocalMode } from '../lib/localRuntime';
import {
  deleteStoredPreset,
  exportPresetFile,
  readStoredPresetMap,
  writeStoredPreset,
} from '../lib/presetFiles';

interface DuelViewProps {
  isActive?: boolean;
  theme: UiThemeTokens;
  snapshot: EngineSnapshot;
  snapshotReceivedAtPerf: number;
  snapshotReceivedAtWall?: number;
  onNotify: (type: 'success' | 'error', message: string) => void;
}

interface LiveNetworkEstimate {
  hasLivePing: boolean;
  pingCount: number;
  minRttMs: number;
  avgRttMs: number;
  maxRttMs: number;
  oneWayMs: number;
  jitterMs: number;
  preFireSpreadMs: number;
  condition: 'stable' | 'moderate' | 'high_jitter' | 'default';
  conditionLabel: string;
}

function computeLiveNetworkMetrics(snapshot: EngineSnapshot): LiveNetworkEstimate {
  const readyRtts = snapshot.bots
    .filter(
      (b) =>
        b.status === 'ready' &&
        b.latencyMs !== null &&
        Number.isFinite(b.latencyMs) &&
        b.latencyMs >= 0
    )
    .map((b) => Math.round(b.latencyMs!));
  const anyRtts = snapshot.bots
    .filter((b) => b.latencyMs !== null && Number.isFinite(b.latencyMs) && b.latencyMs >= 0)
    .map((b) => Math.round(b.latencyMs!));
  const rtts = readyRtts.length > 0 ? readyRtts : anyRtts;
  const rec = snapshot.lastDuelAnalysis?.recommendation;
  const calRtt = snapshot.calibration?.rttMs ?? null;

  let hasLivePing = false;
  let minRttMs = 40;
  let avgRttMs = 55;
  let maxRttMs = 70;
  let jitterMs = 15;

  if (rtts.length > 0) {
    hasLivePing = true;
    minRttMs = Math.min(...rtts);
    maxRttMs = Math.max(...rtts);
    avgRttMs = Math.round(rtts.reduce((a, b) => a + b, 0) / rtts.length);
    const spread = maxRttMs - minRttMs;
    const histJitter = rec?.rttJitterMs ?? 0;
    jitterMs = Math.max(
      spread,
      histJitter,
      Math.min(18, Math.max(6, Math.round(avgRttMs * 0.12)))
    );
  } else if (rec?.avgRttMs !== null && rec?.avgRttMs !== undefined) {
    hasLivePing = true;
    avgRttMs = Math.round(rec.avgRttMs);
    minRttMs = Math.round(rec.minRttMs ?? avgRttMs);
    maxRttMs = Math.round(rec.maxRttMs ?? avgRttMs);
    jitterMs = Math.max(
      rec.rttJitterMs ?? 0,
      maxRttMs - minRttMs,
      Math.min(18, Math.max(6, Math.round(avgRttMs * 0.12)))
    );
  } else if (calRtt !== null && Number.isFinite(calRtt)) {
    hasLivePing = true;
    minRttMs = Math.round(calRtt);
    avgRttMs = Math.round(calRtt);
    maxRttMs = Math.round(calRtt);
    jitterMs = Math.min(18, Math.max(6, Math.round(avgRttMs * 0.12)));
  }

  const oneWayMs = Math.round((avgRttMs / 2) * 10) / 10;
  const preFireSpreadMs = Math.min(
    350,
    Math.round(((maxRttMs - minRttMs) / 2) * 10) / 10
  );

  let condition: LiveNetworkEstimate['condition'] = 'default';
  let conditionLabel = 'ESTIMASI DEFAULT';
  if (hasLivePing) {
    if (jitterMs <= 15 && avgRttMs <= 80) {
      condition = 'stable';
      conditionLabel = 'STABIL';
    } else if (jitterMs <= 35 && avgRttMs <= 160) {
      condition = 'moderate';
      conditionLabel = 'SEDANG';
    } else {
      condition = 'high_jitter';
      conditionLabel = 'JITTER TINGGI';
    }
  }

  return {
    hasLivePing,
    pingCount: rtts.length,
    minRttMs,
    avgRttMs,
    maxRttMs,
    oneWayMs,
    jitterMs,
    preFireSpreadMs,
    condition,
    conditionLabel,
  };
}

interface SandboxCalcResult {
  delaySocketMs: number;
  delayTargetMs: number;
  kickLimit: number;
  targetCount: number;
  loopCount: number;
  totalKicksPerSocket: number;
  totalSquadKicks: number;
  readySockets: number;
  avgIntervalMs: number;
  waveDurationMs: number;
  loop1DurationMs: number;
  totalLoopDurationMs: number;
  waveGapsTotal: number;
  clientPeakIn500ms: number;
  serverArrivalIn500ms: number;
  sendKickPer500ms: number;
  exactRatePer500ms: number;
  squadTotalPer500ms: number;
  isDanger: boolean;
  dangerDueToNetworkOnly: boolean;
  cappedByLoopTotal: boolean;
  diffFromLimit: number;
  minSafeDelayMs: number;
  recommendedSafeDelayMs: number;
  networkJitterMs: number;
  networkCompressionMs: number;
  effectiveServerWindowMs: number;
  avgRttMs: number;
  minRttMs: number;
  maxRttMs: number;
  oneWayMs: number;
  preFireSpreadMs: number;
  hasLivePing: boolean;
  networkCondition: LiveNetworkEstimate['condition'];
  networkConditionLabel: string;
  serverRoundingNote: string | null;
  kickMethod: KickMethod;
  socketDelayApply: number;
  targetDelayApply: number;
}

function maxCountInSlidingWindow(timesMs: number[], windowMs: number): number {
  if (timesMs.length === 0) return 0;
  let maxCount = 0;
  let left = 0;
  for (let right = 0; right < timesMs.length; right++) {
    while (left < right && timesMs[right] - timesMs[left] >= windowMs) {
      left += 1;
    }
    const count = right - left + 1;
    if (count > maxCount) maxCount = count;
  }
  return maxCount;
}

function computeSandboxKickRate(params: {
  delaySocketMs: number;
  delayTargetMs: number;
  kickLimit: number;
  targetCount: number;
  loopCount: number;
  networkJitterMs: number;
  networkInfo: LiveNetworkEstimate;
  readySockets: number;
  localApkMode: boolean;
  kickMethod?: KickMethod;
  socketDelayApply?: number;
  targetDelayApply?: number;
}): SandboxCalcResult {
  const sock = Math.max(0, Number.isFinite(params.delaySocketMs) ? params.delaySocketMs : 0);
  const wave = Math.max(0, Number.isFinite(params.delayTargetMs) ? params.delayTargetMs : 0);
  const limit = Math.max(
    1,
    Math.min(200, Math.floor(Number.isFinite(params.kickLimit) ? params.kickLimit : 200))
  );
  const targets = Math.max(
    1,
    Math.min(50, Math.floor(Number.isFinite(params.targetCount) ? params.targetCount : 10))
  );
  const loops = Math.max(
    1,
    Math.min(1000, Math.floor(Number.isFinite(params.loopCount) ? params.loopCount : 50))
  );
  const sockets = Math.max(0, params.readySockets);
  const jitter = Math.max(
    0,
    Math.min(300, Number.isFinite(params.networkJitterMs) ? params.networkJitterMs : 15)
  );
  const net = params.networkInfo;
  const method: KickMethod = params.kickMethod === 'rotary' ? 'rotary' : 'parallel';
  const socketApplyEvery = Math.max(1, Math.min(5, Math.floor(params.socketDelayApply || 1)));
  const targetApplyEvery = Math.max(1, Math.min(5, Math.floor(params.targetDelayApply || 1)));

  const resolveEffectiveDelay = (ms: number): number => {
    if (method === 'rotary') {
      if (ms > 0) return Math.max(0.15, ms);
      return 0.05;
    }
    if (!params.localApkMode) {
      if (ms >= 1) return Math.round(ms);
      if (ms > 0) return 0.25;
      return 0.05;
    }
    if (ms >= 15) return Math.round(ms);
    if (ms > 0) return Math.max(0.15, ms);
    return 0.05;
  };

  const effectiveSock = resolveEffectiveDelay(sock);
  const effectiveWave = resolveEffectiveDelay(wave);
  const totalKicksPerSocket = targets * loops;
  const totalSquadKicks = totalKicksPerSocket * sockets;

  const rttPadMs = net.avgRttMs > 0 ? Math.min(30, net.avgRttMs * 0.08) : 0;
  const networkCompressionMs = Math.min(
    180,
    Math.max(0, Math.round((jitter * 0.75 + rttPadMs) * 10) / 10)
  );
  const effectiveServerWindowMs = Math.round((500 + networkCompressionMs) * 10) / 10;

  if (method === 'rotary') {
    const activeSockets = Math.max(1, sockets);
    const totalSimTarget = activeSockets * totalKicksPerSocket;
    const simCount = Math.min(totalSimTarget, 4000);
    const allSendTimes: number[] = [];
    const perSocketTimes: number[][] = Array.from({ length: activeSockets }, () => []);

    let t = 0;
    let socketStepCount = 0;
    let targetStepCount = 0;
    let rotaryStartIdx = 0;

    outer: for (let loop = 1; loop <= loops; loop++) {
      for (let tIdx = 0; tIdx < targets; tIdx++) {
        const startBotIdx = rotaryStartIdx % activeSockets;
        rotaryStartIdx = (rotaryStartIdx + 1) % activeSockets;

        for (let sOffset = 0; sOffset < activeSockets; sOffset++) {
          if (allSendTimes.length >= simCount) break outer;
          const botIdx = (startBotIdx + sOffset) % activeSockets;
          perSocketTimes[botIdx].push(t);
          allSendTimes.push(t);
          socketStepCount += 1;

          const hasMoreSocketsForTarget = sOffset < activeSockets - 1;
          const hasMoreAfterTarget = tIdx < targets - 1 || loop < loops;
          if (!hasMoreSocketsForTarget && !hasMoreAfterTarget) {
            break outer;
          }

          if (hasMoreSocketsForTarget) {
            if (sock > 0 && socketStepCount % socketApplyEvery === 0) {
              t += effectiveSock;
            }
          } else {
            targetStepCount += 1;
            if (wave > 0 && targetStepCount % targetApplyEvery === 0) {
              t += effectiveWave;
            } else if (sock > 0 && socketStepCount % socketApplyEvery === 0) {
              t += effectiveSock;
            }
          }
        }
      }
    }

    const clientPeakIn500ms = Math.max(
      0,
      ...perSocketTimes.map((arr) => maxCountInSlidingWindow(arr, 500))
    );
    const serverArrivalIn500ms = Math.max(
      0,
      ...perSocketTimes.map((arr) => maxCountInSlidingWindow(arr, effectiveServerWindowMs))
    );
    const sendKickPer500ms = serverArrivalIn500ms;
    const cappedByLoopTotal = totalKicksPerSocket <= limit;
    const isDanger = sendKickPer500ms > limit;
    const dangerDueToNetworkOnly = clientPeakIn500ms <= limit && serverArrivalIn500ms > limit;
    const diffFromLimit = Math.round((sendKickPer500ms - limit) * 10) / 10;

    const loop1Idx = Math.min(allSendTimes.length, targets * activeSockets) - 1;
    const loop1DurationMs =
      loop1Idx >= 0 ? Math.round((allSendTimes[loop1Idx] ?? 0) * 10) / 10 : 0;

    const simLastTime = allSendTimes.length > 0 ? allSendTimes[allSendTimes.length - 1] : 0;
    const totalLoopDurationMs =
      totalSimTarget <= simCount || allSendTimes.length <= 1
        ? Math.round(simLastTime * 10) / 10
        : Math.round((simLastTime * ((totalSimTarget - 1) / (allSendTimes.length - 1))) * 10) / 10;

    const avgIntervalMs =
      totalKicksPerSocket > 1
        ? Math.round((totalLoopDurationMs / (totalKicksPerSocket - 1)) * 100) / 100
        : 0;
    const exactRatePer500ms = cappedByLoopTotal
      ? totalKicksPerSocket
      : avgIntervalMs > 0
        ? Math.min(totalKicksPerSocket, Math.round((500 / avgIntervalMs) * 10) / 10)
        : totalKicksPerSocket;
    const squadTotalPer500ms =
      sockets > 0 ? maxCountInSlidingWindow(allSendTimes, effectiveServerWindowMs) : 0;

    let minSafeDelayMs = 0;
    let recommendedSafeDelayMs = 0;
    if (!cappedByLoopTotal) {
      const rawMin = ((effectiveServerWindowMs / limit) * socketApplyEvery) / activeSockets;
      minSafeDelayMs = Math.ceil(rawMin * 10) / 10;
      recommendedSafeDelayMs = Math.ceil((rawMin + 0.5) * 10) / 10;
    }

    const waveDurationMs = Math.round(
      (Math.max(0, activeSockets - 1) * (sock > 0 ? effectiveSock / socketApplyEvery : 0) +
        (wave > 0 ? effectiveWave / targetApplyEvery : 0)) *
        10
    ) / 10;

    return {
      delaySocketMs: sock,
      delayTargetMs: wave,
      kickLimit: limit,
      targetCount: targets,
      loopCount: loops,
      totalKicksPerSocket,
      totalSquadKicks,
      readySockets: sockets,
      avgIntervalMs,
      waveDurationMs,
      loop1DurationMs,
      totalLoopDurationMs,
      waveGapsTotal: Math.floor(targets * loops / targetApplyEvery),
      clientPeakIn500ms,
      serverArrivalIn500ms,
      sendKickPer500ms,
      exactRatePer500ms,
      squadTotalPer500ms,
      isDanger,
      dangerDueToNetworkOnly,
      cappedByLoopTotal,
      diffFromLimit,
      minSafeDelayMs,
      recommendedSafeDelayMs,
      networkJitterMs: jitter,
      networkCompressionMs,
      effectiveServerWindowMs,
      avgRttMs: net.avgRttMs,
      minRttMs: net.minRttMs,
      maxRttMs: net.maxRttMs,
      oneWayMs: net.oneWayMs,
      preFireSpreadMs: net.preFireSpreadMs,
      hasLivePing: net.hasLivePing,
      networkCondition: net.condition,
      networkConditionLabel: net.conditionLabel,
      serverRoundingNote: `Mode Rotary (/${socketApplyEvery} socket · /${targetApplyEvery} target) membagi beban tembak ke ${activeSockets} socket aktif dengan penjadwalan waktu absolut.`,
      kickMethod: method,
      socketDelayApply: socketApplyEvery,
      targetDelayApply: targetApplyEvery,
    };
  }

  // Simulate exact kick-by-kick loop timestamps (matching executeKickLoop's targetsInWave = 10 rule)
  const simCount = Math.min(totalKicksPerSocket, 3000);
  const sendTimesMs: number[] = new Array(simCount);
  let t = 0;
  let targetsInWave = 0;
  sendTimesMs[0] = 0;
  for (let i = 1; i < simCount; i++) {
    targetsInWave += 1;
    if (targetsInWave >= 10) {
      targetsInWave = 0;
      t += effectiveWave;
    } else {
      t += effectiveSock;
    }
    sendTimesMs[i] = t;
  }

  const clientPeakIn500ms = maxCountInSlidingWindow(sendTimesMs, 500);
  const serverArrivalIn500ms = maxCountInSlidingWindow(sendTimesMs, effectiveServerWindowMs);

  const sendKickPer500ms = serverArrivalIn500ms;
  const cappedByLoopTotal = totalKicksPerSocket <= limit;
  const isDanger = sendKickPer500ms > limit;
  const dangerDueToNetworkOnly = clientPeakIn500ms <= limit && serverArrivalIn500ms > limit;
  const diffFromLimit = Math.round((sendKickPer500ms - limit) * 10) / 10;

  const waveGapsTotal = Math.floor(Math.max(0, totalKicksPerSocket - 1) / 10);
  const sockGapsTotal = Math.max(0, totalKicksPerSocket - 1) - waveGapsTotal;
  const totalLoopDurationMs =
    Math.round((sockGapsTotal * effectiveSock + waveGapsTotal * effectiveWave) * 10) / 10;
  const loop1EndIdx = Math.min(simCount, targets) - 1;
  const loop1DurationMs =
    loop1EndIdx >= 0 ? Math.round((sendTimesMs[loop1EndIdx] ?? 0) * 10) / 10 : 0;
  const waveDurationMs = Math.round((9 * effectiveSock + effectiveWave) * 10) / 10;
  const avgIntervalMs =
    totalKicksPerSocket > 1
      ? Math.round((totalLoopDurationMs / (totalKicksPerSocket - 1)) * 100) / 100
      : 0;
  const exactRatePer500ms = cappedByLoopTotal
    ? totalKicksPerSocket
    : avgIntervalMs > 0
      ? Math.min(totalKicksPerSocket, Math.round((500 / avgIntervalMs) * 10) / 10)
      : totalKicksPerSocket;
  const squadTotalPer500ms = sockets > 0 ? sendKickPer500ms * sockets : 0;

  // Minimum & recommended delay accounting for BOTH loop total AND network compression + timer rounding
  let minSafeDelayMs = 0;
  let recommendedSafeDelayMs = 0;
  if (!cappedByLoopTotal) {
    const rawMin = effectiveServerWindowMs / limit;
    if (!params.localApkMode && rawMin >= 1) {
      minSafeDelayMs = Math.ceil(rawMin);
      recommendedSafeDelayMs = minSafeDelayMs + 1;
    } else {
      minSafeDelayMs = Math.ceil(rawMin * 10) / 10;
      recommendedSafeDelayMs = Math.ceil((rawMin + 0.5) * 10) / 10;
    }
  }

  let serverRoundingNote: string | null = null;
  if (!params.localApkMode) {
    const roundedSock = sock >= 1 ? Math.round(sock) : 0;
    const roundedWave = wave >= 1 ? Math.round(wave) : 0;
    if ((sock >= 1 && roundedSock !== sock) || (wave >= 1 && roundedWave !== wave)) {
      serverRoundingNote = `Timer server membulatkan delay (${sock}ms → ${roundedSock}ms, ${wave}ms → ${roundedWave}ms) pada eksekusi ${loops} loop.`;
    } else if (sock > 0 && sock < 1) {
      serverRoundingNote = `Delay < 1ms (${sock}ms) di server berjalan secepat micro-hop (~0.25ms/kick).`;
    }
  }

  return {
    delaySocketMs: sock,
    delayTargetMs: wave,
    kickLimit: limit,
    targetCount: targets,
    loopCount: loops,
    totalKicksPerSocket,
    totalSquadKicks,
    readySockets: sockets,
    avgIntervalMs,
    waveDurationMs,
    loop1DurationMs,
    totalLoopDurationMs,
    waveGapsTotal,
    clientPeakIn500ms,
    serverArrivalIn500ms,
    sendKickPer500ms,
    exactRatePer500ms,
    squadTotalPer500ms,
    isDanger,
    dangerDueToNetworkOnly,
    cappedByLoopTotal,
    diffFromLimit,
    minSafeDelayMs,
    recommendedSafeDelayMs,
    networkJitterMs: jitter,
    networkCompressionMs,
    effectiveServerWindowMs,
    avgRttMs: net.avgRttMs,
    minRttMs: net.minRttMs,
    maxRttMs: net.maxRttMs,
    oneWayMs: net.oneWayMs,
    preFireSpreadMs: net.preFireSpreadMs,
    hasLivePing: net.hasLivePing,
    networkCondition: net.condition,
    networkConditionLabel: net.conditionLabel,
    serverRoundingNote,
    kickMethod: method,
    socketDelayApply: socketApplyEvery,
    targetDelayApply: targetApplyEvery,
  };
}

export const DuelView: React.FC<DuelViewProps> = React.memo(({
  isActive = true,
  theme,
  snapshot,
  snapshotReceivedAtPerf,
  snapshotReceivedAtWall,
  onNotify,
}) => {
  const { bots, duelConfig, duelRun, duelStats, kickCountdown, participantsByRoom, roomEvents } =
    snapshot;

  const [roomInput, setRoomInput] = useState(
    () => duelConfig.arenaRoom || localStorage.getItem('migsock_arena_room') || ''
  );
  const [autoListMs, setAutoListMs] = useState(() => {
    if (kickCountdown.active) {
      const baseRem = kickCountdown.remainingMs ?? kickCountdown.durationMs;
      const elapsedPerf = Math.max(0, performance.now() - snapshotReceivedAtPerf);
      const elapsedWall =
        snapshotReceivedAtWall !== undefined ? Math.max(0, Date.now() - snapshotReceivedAtWall) : 0;
      const elapsed =
        elapsedWall - elapsedPerf > 150 ? Math.max(elapsedPerf, elapsedWall) : elapsedPerf;
      return String(Math.max(0, Math.round(baseRem - elapsed)));
    }
    if (kickCountdown.remainingMs === 0) return '0';
    return String(duelConfig.autoListMs || 60000);
  });
  const [timerKickAllMs, setTimerKickAllMs] = useState(String(duelConfig.timerKickAllMs ?? 100));
  const [kickLimit, setKickLimit] = useState(
    String(Math.min(200, Math.max(1, duelConfig.kickLimit ?? 200)))
  );
  const [delaySocketMs, setDelaySocketMs] = useState(String(duelConfig.delaySocketMs ?? 10));
  const [delayTargetMs, setDelayTargetMs] = useState(String(duelConfig.delayTargetMs ?? 10));
  const [loopCount, setLoopCount] = useState(String(duelConfig.loopCount ?? 50));
  const [targetOrder, setTargetOrder] = useState<TargetOrder>(
    duelConfig.targetOrder || 'ascending'
  );
  const [kickMethod, setKickMethod] = useState<KickMethod>(
    duelConfig.kickMethod === 'rotary' ? 'rotary' : 'parallel'
  );
  const [socketDelayApply, setSocketDelayApply] = useState<number>(
    Math.max(1, Math.min(5, Math.floor(duelConfig.socketDelayApply || 1)))
  );
  const [targetDelayApply, setTargetDelayApply] = useState<number>(
    Math.max(1, Math.min(5, Math.floor(duelConfig.targetDelayApply || 1)))
  );
  const [localTargets, setLocalTargets] = useState<string[]>(() => [...duelConfig.targets]);
  const localTargetsRef = useRef<string[]>([...duelConfig.targets]);
  const [presetName, setPresetName] = useState(
    () => localStorage.getItem('migsock_duel_preset_name') || 'kickset1'
  );
  const [presetFmt, setPresetFmt] = useState<'json'>('json');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [loadModalOpen, setLoadModalOpen] = useState(false);
  const [analysOpen, setAnalysOpen] = useState(false);
  const [pingRefreshing, setPingRefreshing] = useState(false);
  const [sandboxOpen, setSandboxOpen] = useState(false);
  const [kalibrasiOpen, setKalibrasiOpen] = useState(false);
  const [sandboxSockInput, setSandboxSockInput] = useState('');
  const [sandboxTargetInput, setSandboxTargetInput] = useState('');
  const [sandboxLimitInput, setSandboxLimitInput] = useState('');
  const [sandboxLoopInput, setSandboxLoopInput] = useState('');
  const [sandboxTargetCountInput, setSandboxTargetCountInput] = useState('');
  const [sandboxJitterInput, setSandboxJitterInput] = useState('');
  const [sandboxKickMethod, setSandboxKickMethod] = useState<KickMethod>('parallel');
  const [sandboxSocketApply, setSandboxSocketApply] = useState<number>(1);
  const [sandboxTargetApply, setSandboxTargetApply] = useState<number>(1);
  const [sandboxResult, setSandboxResult] = useState<SandboxCalcResult | null>(null);
  const [savedPresetNames, setSavedPresetNames] = useState<string[]>(() =>
    Object.keys(readStoredPresetMap<Record<string, unknown>>('migsock_kick_presets'))
  );
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const roomInputRef = useRef<HTMLInputElement | null>(null);
  const autoListInputRef = useRef<HTMLInputElement | null>(null);
  const localDeadlinePerfRef = useRef<number>(0);
  const localDeadlineWallRef = useRef<number>(0);
  const anchorSnapshotPerfRef = useRef<number>(snapshotReceivedAtPerf);
  const anchorSnapshotWallRef = useRef<number>(snapshotReceivedAtWall ?? Date.now());
  const syncedCountdownKeyRef = useRef<string>('');
  const resetGuardRef = useRef<{ active: boolean; prevKey: string; requestedAtMs: number }>({
    active: false,
    prevKey: '',
    requestedAtMs: 0,
  });
  const resetTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [resetGuardTick, setResetGuardTick] = useState(0);
  const wasCountdownActiveRef = useRef<boolean>(false);
  const syncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const debouncedPatchRef = useRef<Record<string, unknown>>({});
  const queuedPatchRef = useRef<Record<string, unknown>>({});
  const flushInFlightRef = useRef<boolean>(false);
  const flushWaitersRef = useRef<Array<() => void>>([]);
  const inFlightCountsRef = useRef<Record<string, number>>({});
  const lastLocalEditAtRef = useRef<Record<string, number>>({});
  const lastSyncedServerRoomRef = useRef<string>(duelConfig.arenaRoom.trim());
  const lastSyncedServerConfigRef = useRef<{
    autoListMs: number;
    timerKickAllMs: number;
    kickLimit: number;
    delaySocketMs: number;
    delayTargetMs: number;
    loopCount: number;
    targetOrder: TargetOrder;
    kickMethod: KickMethod;
    socketDelayApply: number;
    targetDelayApply: number;
    targetsKey: string;
  }>({
    autoListMs: duelConfig.autoListMs || 60000,
    timerKickAllMs: duelConfig.timerKickAllMs ?? 100,
    kickLimit: Math.min(200, Math.max(1, duelConfig.kickLimit ?? 200)),
    delaySocketMs: duelConfig.delaySocketMs ?? 10,
    delayTargetMs: duelConfig.delayTargetMs ?? 10,
    loopCount: duelConfig.loopCount ?? 50,
    targetOrder: duelConfig.targetOrder || 'ascending',
    kickMethod: duelConfig.kickMethod === 'rotary' ? 'rotary' : 'parallel',
    socketDelayApply: Math.max(1, Math.min(5, Math.floor(duelConfig.socketDelayApply || 1))),
    targetDelayApply: Math.max(1, Math.min(5, Math.floor(duelConfig.targetDelayApply || 1))),
    targetsKey: duelConfig.targets.join('\n'),
  });
  const roomClearedByUserRef = useRef<boolean>(false);
  const listPollTimersRef = useRef<Array<ReturnType<typeof setTimeout>>>([]);
  const focusedFieldRef = useRef<string | null>(null);
  const onNotifyRef = useRef(onNotify);
  useEffect(() => {
    onNotifyRef.current = onNotify;
  }, [onNotify]);
  const listTriggerRef = useRef<{
    awaiting: boolean;
    prevTargetCount: number;
    prevUpdatedAt: string | undefined;
  }>({
    awaiting: false,
    prevTargetCount: 0,
    prevUpdatedAt: undefined,
  });

  function clearListPollTimers() {
    for (const timer of listPollTimersRef.current) {
      clearTimeout(timer);
    }
    listPollTimersRef.current = [];
  }

  const readyBots = useMemo(() => bots.filter((b) => b.status === 'ready'), [bots]);
  const botUserSet = useMemo(
    () => new Set(bots.map((b) => b.username.toLowerCase())),
    [bots]
  );

  const activeRoom = roomInput.trim() || duelConfig.arenaRoom.trim();
  const roomRoster = useMemo(() => {
    const entries = Object.values(participantsByRoom);
    if (entries.length === 0) return undefined;
    if (activeRoom) {
      if (participantsByRoom[activeRoom]) return participantsByRoom[activeRoom];
      const lower = activeRoom.toLowerCase();
      const matched = entries.find((r) => r.room.toLowerCase() === lower);
      if (matched) return matched;
    }
    return entries.reduce((latest, cur) =>
      cur.updatedAt.localeCompare(latest.updatedAt) > 0 ? cur : latest
    );
  }, [participantsByRoom, activeRoom]);

  const participants = roomRoster?.participants ?? [];
  const targetSet = useMemo(
    () => new Set(localTargets.map((t) => t.toLowerCase())),
    [localTargets]
  );
  const kickedSet = useMemo(
    () => new Set((snapshot.kickedTargets ?? []).map((t) => t.toLowerCase())),
    [snapshot.kickedTargets]
  );

  function resolveLiveRoom(): string {
    const domVal = (roomInputRef.current?.value ?? roomInput).trim();
    if (domVal) {
      localStorage.setItem('migsock_arena_room', domVal);
      return domVal;
    }
    if (roomClearedByUserRef.current) {
      return '';
    }
    const serverRoom = duelConfig.arenaRoom.trim();
    if (serverRoom && serverRoom !== roomInput.trim()) {
      setRoomInput(serverRoom);
    }
    if (serverRoom) {
      localStorage.setItem('migsock_arena_room', serverRoom);
    }
    return serverRoom;
  }

  function canSyncFieldFromServer(field: string, minAgeMs = 2000): boolean {
    if (focusedFieldRef.current === field) return false;
    if (field in debouncedPatchRef.current) return false;
    if (field in queuedPatchRef.current) return false;
    if ((inFlightCountsRef.current[field] ?? 0) > 0) return false;
    const editedAt = lastLocalEditAtRef.current[field] ?? 0;
    return Date.now() - editedAt > minAgeMs;
  }

  async function flushPatchQueue(): Promise<void> {
    if (flushInFlightRef.current) {
      await new Promise<void>((resolve) => {
        flushWaitersRef.current.push(resolve);
      });
      return;
    }
    flushInFlightRef.current = true;
    try {
      while (Object.keys(queuedPatchRef.current).length > 0) {
        const batch = queuedPatchRef.current;
        queuedPatchRef.current = {};
        const keys = Object.keys(batch);
        const sentAt = Date.now();
        for (const k of keys) {
          inFlightCountsRef.current[k] = (inFlightCountsRef.current[k] ?? 0) + 1;
          lastLocalEditAtRef.current[k] = sentAt;
        }
        try {
          await apiRequest('/api/duel/config', 'POST', batch);
        } catch (err) {
          onNotifyRef.current('error', (err as Error).message);
        } finally {
          const doneAt = Date.now();
          for (const k of keys) {
            inFlightCountsRef.current[k] = Math.max(0, (inFlightCountsRef.current[k] ?? 1) - 1);
            lastLocalEditAtRef.current[k] = doneAt;
          }
        }
      }
    } finally {
      flushInFlightRef.current = false;
      const waiters = flushWaitersRef.current;
      flushWaitersRef.current = [];
      for (const resolve of waiters) {
        resolve();
      }
    }
  }

  async function patchConfig(partial: Record<string, unknown>) {
    const keys = Object.keys(partial);
    if (keys.length === 0) return;
    const now = Date.now();
    for (const k of keys) {
      delete debouncedPatchRef.current[k];
      lastLocalEditAtRef.current[k] = now;
    }
    if (Object.keys(debouncedPatchRef.current).length === 0 && syncTimerRef.current) {
      clearTimeout(syncTimerRef.current);
      syncTimerRef.current = null;
    }
    queuedPatchRef.current = { ...queuedPatchRef.current, ...partial };
    await flushPatchQueue();
  }

  async function runBusy(key: string, fn: () => Promise<void>) {
    setBusyKey(key);
    try {
      await fn();
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusyKey(null);
    }
  }

  async function handleEnterAll() {
    const targetRoom = resolveLiveRoom();
    if (!targetRoom) {
      onNotify('error', 'Nama room wajib diisi.');
      return;
    }
    await runBusy('enter', async () => {
      const res = await apiRequest<{ dispatched: number }>('/api/rooms/join', 'POST', {
        room: targetRoom,
      });
      onNotify('success', `ENTER ALL "${targetRoom}" dikirim ke ${res.dispatched} socket.`);
    });
  }

  async function handleLeaveAll() {
    const targetRoom = resolveLiveRoom();
    delete debouncedPatchRef.current.targets;
    delete queuedPatchRef.current.targets;
    lastLocalEditAtRef.current.targets = 0;
    localTargetsRef.current = [];
    setLocalTargets([]);
    lastSyncedServerConfigRef.current.targetsKey = '';
    await runBusy('leave', async () => {
      const res = await apiRequest<{ dispatched: number }>('/api/rooms/leave', 'POST', {
        room: targetRoom,
      });
      onNotify(
        'success',
        res.dispatched > 0
          ? `LEAVE ALL dikirim ke ${res.dispatched} socket. List USER & TARGET dibersihkan.`
          : 'List USER, TARGET, dan riwayat duel dibersihkan.'
      );
    });
  }

  function schedulePatch(partial: Record<string, unknown>, debounceMs = 450) {
    const now = Date.now();
    for (const k of Object.keys(partial)) {
      lastLocalEditAtRef.current[k] = now;
    }
    debouncedPatchRef.current = { ...debouncedPatchRef.current, ...partial };
    if (syncTimerRef.current) clearTimeout(syncTimerRef.current);
    syncTimerRef.current = setTimeout(() => {
      syncTimerRef.current = null;
      const merged = debouncedPatchRef.current;
      debouncedPatchRef.current = {};
      if (Object.keys(merged).length > 0) {
        queuedPatchRef.current = { ...queuedPatchRef.current, ...merged };
        void flushPatchQueue();
      }
    }, debounceMs);
  }

  useEffect(() => {
    if (!duelConfig.arenaRoom.trim() && !roomClearedByUserRef.current) {
      const savedRoom = (localStorage.getItem('migsock_arena_room') ?? '').trim();
      if (savedRoom) {
        lastSyncedServerRoomRef.current = savedRoom;
        setRoomInput(savedRoom);
        void apiRequest('/api/duel/config', 'POST', { arenaRoom: savedRoom }).catch(() => {});
      }
    }
    return () => {
      clearListPollTimers();
      if (resetTimeoutRef.current) {
        clearTimeout(resetTimeoutRef.current);
        resetTimeoutRef.current = null;
      }
      if (syncTimerRef.current) {
        clearTimeout(syncTimerRef.current);
        syncTimerRef.current = null;
      }
      const leftover = { ...queuedPatchRef.current, ...debouncedPatchRef.current };
      debouncedPatchRef.current = {};
      queuedPatchRef.current = {};
      if (Object.keys(leftover).length > 0) {
        void apiRequest('/api/duel/config', 'POST', leftover).catch(() => {});
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const localFormRef = useRef({
    timerKickAllMs,
    kickLimit,
    delaySocketMs,
    delayTargetMs,
    loopCount,
    targetOrder,
    kickMethod,
    socketDelayApply,
    targetDelayApply,
  });
  localFormRef.current = {
    timerKickAllMs,
    kickLimit,
    delaySocketMs,
    delayTargetMs,
    loopCount,
    targetOrder,
    kickMethod,
    socketDelayApply,
    targetDelayApply,
  };

  useEffect(() => {
    const prevSynced = lastSyncedServerConfigRef.current;
    const localForm = localFormRef.current;

    const nextServerRoom = duelConfig.arenaRoom.trim();
    if (nextServerRoom !== lastSyncedServerRoomRef.current) {
      lastSyncedServerRoomRef.current = nextServerRoom;
      if (
        nextServerRoom &&
        !roomClearedByUserRef.current &&
        canSyncFieldFromServer('arenaRoom', 3000)
      ) {
        setRoomInput((prev) => (prev.trim() === nextServerRoom ? prev : duelConfig.arenaRoom));
        localStorage.setItem('migsock_arena_room', nextServerRoom);
      }
    }

    const nextTimerKick = duelConfig.timerKickAllMs ?? 100;
    if (nextTimerKick !== prevSynced.timerKickAllMs) {
      if (canSyncFieldFromServer('timerKickAllMs')) {
        prevSynced.timerKickAllMs = nextTimerKick;
        const nextVal = String(nextTimerKick);
        setTimerKickAllMs((prev) => (prev === nextVal ? prev : nextVal));
      } else if (localForm.timerKickAllMs === String(nextTimerKick)) {
        prevSynced.timerKickAllMs = nextTimerKick;
      }
    }

    const nextKickLimit = Math.min(200, Math.max(1, duelConfig.kickLimit ?? 200));
    if (nextKickLimit !== prevSynced.kickLimit) {
      if (canSyncFieldFromServer('kickLimit')) {
        prevSynced.kickLimit = nextKickLimit;
        const nextVal = String(nextKickLimit);
        setKickLimit((prev) => (prev === nextVal ? prev : nextVal));
      } else if (localForm.kickLimit === String(nextKickLimit)) {
        prevSynced.kickLimit = nextKickLimit;
      }
    }

    const nextDelaySocket = duelConfig.delaySocketMs ?? 10;
    if (nextDelaySocket !== prevSynced.delaySocketMs) {
      if (canSyncFieldFromServer('delaySocketMs')) {
        prevSynced.delaySocketMs = nextDelaySocket;
        const nextVal = String(nextDelaySocket);
        setDelaySocketMs((prev) => (prev === nextVal ? prev : nextVal));
      } else if (localForm.delaySocketMs === String(nextDelaySocket)) {
        prevSynced.delaySocketMs = nextDelaySocket;
      }
    }

    const nextDelayTarget = duelConfig.delayTargetMs ?? 10;
    if (nextDelayTarget !== prevSynced.delayTargetMs) {
      if (canSyncFieldFromServer('delayTargetMs')) {
        prevSynced.delayTargetMs = nextDelayTarget;
        const nextVal = String(nextDelayTarget);
        setDelayTargetMs((prev) => (prev === nextVal ? prev : nextVal));
      } else if (localForm.delayTargetMs === String(nextDelayTarget)) {
        prevSynced.delayTargetMs = nextDelayTarget;
      }
    }

    const nextLoopCount = duelConfig.loopCount ?? 50;
    if (nextLoopCount !== prevSynced.loopCount) {
      if (canSyncFieldFromServer('loopCount')) {
        prevSynced.loopCount = nextLoopCount;
        const nextVal = String(nextLoopCount);
        setLoopCount((prev) => (prev === nextVal ? prev : nextVal));
      } else if (localForm.loopCount === String(nextLoopCount)) {
        prevSynced.loopCount = nextLoopCount;
      }
    }

    const nextOrder = duelConfig.targetOrder || 'ascending';
    if (nextOrder !== prevSynced.targetOrder) {
      if (canSyncFieldFromServer('targetOrder')) {
        prevSynced.targetOrder = nextOrder;
        setTargetOrder((prev) => (prev === nextOrder ? prev : nextOrder));
      } else if (localForm.targetOrder === nextOrder) {
        prevSynced.targetOrder = nextOrder;
      }
    }

    const nextMethod: KickMethod = duelConfig.kickMethod === 'rotary' ? 'rotary' : 'parallel';
    if (nextMethod !== prevSynced.kickMethod) {
      if (canSyncFieldFromServer('kickMethod')) {
        prevSynced.kickMethod = nextMethod;
        setKickMethod((prev) => (prev === nextMethod ? prev : nextMethod));
      } else if (localForm.kickMethod === nextMethod) {
        prevSynced.kickMethod = nextMethod;
      }
    }

    const nextSocketApply = Math.max(1, Math.min(5, Math.floor(duelConfig.socketDelayApply || 1)));
    if (nextSocketApply !== prevSynced.socketDelayApply) {
      if (canSyncFieldFromServer('socketDelayApply')) {
        prevSynced.socketDelayApply = nextSocketApply;
        setSocketDelayApply((prev) => (prev === nextSocketApply ? prev : nextSocketApply));
      } else if (localForm.socketDelayApply === nextSocketApply) {
        prevSynced.socketDelayApply = nextSocketApply;
      }
    }

    const nextTargetApply = Math.max(1, Math.min(5, Math.floor(duelConfig.targetDelayApply || 1)));
    if (nextTargetApply !== prevSynced.targetDelayApply) {
      if (canSyncFieldFromServer('targetDelayApply')) {
        prevSynced.targetDelayApply = nextTargetApply;
        setTargetDelayApply((prev) => (prev === nextTargetApply ? prev : nextTargetApply));
      } else if (localForm.targetDelayApply === nextTargetApply) {
        prevSynced.targetDelayApply = nextTargetApply;
      }
    }

    const nextTargetsKey = duelConfig.targets.join('\n');
    if (nextTargetsKey !== prevSynced.targetsKey) {
      if (canSyncFieldFromServer('targets')) {
        prevSynced.targetsKey = nextTargetsKey;
        const copy = [...duelConfig.targets];
        localTargetsRef.current = copy;
        setLocalTargets(copy);
      } else if (localTargetsRef.current.join('\n') === nextTargetsKey) {
        prevSynced.targetsKey = nextTargetsKey;
      }
    }
  }, [
    duelConfig.arenaRoom,
    duelConfig.timerKickAllMs,
    duelConfig.kickLimit,
    duelConfig.delaySocketMs,
    duelConfig.delayTargetMs,
    duelConfig.loopCount,
    duelConfig.targetOrder,
    duelConfig.kickMethod,
    duelConfig.socketDelayApply,
    duelConfig.targetDelayApply,
    duelConfig.targets,
  ]);

  const lastAppliedCalibrationFinishRef = useRef<number | null>(null);
  useEffect(() => {
    const cal = snapshot.calibration;
    if (
      cal &&
      cal.phase === 'completed' &&
      cal.appliedLimit !== null &&
      cal.finishedAtMs !== null &&
      cal.finishedAtMs !== lastAppliedCalibrationFinishRef.current
    ) {
      lastAppliedCalibrationFinishRef.current = cal.finishedAtMs;
      const clamped = Math.min(200, Math.max(1, cal.appliedLimit));
      lastSyncedServerConfigRef.current.kickLimit = clamped;
      setKickLimit(String(clamped));
      onNotifyRef.current(
        'success',
        `Kalibrasi selesai: KICK LIMIT disetel ke ${clamped}/500ms & WebSocket uji telah logout.`
      );
    }
  }, [snapshot.calibration]);

  const analysPingedRef = useRef(false);
  useEffect(() => {
    if (!analysOpen) {
      analysPingedRef.current = false;
      setPingRefreshing(false);
      return;
    }
    if (analysPingedRef.current || readyBots.length === 0 || duelRun.running) {
      return;
    }
    analysPingedRef.current = true;
    let cancelled = false;
    setPingRefreshing(true);
    const t1 = window.setTimeout(() => {
      if (!cancelled) void refreshEngineSnapshot();
    }, 320);
    const t2 = window.setTimeout(() => {
      if (!cancelled) {
        void refreshEngineSnapshot();
        setPingRefreshing(false);
      }
    }, 850);
    void apiRequest('/api/bots/ping', 'POST', {}).catch(() => {
      if (!cancelled) setPingRefreshing(false);
    });
    return () => {
      cancelled = true;
      clearTimeout(t1);
      clearTimeout(t2);
    };
  }, [analysOpen, readyBots.length, duelRun.running]);

  // Keep localDeadlinePerfRef & localDeadlineWallRef synchronized with exact server remainingMs
  useEffect(() => {
    if (!kickCountdown.active) {
      resetGuardRef.current.active = false;
      if (resetTimeoutRef.current) {
        clearTimeout(resetTimeoutRef.current);
        resetTimeoutRef.current = null;
      }
      if (wasCountdownActiveRef.current) {
        wasCountdownActiveRef.current = false;
        syncedCountdownKeyRef.current = '';
        const nextVal =
          kickCountdown.remainingMs === 0 ? '0' : String(duelConfig.autoListMs || 60000);
        setAutoListMs((prev) => (prev === nextVal ? prev : nextVal));
      } else if (kickCountdown.remainingMs === 0 && canSyncFieldFromServer('autoListMs')) {
        setAutoListMs((prev) => (prev === '0' ? prev : '0'));
      } else if (
        duelConfig.autoListMs &&
        duelConfig.autoListMs !== lastSyncedServerConfigRef.current.autoListMs &&
        canSyncFieldFromServer('autoListMs')
      ) {
        lastSyncedServerConfigRef.current.autoListMs = duelConfig.autoListMs;
        const nextVal = String(duelConfig.autoListMs);
        setAutoListMs((prev) => (prev === nextVal ? prev : nextVal));
      } else if (duelConfig.autoListMs && autoListMs === String(duelConfig.autoListMs)) {
        lastSyncedServerConfigRef.current.autoListMs = duelConfig.autoListMs;
      }
      return;
    }

    if (focusedFieldRef.current === 'autoListMs') {
      focusedFieldRef.current = null;
    }

    const key = String(kickCountdown.startedAtMs);
    if (resetGuardRef.current.active) {
      const expired = Date.now() - resetGuardRef.current.requestedAtMs > 1500;
      const newVote = key !== resetGuardRef.current.prevKey;
      if (!expired && !newVote) {
        return;
      }
      resetGuardRef.current.active = false;
      if (resetTimeoutRef.current) {
        clearTimeout(resetTimeoutRef.current);
        resetTimeoutRef.current = null;
      }
    }

    wasCountdownActiveRef.current = true;
    const baseRem = Math.max(0, kickCountdown.remainingMs ?? kickCountdown.durationMs);
    const snapWall = snapshotReceivedAtWall ?? Date.now();
    const candidateDeadlinePerf = snapshotReceivedAtPerf + baseRem;
    const candidateDeadlineWall = snapWall + baseRem;

    if (
      syncedCountdownKeyRef.current !== key ||
      Math.abs(candidateDeadlinePerf - localDeadlinePerfRef.current) > 120 ||
      Math.abs(candidateDeadlineWall - localDeadlineWallRef.current) > 250
    ) {
      syncedCountdownKeyRef.current = key;
      anchorSnapshotPerfRef.current = snapshotReceivedAtPerf;
      anchorSnapshotWallRef.current = snapWall;
      localDeadlinePerfRef.current = candidateDeadlinePerf;
      localDeadlineWallRef.current = candidateDeadlineWall;
    }
  }, [
    kickCountdown.active,
    kickCountdown.startedAtMs,
    kickCountdown.endsAtMs,
    kickCountdown.remainingMs,
    kickCountdown.durationMs,
    kickCountdown.accumulatedDelayMs,
    snapshotReceivedAtPerf,
    snapshotReceivedAtWall,
    duelConfig.autoListMs,
    resetGuardTick,
  ]);

  // Smooth ~20fps display-only countdown ticker updating DOM input directly (resilient to minimize/sleep)
  useEffect(() => {
    if (!isActive || !kickCountdown.active) {
      return;
    }
    const key = String(kickCountdown.startedAtMs);
    if (resetGuardRef.current.active) {
      const expired = Date.now() - resetGuardRef.current.requestedAtMs > 1500;
      const newVote = key !== resetGuardRef.current.prevKey;
      if (!expired && !newVote) {
        return;
      }
      resetGuardRef.current.active = false;
    }

    if (syncedCountdownKeyRef.current !== key || localDeadlinePerfRef.current <= 0) {
      const baseRem = Math.max(0, kickCountdown.remainingMs ?? kickCountdown.durationMs);
      const snapWall = snapshotReceivedAtWall ?? Date.now();
      syncedCountdownKeyRef.current = key;
      anchorSnapshotPerfRef.current = snapshotReceivedAtPerf;
      anchorSnapshotWallRef.current = snapWall;
      localDeadlinePerfRef.current = snapshotReceivedAtPerf + baseRem;
      localDeadlineWallRef.current = snapWall + baseRem;
    }

    const tick = () => {
      if (resetGuardRef.current.active) {
        const expired = Date.now() - resetGuardRef.current.requestedAtMs > 1500;
        const newVote = key !== resetGuardRef.current.prevKey;
        if (!expired && !newVote) return;
        resetGuardRef.current.active = false;
      }
      const perfNow = performance.now();
      const wallNow = Date.now();
      const elapsedPerf = Math.max(0, perfNow - anchorSnapshotPerfRef.current);
      const elapsedWall = Math.max(0, wallNow - anchorSnapshotWallRef.current);
      const rawRem =
        elapsedWall - elapsedPerf > 150
          ? localDeadlineWallRef.current - wallNow
          : localDeadlinePerfRef.current - perfNow;
      const rem = Math.max(0, Math.round(rawRem));
      const nextStr = String(rem);
      if (autoListInputRef.current && autoListInputRef.current.value !== nextStr) {
        autoListInputRef.current.value = nextStr;
      }
    };

    tick();
    const rafId =
      typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
        ? window.requestAnimationFrame(tick)
        : 0;
    const intervalId = setInterval(tick, 50);
    const onVisChange = () => {
      if (document.visibilityState === 'visible') {
        tick();
        void refreshEngineSnapshot();
      }
    };
    document.addEventListener('visibilitychange', onVisChange);
    window.addEventListener('pageshow', onVisChange);
    window.addEventListener('focus', onVisChange);

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      clearInterval(intervalId);
      document.removeEventListener('visibilitychange', onVisChange);
      window.removeEventListener('pageshow', onVisChange);
      window.removeEventListener('focus', onVisChange);
    };
  }, [
    isActive,
    kickCountdown.active,
    kickCountdown.startedAtMs,
    resetGuardTick,
  ]);

  useEffect(() => {
    if (!kickCountdown.active && autoListInputRef.current && autoListInputRef.current.value !== autoListMs) {
      autoListInputRef.current.value = autoListMs;
    }
  }, [autoListMs, kickCountdown.active]);

  useEffect(() => {
    const info = listTriggerRef.current;
    if (!info.awaiting) return;
    if (roomRoster?.updatedAt && roomRoster.updatedAt !== info.prevUpdatedAt) {
      info.awaiting = false;
      clearListPollTimers();
      const added = duelConfig.targets.length - info.prevTargetCount;
      if (added > 0) {
        onNotifyRef.current(
          'success',
          `${added} target berpola/berurutan otomatis dipindahkan ke daftar TARGET.`
        );
      }
    }
  }, [duelConfig.targets.length, roomRoster?.updatedAt]);

  async function handleListUsers() {
    const targetRoom = resolveLiveRoom();
    if (!targetRoom) {
      onNotify('error', 'Nama room wajib diisi.');
      return;
    }
    delete debouncedPatchRef.current.targets;
    delete queuedPatchRef.current.targets;
    lastLocalEditAtRef.current.targets = 0;
    await runBusy('list', async () => {
      listTriggerRef.current = {
        awaiting: true,
        prevTargetCount: 0,
        prevUpdatedAt: roomRoster?.updatedAt,
      };
      await apiRequest('/api/rooms/participants', 'POST', {
        room: targetRoom,
        autoDetectTargets: true,
      });
      clearListPollTimers();
      listPollTimersRef.current = [
        setTimeout(() => void refreshEngineSnapshot(), 550),
        setTimeout(() => void refreshEngineSnapshot(), 1300),
      ];
      onNotify('success', `Mengambil LIST USER dari room "${targetRoom}".`);
    });
  }

  async function handleResetCountdown() {
    if (resetTimeoutRef.current) {
      clearTimeout(resetTimeoutRef.current);
      resetTimeoutRef.current = null;
    }
    resetGuardRef.current = {
      active: kickCountdown.active,
      prevKey: String(kickCountdown.startedAtMs),
      requestedAtMs: Date.now(),
    };
    if (kickCountdown.active) {
      resetTimeoutRef.current = setTimeout(() => {
        resetTimeoutRef.current = null;
        if (resetGuardRef.current.active) {
          resetGuardRef.current.active = false;
          setResetGuardTick((n) => n + 1);
        }
      }, 1550);
    }
    wasCountdownActiveRef.current = false;
    syncedCountdownKeyRef.current = '';
    lastLocalEditAtRef.current.autoListMs = Date.now();
    setAutoListMs('60000');
    if (autoListInputRef.current) {
      autoListInputRef.current.value = '60000';
    }
    try {
      await apiRequest('/api/duel/countdown/reset', 'POST');
      onNotify('success', 'Timer countdown direset ke 60000. Menunggu event room.kick.state berikutnya.');
    } catch (err) {
      resetGuardRef.current.active = false;
      if (resetTimeoutRef.current) {
        clearTimeout(resetTimeoutRef.current);
        resetTimeoutRef.current = null;
      }
      setResetGuardTick((n) => n + 1);
      onNotify('error', (err as Error).message);
    }
  }

  async function handleAddTarget(username: string) {
    const clean = username.trim();
    if (!clean) return;
    const cleanLower = clean.toLowerCase();
    if (botUserSet.has(cleanLower)) {
      onNotify('error', `"${clean}" adalah akun skuad sendiri (dilindungi).`);
      return;
    }
    const current = localTargetsRef.current;
    const alreadyExists = current.some((t) => t.toLowerCase() === cleanLower);
    if (current.length >= 10 && !alreadyExists) {
      onNotify('error', 'List TARGET maksimal 10 username.');
      return;
    }
    const next = alreadyExists ? current : [...current, clean].slice(0, 10);
    localTargetsRef.current = next;
    setLocalTargets(next);
    lastLocalEditAtRef.current.targets = Date.now();
    if (kickedSet.has(cleanLower)) {
      void apiRequest('/api/duel/targets/unkick', 'POST', { username: clean }).catch(() => {});
    }
    await patchConfig({ targets: next });
  }

  async function handleUnmarkKicked(username: string) {
    try {
      await apiRequest('/api/duel/targets/unkick', 'POST', { username });
    } catch (err) {
      onNotify('error', (err as Error).message);
    }
  }

  async function handleRemoveTarget(username: string) {
    const cleanLower = username.toLowerCase();
    const next = localTargetsRef.current.filter((t) => t.toLowerCase() !== cleanLower);
    localTargetsRef.current = next;
    setLocalTargets(next);
    lastLocalEditAtRef.current.targets = Date.now();
    await patchConfig({ targets: next });
  }

  async function handleClearTargets() {
    localTargetsRef.current = [];
    setLocalTargets([]);
    lastLocalEditAtRef.current.targets = Date.now();
    await patchConfig({ targets: [] });
    onNotify('success', 'Daftar TARGET dikosongkan.');
  }

  function parseNumOrDefault(raw: string, fallback: number, min = 0, max?: number): number {
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isFinite(parsed)) return fallback;
    const clampedMin = Math.max(min, parsed);
    return max !== undefined ? Math.min(max, clampedMin) : clampedMin;
  }

  function parseDecimalOrDefault(raw: string, fallback: number, min = 0): number {
    const normalized = raw.trim().replace(',', '.');
    if (!normalized) return fallback;
    const parsed = Number.parseFloat(normalized);
    return Number.isFinite(parsed)
      ? Math.max(min, Math.round(parsed * 1000) / 1000)
      : fallback;
  }

  function currentKickPayload() {
    const rawAutoList = autoListInputRef.current?.value ?? autoListMs;
    return {
      arenaRoom: resolveLiveRoom(),
      autoListMs: parseNumOrDefault(rawAutoList, 60000, 1500),
      timerKickAllMs: parseNumOrDefault(timerKickAllMs, 100, 0),
      kickLimit: parseNumOrDefault(kickLimit, 200, 1, 200),
      delaySocketMs: parseDecimalOrDefault(delaySocketMs, 10, 0),
      delayTargetMs: parseDecimalOrDefault(delayTargetMs, 10, 0),
      loopCount: parseNumOrDefault(loopCount, 50, 1),
      targetOrder,
      kickMethod,
      socketDelayApply,
      targetDelayApply,
    };
  }

  async function handleKickAllOrStop() {
    if (duelRun.running) {
      await runBusy('stop', async () => {
        await apiRequest('/api/duel/stop', 'POST');
        onNotify('success', 'Eksekusi KICK ALL dihentikan.');
      });
      return;
    }
    if (syncTimerRef.current) {
      clearTimeout(syncTimerRef.current);
      syncTimerRef.current = null;
    }
    debouncedPatchRef.current = {};
    queuedPatchRef.current = {};
    await runBusy('kickall', async () => {
      await apiRequest('/api/duel/kick-all', 'POST', {
        ...currentKickPayload(),
        targets: localTargetsRef.current,
      });
      onNotify(
        'success',
        `KICK ALL dimulai [${kickMethod === 'rotary' ? 'Rotary' : 'Pararel'}] (${localTargetsRef.current.length} target · ${readyBots.length} socket).`
      );
    });
  }

  function handleSaveSet() {
    const rawName = presetName.trim().replace(/\.json$/i, '').trim() || 'kickset1';
    const data = {
      ...currentKickPayload(),
      targets: localTargetsRef.current,
    };
    writeStoredPreset('migsock_kick_presets', rawName, data);
    setSavedPresetNames(Object.keys(readStoredPresetMap<Record<string, unknown>>('migsock_kick_presets')));

    const filename = `${rawName}.json`;
    const res = exportPresetFile(filename, JSON.stringify(data, null, 2), 'application/json', 'set');
    if (!res.ok) {
      onNotify('error', `Gagal mendownload file "${filename}".`);
      return;
    }
    if (res.savedToAndroid && res.location) {
      onNotify('success', `Kick preset "${rawName}" didownload ke ${res.location}.`);
    } else {
      onNotify(
        'success',
        `Kick preset "${rawName}" disimpan & file "${filename}" didownload (folder set).`
      );
    }
  }

  function applyLoadedSet(data: Record<string, unknown>) {
    const now = Date.now();
    const payload: Record<string, unknown> = { ...data };
    if (typeof data.arenaRoom === 'string') {
      const trimmedRoom = data.arenaRoom.trim();
      if (trimmedRoom.length > 0) {
        lastLocalEditAtRef.current.arenaRoom = now;
        lastSyncedServerRoomRef.current = trimmedRoom;
        roomClearedByUserRef.current = false;
        setRoomInput(data.arenaRoom);
        localStorage.setItem('migsock_arena_room', trimmedRoom);
        payload.arenaRoom = trimmedRoom;
      } else {
        delete payload.arenaRoom;
      }
    }
    if (typeof data.autoListMs === 'number') {
      lastLocalEditAtRef.current.autoListMs = now;
      setAutoListMs(String(data.autoListMs));
    }
    if (typeof data.timerKickAllMs === 'number') {
      lastLocalEditAtRef.current.timerKickAllMs = now;
      setTimerKickAllMs(String(data.timerKickAllMs));
    }
    if (typeof data.kickLimit === 'number') {
      lastLocalEditAtRef.current.kickLimit = now;
      setKickLimit(String(Math.min(200, Math.max(1, Math.floor(data.kickLimit)))));
    }
    if (typeof data.delaySocketMs === 'number') {
      lastLocalEditAtRef.current.delaySocketMs = now;
      setDelaySocketMs(String(data.delaySocketMs));
    }
    if (typeof data.delayTargetMs === 'number') {
      lastLocalEditAtRef.current.delayTargetMs = now;
      setDelayTargetMs(String(data.delayTargetMs));
    }
    if (typeof data.loopCount === 'number') {
      lastLocalEditAtRef.current.loopCount = now;
      setLoopCount(String(data.loopCount));
    }
    if (
      data.targetOrder === 'ascending' ||
      data.targetOrder === 'descending' ||
      data.targetOrder === 'random'
    ) {
      lastLocalEditAtRef.current.targetOrder = now;
      setTargetOrder(data.targetOrder);
    }
    if (data.kickMethod === 'parallel' || data.kickMethod === 'rotary') {
      lastLocalEditAtRef.current.kickMethod = now;
      setKickMethod(data.kickMethod);
    }
    if (typeof data.socketDelayApply === 'number' && Number.isFinite(data.socketDelayApply)) {
      lastLocalEditAtRef.current.socketDelayApply = now;
      setSocketDelayApply(Math.max(1, Math.min(5, Math.floor(data.socketDelayApply))));
    }
    if (typeof data.targetDelayApply === 'number' && Number.isFinite(data.targetDelayApply)) {
      lastLocalEditAtRef.current.targetDelayApply = now;
      setTargetDelayApply(Math.max(1, Math.min(5, Math.floor(data.targetDelayApply))));
    }
    let patched = payload;
    if (Array.isArray(data.targets)) {
      const nextTargets = Array.from(
        new Set(
          data.targets
            .filter((t): t is string => typeof t === 'string')
            .map((t) => t.trim())
            .filter(Boolean)
        )
      ).slice(0, 10);
      lastLocalEditAtRef.current.targets = now;
      localTargetsRef.current = nextTargets;
      setLocalTargets(nextTargets);
      patched = { ...payload, targets: nextTargets };
    }
    void patchConfig(patched);
  }

  function updatePresetName(next: string) {
    setPresetName(next);
    localStorage.setItem('migsock_duel_preset_name', next);
  }

  function handleLoadSet() {
    setSavedPresetNames(Object.keys(readStoredPresetMap<Record<string, unknown>>('migsock_kick_presets')));
    setLoadModalOpen(true);
  }

  function handleLoadStoredSet(name: string) {
    const store = readStoredPresetMap<Record<string, unknown>>('migsock_kick_presets');
    const data = store[name];
    if (!data) {
      onNotify('error', `Preset "${name}" tidak ditemukan.`);
      return;
    }
    applyLoadedSet(data);
    updatePresetName(name);
    setLoadModalOpen(false);
    onNotify('success', `Kick preset "${name}" berhasil dimuat.`);
  }

  function handleDeleteStoredSet(name: string) {
    deleteStoredPreset('migsock_kick_presets', name);
    setSavedPresetNames(Object.keys(readStoredPresetMap<Record<string, unknown>>('migsock_kick_presets')));
    onNotify('success', `Kick preset "${name}" dihapus.`);
  }

  function handleFilePicked(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const baseName = file.name.replace(/\.json$/i, '').trim() || 'kickset1';
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result ?? '')) as Record<string, unknown>;
        applyLoadedSet(parsed);
        updatePresetName(baseName);
        writeStoredPreset('migsock_kick_presets', baseName, parsed);
        setSavedPresetNames(Object.keys(readStoredPresetMap<Record<string, unknown>>('migsock_kick_presets')));
        setLoadModalOpen(false);
        onNotify('success', `Preset dari ${file.name} dimuat.`);
      } catch {
        onNotify('error', 'File JSON kickset tidak valid.');
      }
    };
    reader.readAsText(file);
    e.target.value = '';
  }

  return (
    <div className="space-y-4">
      <input
        ref={fileInputRef}
        type="file"
        accept=".json"
        onChange={handleFilePicked}
        className="hidden"
      />

      {/* Desktop 2-column split, Mobile single stack matching screenshots */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12 items-start">
        {/* Left: USER | TARGET + ROOM + LIST USER + AUTO-LIST TIMER */}
        <div className="space-y-4 lg:col-span-6">
          <section className={`rounded-2xl border p-3.5 space-y-3.5 ${theme.cardBg} ${theme.cardBorder}`}>
            {/* Dual Box: USER & TARGET */}
            <div className="grid grid-cols-2 gap-2.5 sm:gap-3">
              {/* USER Box */}
              <div className={`flex flex-col rounded-2xl border border-sky-500/30 p-2.5 sm:p-3 ${theme.inputBg}`}>
                <div className="mb-2.5 flex items-center justify-between gap-1">
                  <div className="flex items-center gap-1.5 text-xs font-bold tracking-wider uppercase">
                    <Users className="h-3.5 w-3.5 text-sky-500 shrink-0" />
                    <span>USER</span>
                  </div>
                  <span className="inline-flex h-6 min-w-6 items-center justify-center rounded-full bg-sky-600/80 px-2 font-mono text-[11px] font-bold text-white tabular-nums">
                    {participants.length}
                  </span>
                </div>

                <div className="h-52 space-y-1 overflow-y-auto pr-0.5">
                  {participants.length === 0 ? (
                    <p className={`pt-16 text-center text-[11px] ${theme.textMuted}`}>
                      Klik LIST USER
                    </p>
                  ) : (
                    participants.map((p) => {
                      const isSelf = botUserSet.has(p.username.toLowerCase());
                      const alreadyTarget = targetSet.has(p.username.toLowerCase());
                      const isKicked = kickedSet.has(p.username.toLowerCase());
                      return (
                        <button
                          key={p.username}
                          type="button"
                          onClick={() => {
                            if (!isSelf && (!alreadyTarget || isKicked)) {
                              void handleAddTarget(p.username);
                            }
                          }}
                          className={`flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left text-xs font-mono transition-colors ${
                            isSelf
                              ? theme.isDark
                                ? 'text-emerald-400/80 cursor-default'
                                : 'text-emerald-700 font-semibold cursor-default'
                              : isKicked
                                ? theme.isDark
                                  ? 'bg-rose-950/30 text-rose-300/80'
                                  : 'bg-rose-100 text-rose-700'
                                : alreadyTarget
                                  ? theme.isDark
                                    ? 'bg-purple-950/30 text-purple-300'
                                    : 'bg-purple-100 text-purple-800'
                                  : theme.isDark
                                    ? 'hover:bg-slate-800/70'
                                    : 'hover:bg-slate-200/70'
                          }`}
                        >
                          <span className={`truncate ${isKicked ? 'line-through' : ''}`}>{p.username}</span>
                          <span className="ml-1 shrink-0 text-[10px] opacity-80">
                            {isSelf ? 'SKUAD' : isKicked ? 'KICKED' : alreadyTarget ? '✓' : '+'}
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>

              {/* TARGET Box */}
              <div className={`flex flex-col rounded-2xl border border-purple-500/35 p-2.5 sm:p-3 ${theme.inputBg}`}>
                <div className="mb-2.5 flex items-center justify-between gap-1">
                  <div className="flex items-center gap-1.5 text-xs font-bold tracking-wider uppercase min-w-0">
                    <Crosshair className="h-3.5 w-3.5 text-rose-500 shrink-0" />
                    <span className="truncate">TARGET</span>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <span className="inline-flex h-6 min-w-6 items-center justify-center rounded-full bg-purple-600/85 px-2 font-mono text-[11px] font-bold text-white tabular-nums">
                      {localTargets.length}
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleClearTargets()}
                      aria-label="Kosongkan target"
                      className={`inline-flex h-6 w-6 items-center justify-center rounded-lg border ${theme.cardBorder} text-slate-400 hover:text-rose-500`}
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                </div>

                <div className="h-52 space-y-1 overflow-y-auto pr-0.5">
                  {localTargets.length === 0 ? (
                    <p className={`pt-16 text-center text-[11px] ${theme.textMuted}`}>
                      Tap user di daftar USER
                    </p>
                  ) : (
                    localTargets.map((t) => {
                      const isKicked = kickedSet.has(t.toLowerCase());
                      return (
                        <div
                          key={t}
                          className={`flex items-center justify-between gap-1.5 rounded-lg px-2 py-1.5 text-xs font-mono ${
                            isKicked
                              ? theme.isDark
                                ? 'border border-rose-500/30 bg-rose-950/35 text-rose-300/80'
                                : 'border border-rose-300 bg-rose-100 text-rose-800'
                              : theme.isDark
                                ? 'bg-purple-950/25'
                                : 'bg-purple-100/80 text-purple-950'
                          }`}
                        >
                          <span className={`min-w-0 flex-1 truncate ${isKicked ? 'line-through' : ''}`}>
                            {t}
                          </span>
                          {isKicked && (
                            <button
                              type="button"
                              onClick={() => void handleUnmarkKicked(t)}
                              className={`shrink-0 rounded px-1.5 py-0.5 text-[9px] font-bold tracking-wider uppercase ${
                                theme.isDark
                                  ? 'bg-rose-500/20 text-rose-300 hover:bg-rose-500/35'
                                  : 'bg-rose-200 text-rose-800 hover:bg-rose-300'
                              }`}
                            >
                              KICKED
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => void handleRemoveTarget(t)}
                            className="shrink-0 text-[11px] text-rose-500 hover:text-rose-400"
                            aria-label={`Hapus ${t}`}
                          >
                            ×
                          </button>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            </div>

            {/* ROOM + ENTER ALL + LEAVE ALL */}
            <div>
              <label className={`mb-1.5 block text-[10px] font-bold tracking-wider uppercase ${theme.textMuted}`}>
                ROOM
              </label>
              <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                <input
                  ref={roomInputRef}
                  type="text"
                  value={roomInput}
                  onFocus={() => {
                    focusedFieldRef.current = 'arenaRoom';
                  }}
                  onChange={(e) => {
                    const next = e.target.value;
                    setRoomInput(next);
                    lastLocalEditAtRef.current.arenaRoom = Date.now();
                    const trimmed = next.trim();
                    roomClearedByUserRef.current = trimmed.length === 0;
                    localStorage.setItem('migsock_arena_room', trimmed);
                    schedulePatch({ arenaRoom: trimmed }, 450);
                  }}
                  onBlur={() => {
                    if (focusedFieldRef.current === 'arenaRoom') {
                      focusedFieldRef.current = null;
                    }
                    const trimmed = (roomInputRef.current?.value ?? roomInput).trim();
                    roomClearedByUserRef.current = trimmed.length === 0;
                    localStorage.setItem('migsock_arena_room', trimmed);
                    if (
                      trimmed !== duelConfig.arenaRoom.trim() ||
                      'arenaRoom' in debouncedPatchRef.current ||
                      'arenaRoom' in queuedPatchRef.current
                    ) {
                      lastLocalEditAtRef.current.arenaRoom = Date.now();
                      void patchConfig({ arenaRoom: trimmed });
                    }
                  }}
                  placeholder="Nama room"
                  className={`min-w-0 w-full sm:flex-1 rounded-xl border px-3.5 py-2.5 text-sm font-mono focus:outline-none ${theme.inputBg} ${theme.inputBorder}`}
                />
                <div className="grid grid-cols-2 sm:flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={busyKey === 'enter' || readyBots.length === 0}
                    onClick={() => void handleEnterAll()}
                    className={`inline-flex items-center justify-center gap-1.5 rounded-xl px-3.5 py-2.5 text-[11px] font-bold uppercase tracking-wide whitespace-nowrap shrink-0 disabled:opacity-40 ${theme.darkBtn}`}
                  >
                    <ArrowRight className="h-3.5 w-3.5" />
                    ENTER ALL
                  </button>
                  <button
                    type="button"
                    disabled={busyKey === 'leave'}
                    onClick={() => void handleLeaveAll()}
                    className={`inline-flex items-center justify-center gap-1.5 rounded-xl px-3.5 py-2.5 text-[11px] font-bold uppercase tracking-wide whitespace-nowrap shrink-0 disabled:opacity-40 ${theme.darkBtn}`}
                  >
                    <ArrowLeft className="h-3.5 w-3.5" />
                    LEAVE ALL
                  </button>
                </div>
              </div>
            </div>

            {/* Full-Width Emerald LIST USER */}
            <button
              type="button"
              disabled={
                busyKey === 'list' ||
                (readyBots.length === 0 && snapshot.bankBot?.status !== 'ready')
              }
              onClick={() => void handleListUsers()}
              className={`flex w-full items-center justify-center gap-2 rounded-xl py-3 text-xs font-bold tracking-wider uppercase transition-colors disabled:opacity-45 ${theme.emeraldBtn}`}
            >
              <List className="h-4 w-4" />
              LIST USER
            </button>

            {/* Timer Countdown Row */}
            <div className="space-y-1.5">
              <div className="flex items-center gap-2.5">
                <div
                  aria-hidden="true"
                  className={`inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border ${theme.inputBg} ${
                    kickCountdown.active ? 'border-emerald-500/60 text-emerald-400' : `${theme.cardBorder} text-sky-400`
                  }`}
                >
                  <Timer className={`h-4 w-4 ${kickCountdown.active ? 'animate-pulse' : ''}`} />
                </div>
                <input
                  ref={autoListInputRef}
                  type="number"
                  defaultValue={autoListMs}
                  readOnly={kickCountdown.active}
                  onFocus={() => {
                    focusedFieldRef.current = 'autoListMs';
                  }}
                  onChange={(e) => {
                    if (!kickCountdown.active) {
                      lastLocalEditAtRef.current.autoListMs = Date.now();
                      setAutoListMs(e.target.value);
                    }
                  }}
                  onBlur={() => {
                    if (focusedFieldRef.current === 'autoListMs') {
                      focusedFieldRef.current = null;
                    }
                    if (!kickCountdown.active) {
                      const raw = autoListInputRef.current?.value ?? autoListMs;
                      const val = Math.max(1500, Number.parseInt(raw, 10) || 60000);
                      setAutoListMs(String(val));
                      if (
                        val !== (duelConfig.autoListMs || 60000) ||
                        'autoListMs' in debouncedPatchRef.current ||
                        'autoListMs' in queuedPatchRef.current
                      ) {
                        lastLocalEditAtRef.current.autoListMs = Date.now();
                        void patchConfig({ autoListMs: val });
                      }
                    }
                  }}
                  aria-label="Timer Countdown (ms)"
                  className={`min-w-0 flex-1 rounded-xl border px-3 py-2.5 text-center font-mono text-sm font-bold tabular-nums focus:outline-none ${theme.inputBg} ${theme.inputBorder}`}
                />
                <button
                  type="button"
                  onClick={() => void handleResetCountdown()}
                  aria-label="Reset timer countdown"
                  title="Reset Timer"
                  className={`inline-flex h-11 w-11 items-center justify-center rounded-xl shrink-0 transition-colors ${theme.darkBtn}`}
                >
                  <RotateCcw className="h-4 w-4" />
                </button>
              </div>
              {kickCountdown.active && (
                <div className={`flex flex-wrap items-center justify-between gap-2 px-1 font-mono text-[10px] tabular-nums ${theme.textMuted}`}>
                  <span className={theme.isDark ? 'text-emerald-400' : 'text-emerald-700 font-semibold'}>
                    Timer Server Mig33 ({kickCountdown.serverSynced ? 'Server Sync' : 'RTT Sync'})
                    {Array.isArray(kickCountdown.checkedDelayCheckpoints) &&
                      kickCountdown.checkedDelayCheckpoints.length > 0 && (
                        <> · Cek: {kickCountdown.checkedDelayCheckpoints.map((s) => `${s}s`).join(', ')}</>
                      )}
                  </span>
                  <span>
                    Jeda terakumulasi: -{Math.max(0, Math.round(kickCountdown.accumulatedDelayMs ?? 0))} ms
                  </span>
                </div>
              )}
            </div>
          </section>

          {/* Compact Live Room Activity / Telemetry Box */}
          <section className={`rounded-2xl border p-3.5 text-xs ${theme.cardBg} ${theme.cardBorder}`}>
            <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px]">
              <span>
                Socket Ready:{' '}
                <strong className={theme.isDark ? 'text-emerald-400' : 'text-emerald-700'}>
                  {readyBots.length}
                </strong>
                /{bots.length}
                {duelRun.totalLoops > 0 && (
                  <>
                    {' '}
                    · Loop:{' '}
                    <strong className={`tabular-nums ${theme.isDark ? 'text-sky-400' : 'text-sky-700'}`}>
                      {duelRun.currentLoop}/{duelRun.totalLoops}
                    </strong>
                  </>
                )}
              </span>
              <span>
                Votes:{' '}
                <strong className={theme.isDark ? 'text-rose-400' : 'text-rose-600'}>
                  {duelStats.totalVotesSent}
                </strong>{' '}
                · Sukses:{' '}
                <strong className={theme.isDark ? 'text-emerald-400' : 'text-emerald-700'}>
                  {duelStats.jobsSucceeded}
                </strong>{' '}
                · Gagal:{' '}
                <strong className={theme.isDark ? 'text-amber-400' : 'text-amber-600'}>
                  {duelStats.jobsFailed}
                </strong>
              </span>
            </div>
            {roomEvents.length > 0 && (
              <div className={`mt-2.5 max-h-28 space-y-1 overflow-y-auto border-t pt-2 font-mono text-[11px] ${theme.cardBorder} ${theme.textMuted}`}>
                {roomEvents.slice(0, 6).map((ev) => (
                  <div key={ev.id} className="truncate">
                    <span className={`font-semibold ${theme.textPrimary}`}>{ev.username}</span>{' '}
                    <span className="opacity-75">{ev.eventType}</span> {ev.text}
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>

        {/* Right: Kick Config Grid + Split Socket + SaveLoad + OFF / KICK ALL */}
        <div className="space-y-4 lg:col-span-6">
          <section className={`rounded-2xl border p-4 space-y-4 ${theme.cardBg} ${theme.cardBorder}`}>
            {/* Kick Config Grid */}
            <div className="grid grid-cols-6 gap-2 sm:gap-3">
              <div className="col-span-3 flex flex-col justify-end">
                <label className={`mb-1 block text-[10px] font-bold tracking-wider uppercase ${theme.textMuted}`}>
                  TIMER KICKALL (MS)
                </label>
                <input
                  type="number"
                  value={timerKickAllMs}
                  onFocus={() => {
                    focusedFieldRef.current = 'timerKickAllMs';
                  }}
                  onChange={(e) => {
                    lastLocalEditAtRef.current.timerKickAllMs = Date.now();
                    setTimerKickAllMs(e.target.value);
                    const parsed = Number.parseInt(e.target.value, 10);
                    if (Number.isFinite(parsed) && parsed >= 0) {
                      schedulePatch({ timerKickAllMs: parsed });
                    }
                  }}
                  onBlur={() => {
                    if (focusedFieldRef.current === 'timerKickAllMs') {
                      focusedFieldRef.current = null;
                    }
                    const val = parseNumOrDefault(timerKickAllMs, 100, 0);
                    setTimerKickAllMs(String(val));
                    if (
                      val !== (duelConfig.timerKickAllMs ?? 100) ||
                      'timerKickAllMs' in debouncedPatchRef.current ||
                      'timerKickAllMs' in queuedPatchRef.current
                    ) {
                      lastLocalEditAtRef.current.timerKickAllMs = Date.now();
                      void patchConfig({ timerKickAllMs: val });
                    }
                  }}
                  className={`w-full rounded-xl border px-3 py-2 text-sm font-mono tabular-nums focus:outline-none ${theme.inputBg} ${theme.inputBorder}`}
                />
              </div>

              <div className="col-span-3 flex flex-col justify-end">
                <label className={`mb-1 block text-[10px] font-bold tracking-wider uppercase ${theme.textMuted}`}>
                  KICK LIMIT
                </label>
                <input
                  type="number"
                  min={1}
                  max={200}
                  value={kickLimit}
                  onFocus={() => {
                    focusedFieldRef.current = 'kickLimit';
                  }}
                  onChange={(e) => {
                    lastLocalEditAtRef.current.kickLimit = Date.now();
                    setKickLimit(e.target.value);
                    const parsed = Number.parseInt(e.target.value, 10);
                    if (Number.isFinite(parsed) && parsed >= 1) {
                      schedulePatch({ kickLimit: Math.min(200, parsed) });
                    }
                  }}
                  onBlur={() => {
                    if (focusedFieldRef.current === 'kickLimit') {
                      focusedFieldRef.current = null;
                    }
                    const val = parseNumOrDefault(kickLimit, 200, 1, 200);
                    setKickLimit(String(val));
                    if (
                      val !== Math.min(200, Math.max(1, duelConfig.kickLimit ?? 200)) ||
                      'kickLimit' in debouncedPatchRef.current ||
                      'kickLimit' in queuedPatchRef.current
                    ) {
                      lastLocalEditAtRef.current.kickLimit = Date.now();
                      void patchConfig({ kickLimit: val });
                    }
                  }}
                  className={`w-full rounded-xl border px-3 py-2 text-sm font-mono tabular-nums focus:outline-none ${theme.inputBg} ${theme.inputBorder}`}
                />
              </div>

              <div className="col-span-2 flex flex-col justify-end">
                <label className={`mb-1 block text-[9.5px] sm:text-[10px] font-bold leading-tight tracking-wide sm:tracking-wider uppercase ${theme.textMuted}`}>
                  DELAY SOCKET (MS)
                </label>
                <input
                  type="text"
                  inputMode="decimal"
                  value={delaySocketMs}
                  placeholder="10"
                  onFocus={() => {
                    focusedFieldRef.current = 'delaySocketMs';
                  }}
                  onChange={(e) => {
                    lastLocalEditAtRef.current.delaySocketMs = Date.now();
                    const raw = e.target.value.replace(',', '.').replace(/[^0-9.]/g, '');
                    const firstDot = raw.indexOf('.');
                    const cleaned =
                      firstDot >= 0
                        ? raw.slice(0, firstDot + 1) + raw.slice(firstDot + 1).replace(/\./g, '')
                        : raw;
                    setDelaySocketMs(cleaned);
                    if (cleaned !== '' && !cleaned.endsWith('.')) {
                      const parsed = Number.parseFloat(cleaned);
                      if (Number.isFinite(parsed) && parsed >= 0) {
                        schedulePatch({ delaySocketMs: Math.round(parsed * 1000) / 1000 });
                      }
                    }
                  }}
                  onBlur={() => {
                    if (focusedFieldRef.current === 'delaySocketMs') {
                      focusedFieldRef.current = null;
                    }
                    const val = parseDecimalOrDefault(delaySocketMs, 10, 0);
                    setDelaySocketMs(String(val));
                    if (
                      val !== (duelConfig.delaySocketMs ?? 10) ||
                      'delaySocketMs' in debouncedPatchRef.current ||
                      'delaySocketMs' in queuedPatchRef.current
                    ) {
                      lastLocalEditAtRef.current.delaySocketMs = Date.now();
                      void patchConfig({ delaySocketMs: val });
                    }
                  }}
                  className={`w-full rounded-xl border px-2.5 sm:px-3 py-2 text-sm font-mono tabular-nums focus:outline-none ${theme.inputBg} ${theme.inputBorder}`}
                />
              </div>

              <div className="col-span-2 flex flex-col justify-end">
                <label className={`mb-1 block text-[9.5px] sm:text-[10px] font-bold leading-tight tracking-wide sm:tracking-wider uppercase ${theme.textMuted}`}>
                  DELAY TARGET (MS)
                </label>
                <input
                  type="text"
                  inputMode="decimal"
                  value={delayTargetMs}
                  placeholder="10"
                  onFocus={() => {
                    focusedFieldRef.current = 'delayTargetMs';
                  }}
                  onChange={(e) => {
                    lastLocalEditAtRef.current.delayTargetMs = Date.now();
                    const raw = e.target.value.replace(',', '.').replace(/[^0-9.]/g, '');
                    const firstDot = raw.indexOf('.');
                    const cleaned =
                      firstDot >= 0
                        ? raw.slice(0, firstDot + 1) + raw.slice(firstDot + 1).replace(/\./g, '')
                        : raw;
                    setDelayTargetMs(cleaned);
                    if (cleaned !== '' && !cleaned.endsWith('.')) {
                      const parsed = Number.parseFloat(cleaned);
                      if (Number.isFinite(parsed) && parsed >= 0) {
                        schedulePatch({ delayTargetMs: Math.round(parsed * 1000) / 1000 });
                      }
                    }
                  }}
                  onBlur={() => {
                    if (focusedFieldRef.current === 'delayTargetMs') {
                      focusedFieldRef.current = null;
                    }
                    const val = parseDecimalOrDefault(delayTargetMs, 10, 0);
                    setDelayTargetMs(String(val));
                    if (
                      val !== (duelConfig.delayTargetMs ?? 10) ||
                      'delayTargetMs' in debouncedPatchRef.current ||
                      'delayTargetMs' in queuedPatchRef.current
                    ) {
                      lastLocalEditAtRef.current.delayTargetMs = Date.now();
                      void patchConfig({ delayTargetMs: val });
                    }
                  }}
                  className={`w-full rounded-xl border px-2.5 sm:px-3 py-2 text-sm font-mono tabular-nums focus:outline-none ${theme.inputBg} ${theme.inputBorder}`}
                />
              </div>

              <div className="col-span-2 flex flex-col justify-end">
                <label className={`mb-1 block text-[9.5px] sm:text-[10px] font-bold leading-tight tracking-wide sm:tracking-wider uppercase ${theme.textMuted}`}>
                  LOOP
                </label>
                <input
                  type="number"
                  value={loopCount}
                  onFocus={() => {
                    focusedFieldRef.current = 'loopCount';
                  }}
                  onChange={(e) => {
                    lastLocalEditAtRef.current.loopCount = Date.now();
                    setLoopCount(e.target.value);
                    const parsed = Number.parseInt(e.target.value, 10);
                    if (Number.isFinite(parsed) && parsed >= 1) {
                      schedulePatch({ loopCount: parsed });
                    }
                  }}
                  onBlur={() => {
                    if (focusedFieldRef.current === 'loopCount') {
                      focusedFieldRef.current = null;
                    }
                    const val = parseNumOrDefault(loopCount, 50, 1);
                    setLoopCount(String(val));
                    if (
                      val !== (duelConfig.loopCount ?? 50) ||
                      'loopCount' in debouncedPatchRef.current ||
                      'loopCount' in queuedPatchRef.current
                    ) {
                      lastLocalEditAtRef.current.loopCount = Date.now();
                      void patchConfig({ loopCount: val });
                    }
                  }}
                  className={`w-full rounded-xl border px-2.5 sm:px-3 py-2 text-sm font-mono tabular-nums focus:outline-none ${theme.inputBg} ${theme.inputBorder}`}
                />
              </div>

              <div className="col-span-6 pt-0.5">
                <div className="mb-1.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
                  <label className={`text-[10px] font-bold tracking-wider uppercase ${theme.textMuted}`}>
                    TARGET ORDER
                  </label>
                  <span className={`font-mono text-[10px] ${theme.textMuted}`}>
                    {targetOrder === 'ascending'
                      ? 'Urutan 1-10'
                      : targetOrder === 'descending'
                        ? 'Urutan 10-1'
                        : 'Acak tiap loop'}
                  </span>
                </div>
                <div
                  role="radiogroup"
                  aria-label="TARGET ORDER"
                  className={`grid grid-cols-3 gap-1 sm:gap-1.5 rounded-xl border p-1 ${theme.inputBg} ${theme.inputBorder}`}
                >
                  <button
                    type="button"
                    role="radio"
                    aria-checked={targetOrder === 'ascending'}
                    onClick={() => {
                      if (targetOrder === 'ascending') return;
                      lastLocalEditAtRef.current.targetOrder = Date.now();
                      setTargetOrder('ascending');
                      void patchConfig({ targetOrder: 'ascending' });
                    }}
                    className={`flex min-w-0 items-center justify-center gap-1 sm:gap-1.5 rounded-lg border px-1.5 sm:px-2.5 py-2.5 text-[11px] sm:text-xs font-bold tracking-wide transition-all ${
                      targetOrder === 'ascending'
                        ? theme.isDark
                          ? 'border-emerald-500/45 bg-emerald-500/15 text-emerald-300 shadow-sm'
                          : 'border-emerald-300 bg-emerald-50 text-emerald-800 shadow-sm'
                        : `border-transparent ${theme.textMuted} hover:opacity-90`
                    }`}
                  >
                    <ArrowUp01 className="h-3.5 w-3.5 shrink-0" />
                    <span className="truncate">Ascending</span>
                  </button>

                  <button
                    type="button"
                    role="radio"
                    aria-checked={targetOrder === 'descending'}
                    onClick={() => {
                      if (targetOrder === 'descending') return;
                      lastLocalEditAtRef.current.targetOrder = Date.now();
                      setTargetOrder('descending');
                      void patchConfig({ targetOrder: 'descending' });
                    }}
                    className={`flex min-w-0 items-center justify-center gap-1 sm:gap-1.5 rounded-lg border px-1.5 sm:px-2.5 py-2.5 text-[11px] sm:text-xs font-bold tracking-wide transition-all ${
                      targetOrder === 'descending'
                        ? theme.isDark
                          ? 'border-amber-500/45 bg-amber-500/15 text-amber-300 shadow-sm'
                          : 'border-amber-300 bg-amber-50 text-amber-800 shadow-sm'
                        : `border-transparent ${theme.textMuted} hover:opacity-90`
                    }`}
                  >
                    <ArrowDown10 className="h-3.5 w-3.5 shrink-0" />
                    <span className="truncate">Descending</span>
                  </button>

                  <button
                    type="button"
                    role="radio"
                    aria-checked={targetOrder === 'random'}
                    onClick={() => {
                      if (targetOrder === 'random') return;
                      lastLocalEditAtRef.current.targetOrder = Date.now();
                      setTargetOrder('random');
                      void patchConfig({ targetOrder: 'random' });
                    }}
                    className={`flex min-w-0 items-center justify-center gap-1 sm:gap-1.5 rounded-lg border px-1.5 sm:px-2.5 py-2.5 text-[11px] sm:text-xs font-bold tracking-wide transition-all ${
                      targetOrder === 'random'
                        ? theme.isDark
                          ? 'border-violet-500/45 bg-violet-500/15 text-violet-300 shadow-sm'
                          : 'border-violet-300 bg-violet-50 text-violet-800 shadow-sm'
                        : `border-transparent ${theme.textMuted} hover:opacity-90`
                    }`}
                  >
                    <Shuffle className="h-3.5 w-3.5 shrink-0" />
                    <span className="truncate">Random</span>
                  </button>
                </div>
              </div>

              <div className="col-span-6 space-y-2.5">
                <div>
                  <div className="mb-1.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
                    <label className={`text-[10px] font-bold tracking-wider uppercase ${theme.textMuted}`}>
                      METODE KICK
                    </label>
                    <span className={`font-mono text-[10px] ${theme.textMuted}`}>
                      {kickMethod === 'rotary'
                        ? `Rotary · /${socketDelayApply} socket · /${targetDelayApply} target`
                        : 'Pararel · Serentak semua socket'}
                    </span>
                  </div>
                  <div
                    role="radiogroup"
                    aria-label="METODE KICK"
                    className={`grid grid-cols-2 gap-1.5 rounded-xl border p-1 ${theme.inputBg} ${theme.inputBorder}`}
                  >
                    <button
                      type="button"
                      role="radio"
                      aria-checked={kickMethod === 'parallel'}
                      onClick={() => {
                        if (kickMethod === 'parallel') return;
                        lastLocalEditAtRef.current.kickMethod = Date.now();
                        setKickMethod('parallel');
                        void patchConfig({ kickMethod: 'parallel' });
                      }}
                      className={`flex items-center justify-center gap-2 rounded-lg border px-3 py-2.5 text-xs font-bold tracking-wide transition-all ${
                        kickMethod === 'parallel'
                          ? theme.isDark
                            ? 'border-emerald-500/45 bg-emerald-500/15 text-emerald-300 shadow-sm'
                            : 'border-emerald-300 bg-emerald-50 text-emerald-800 shadow-sm'
                          : `border-transparent ${theme.textMuted} hover:opacity-90`
                      }`}
                    >
                      <Zap className="h-3.5 w-3.5 shrink-0" />
                      <span>Pararel</span>
                    </button>

                    <button
                      type="button"
                      role="radio"
                      aria-checked={kickMethod === 'rotary'}
                      onClick={() => {
                        if (kickMethod === 'rotary') return;
                        lastLocalEditAtRef.current.kickMethod = Date.now();
                        setKickMethod('rotary');
                        void patchConfig({ kickMethod: 'rotary' });
                      }}
                      className={`flex items-center justify-center gap-2 rounded-lg border px-3 py-2.5 text-xs font-bold tracking-wide transition-all ${
                        kickMethod === 'rotary'
                          ? theme.isDark
                            ? 'border-sky-500/45 bg-sky-500/15 text-sky-300 shadow-sm'
                            : 'border-sky-300 bg-sky-50 text-sky-800 shadow-sm'
                          : `border-transparent ${theme.textMuted} hover:opacity-90`
                      }`}
                    >
                      <RotateCcw className="h-3.5 w-3.5 shrink-0" />
                      <span>Rotary</span>
                    </button>
                  </div>
                </div>

                {kickMethod === 'rotary' && (
                  <div
                    className={`grid grid-cols-1 gap-2.5 rounded-xl border p-2.5 sm:grid-cols-2 sm:p-3 ${
                      theme.isDark
                        ? 'border-sky-500/30 bg-[#080E1A]/80'
                        : 'border-sky-200 bg-sky-50/50'
                    }`}
                  >
                    <div className={`rounded-lg border p-2.5 ${theme.cardBg} ${theme.cardBorder}`}>
                      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-1.5">
                        <label
                          className={`inline-flex items-center gap-1.5 text-[10px] font-bold tracking-wider uppercase ${theme.textMuted}`}
                        >
                          <Zap className="h-3 w-3 text-sky-400" />
                          <span>SOCKET DELAY APPLY</span>
                        </label>
                        <span
                          className={`font-mono text-[10px] font-semibold ${
                            theme.isDark ? 'text-sky-300' : 'text-sky-700'
                          }`}
                        >
                          {socketDelayApply === 1 ? 'Antar socket' : `Tiap ${socketDelayApply} socket`}
                        </span>
                      </div>
                      <div className="relative">
                        <select
                          value={socketDelayApply}
                          onChange={(e) => {
                            const nextApply = Math.max(
                              1,
                              Math.min(5, Number.parseInt(e.target.value, 10) || 1)
                            );
                            lastLocalEditAtRef.current.socketDelayApply = Date.now();
                            setSocketDelayApply(nextApply);
                            void patchConfig({ socketDelayApply: nextApply });
                          }}
                          className={`w-full appearance-none rounded-lg border py-2.5 pl-3 pr-8 text-xs font-mono font-semibold tabular-nums focus:outline-none ${theme.inputBg} ${theme.inputBorder} ${theme.textPrimary}`}
                        >
                          <option value={1}>1 — Antar Socket</option>
                          <option value={2}>2 — Setiap 2 Socket</option>
                          <option value={3}>3 — Setiap 3 Socket</option>
                          <option value={4}>4 — Setiap 4 Socket</option>
                          <option value={5}>5 — Setiap 5 Socket</option>
                        </select>
                        <ChevronDown
                          className={`pointer-events-none absolute right-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 ${theme.textMuted}`}
                        />
                      </div>
                    </div>

                    <div className={`rounded-lg border p-2.5 ${theme.cardBg} ${theme.cardBorder}`}>
                      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-1.5">
                        <label
                          className={`inline-flex items-center gap-1.5 text-[10px] font-bold tracking-wider uppercase ${theme.textMuted}`}
                        >
                          <Crosshair className="h-3 w-3 text-emerald-400" />
                          <span>TARGET DELAY APPLY</span>
                        </label>
                        <span
                          className={`font-mono text-[10px] font-semibold ${
                            theme.isDark ? 'text-emerald-300' : 'text-emerald-700'
                          }`}
                        >
                          {targetDelayApply === 1 ? 'Antar target' : `Tiap ${targetDelayApply} target`}
                        </span>
                      </div>
                      <div className="relative">
                        <select
                          value={targetDelayApply}
                          onChange={(e) => {
                            const nextApply = Math.max(
                              1,
                              Math.min(5, Number.parseInt(e.target.value, 10) || 1)
                            );
                            lastLocalEditAtRef.current.targetDelayApply = Date.now();
                            setTargetDelayApply(nextApply);
                            void patchConfig({ targetDelayApply: nextApply });
                          }}
                          className={`w-full appearance-none rounded-lg border py-2.5 pl-3 pr-8 text-xs font-mono font-semibold tabular-nums focus:outline-none ${theme.inputBg} ${theme.inputBorder} ${theme.textPrimary}`}
                        >
                          <option value={1}>1 — Antar Target</option>
                          <option value={2}>2 — Setiap 2 Target</option>
                          <option value={3}>3 — Setiap 3 Target</option>
                          <option value={4}>4 — Setiap 4 Target</option>
                          <option value={5}>5 — Setiap 5 Target</option>
                        </select>
                        <ChevronDown
                          className={`pointer-events-none absolute right-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 ${theme.textMuted}`}
                        />
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* SAVELOAD Row */}
            <div>
              <label className={`mb-1.5 block text-[10px] font-bold tracking-wider uppercase ${theme.textMuted}`}>
                SAVELOAD
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  value={presetName}
                  onChange={(e) => updatePresetName(e.target.value)}
                  placeholder="kickset1"
                  className={`min-w-[90px] flex-1 rounded-xl border px-3 py-2 text-xs font-mono focus:outline-none ${theme.inputBg} ${theme.inputBorder}`}
                />
                <select
                  value={presetFmt}
                  onChange={(e) => setPresetFmt(e.target.value as 'json')}
                  className={`rounded-xl border px-2.5 py-2 text-xs font-mono focus:outline-none ${theme.inputBg} ${theme.inputBorder}`}
                >
                  <option value="json">JSON</option>
                </select>
                <button
                  type="button"
                  onClick={handleSaveSet}
                  className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-bold uppercase tracking-wide whitespace-nowrap shrink-0 ${theme.limeBtn}`}
                >
                  <Save className="h-3.5 w-3.5" />
                  SAVE SET
                </button>
                <button
                  type="button"
                  onClick={handleLoadSet}
                  className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-bold uppercase tracking-wide whitespace-nowrap shrink-0 ${theme.darkBtn}`}
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  LOAD SET
                </button>
              </div>
            </div>

            {/* Bottom Execution Bar: KICK ALL + ANALYS + SANDBOX + KALIBRASI */}
            <div className="grid grid-cols-12 gap-2 pt-1">
              <button
                type="button"
                disabled={busyKey === 'kickall' || busyKey === 'stop'}
                onClick={() => void handleKickAllOrStop()}
                className={`col-span-12 flex items-center justify-center gap-2 rounded-xl py-3.5 text-xs font-bold tracking-wider uppercase transition-colors disabled:opacity-50 ${theme.coralBtn}`}
              >
                {duelRun.running ? (
                  <>
                    <Square className="h-4 w-4 fill-current" />
                    STOP ({duelRun.currentLoop}/{duelRun.totalLoops} · {duelRun.sent})
                  </>
                ) : (
                  <>
                    <Zap className="h-4 w-4" />
                    KICK ALL
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={() => setAnalysOpen(true)}
                className={`col-span-4 flex items-center justify-center gap-1.5 rounded-xl py-3 text-[11px] font-bold tracking-wider uppercase transition-colors ${theme.darkBtn}`}
              >
                <BarChart3 className="h-3.5 w-3.5 text-sky-400 shrink-0" />
                <span>ANALYS</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  const sVal = parseDecimalOrDefault(delaySocketMs, 10, 0);
                  const tVal = parseDecimalOrDefault(delayTargetMs, 10, 0);
                  const lVal = parseNumOrDefault(kickLimit, 200, 1, 200);
                  const loopVal = parseNumOrDefault(loopCount, 50, 1, 1000);
                  const activeTargets = localTargetsRef.current.filter(
                    (t) => !kickedSet.has(t.toLowerCase()) && !botUserSet.has(t.toLowerCase())
                  );
                  const tgtCountVal = Math.max(
                    1,
                    activeTargets.length || localTargetsRef.current.length || 10
                  );
                  const netInfo = computeLiveNetworkMetrics(snapshot);
                  setSandboxSockInput(String(sVal));
                  setSandboxTargetInput(String(tVal));
                  setSandboxLimitInput(String(lVal));
                  setSandboxLoopInput(String(loopVal));
                  setSandboxTargetCountInput(String(tgtCountVal));
                  setSandboxJitterInput(String(netInfo.jitterMs));
                  setSandboxKickMethod(kickMethod);
                  setSandboxSocketApply(socketDelayApply);
                  setSandboxTargetApply(targetDelayApply);
                  setSandboxResult(
                    computeSandboxKickRate({
                      delaySocketMs: sVal,
                      delayTargetMs: tVal,
                      kickLimit: lVal,
                      targetCount: tgtCountVal,
                      loopCount: loopVal,
                      networkJitterMs: netInfo.jitterMs,
                      networkInfo: netInfo,
                      readySockets: readyBots.length,
                      localApkMode: isApkLocalMode(),
                      kickMethod,
                      socketDelayApply,
                      targetDelayApply,
                    })
                  );
                  setSandboxOpen(true);
                }}
                className={`col-span-4 flex items-center justify-center gap-1.5 rounded-xl py-3 text-[11px] font-bold tracking-wider uppercase transition-colors ${theme.darkBtn}`}
              >
                <FlaskConical className="h-3.5 w-3.5 text-amber-400 shrink-0" />
                <span>SANDBOX</span>
              </button>
              <button
                type="button"
                onClick={() => setKalibrasiOpen(true)}
                className={`col-span-4 flex items-center justify-center gap-1.5 rounded-xl py-3 text-[11px] font-bold tracking-wider uppercase transition-colors ${theme.darkBtn}`}
              >
                {snapshot.calibration?.running ? (
                  <Loader2 className="h-3.5 w-3.5 text-emerald-400 animate-spin shrink-0" />
                ) : (
                  <Gauge className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
                )}
                <span>KALIBRASI</span>
              </button>
            </div>
          </section>
        </div>
      </div>

      {loadModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
          <div
            className={`w-full max-w-md rounded-2xl border p-5 shadow-2xl space-y-4 ${theme.cardBg} ${theme.cardBorder}`}
          >
            <div className="flex items-center justify-between">
              <h3 className="font-display text-sm font-bold uppercase tracking-wider">
                LOAD PRESET KICK
              </h3>
              <button
                type="button"
                onClick={() => setLoadModalOpen(false)}
                className={`rounded-lg p-1 ${
                  theme.isDark ? 'text-slate-400 hover:text-slate-200' : 'text-slate-500 hover:text-slate-800'
                }`}
                aria-label="Tutup"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="max-h-56 space-y-2 overflow-y-auto">
              {savedPresetNames.length === 0 ? (
                <p className={`rounded-xl border px-3 py-4 text-center text-xs ${theme.inputBg} ${theme.inputBorder} ${theme.textMuted}`}>
                  Belum ada preset kick tersimpan. Tekan SAVE SET dulu atau pilih dari file JSON.
                </p>
              ) : (
                savedPresetNames.map((name) => (
                  <div
                    key={name}
                    className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2 ${theme.inputBg} ${theme.inputBorder}`}
                  >
                    <span className="truncate font-mono text-xs font-semibold">{name}</span>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => handleLoadStoredSet(name)}
                        className={`rounded-lg px-3 py-1.5 text-[11px] font-bold uppercase ${theme.limeBtn}`}
                      >
                        MUAT
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDeleteStoredSet(name)}
                        aria-label={`Hapus preset ${name}`}
                        className={`rounded-lg border p-1.5 ${
                          theme.isDark
                            ? 'border-rose-500/40 bg-rose-950/40 text-rose-300 hover:bg-rose-900/50'
                            : 'border-rose-300 bg-rose-50 text-rose-700 hover:bg-rose-100'
                        }`}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>

            <div className="flex gap-2 pt-1">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className={`flex flex-1 items-center justify-center gap-2 rounded-xl py-2.5 text-xs font-bold uppercase tracking-wide ${theme.darkBtn}`}
              >
                <FolderOpen className="h-4 w-4" />
                PILIH FILE (.JSON)
              </button>
            </div>
          </div>
        </div>
      )}

      {analysOpen && (() => {
        const report = snapshot.lastDuelAnalysis;
        const formatExactMsTime = (ms: number | null | undefined) => {
          if (ms === null || ms === undefined || !Number.isFinite(ms)) return '-';
          const d = new Date(ms);
          const hh = String(d.getHours()).padStart(2, '0');
          const mm = String(d.getMinutes()).padStart(2, '0');
          const ss = String(d.getSeconds()).padStart(2, '0');
          const msPart = String(d.getMilliseconds()).padStart(3, '0');
          return `${hh}:${mm}:${ss}.${msPart}`;
        };
        const formatOffset = (delta: number | null | undefined) => {
          if (delta === null || delta === undefined || !Number.isFinite(delta)) return '-';
          const rounded = Math.round(delta * 10) / 10;
          return `${rounded >= 0 ? '+' : ''}${rounded} ms`;
        };
        const rec = report?.recommendation;
        const loopsUsedDisplay =
          report?.loopsExecuted ?? rec?.loopsExecuted ?? 0;
        const loopsTotalDisplay =
          rec?.totalLoopsConfigured ?? report?.usedConfig.loopCount ?? 50;
        const getZeroAnchoredDelta = (ev: {
          deltaFromDuelZeroMs?: number | null;
          deltaFromKickAllStartMs: number | null;
          deltaFromCountdownEndMs: number | null;
        }) =>
          ev.deltaFromDuelZeroMs !== undefined && ev.deltaFromDuelZeroMs !== null
            ? ev.deltaFromDuelZeroMs
            : ev.deltaFromKickAllStartMs ?? ev.deltaFromCountdownEndMs;
        const combinedTimeline = report
          ? [...report.squadKicked, ...report.enemyKicked].sort(
              (a, b) => a.kickedAtMs - b.kickedAtMs
            )
          : [];

        const applyRecommendedSettings = async () => {
          if (!rec) return;
          const now = Date.now();
          lastLocalEditAtRef.current.timerKickAllMs = now;
          lastLocalEditAtRef.current.delaySocketMs = now;
          lastLocalEditAtRef.current.delayTargetMs = now;
          setTimerKickAllMs(String(rec.timerKickAllMs));
          setDelaySocketMs(String(rec.delaySocketMs));
          setDelayTargetMs(String(rec.delayTargetMs));
          await patchConfig({
            timerKickAllMs: rec.timerKickAllMs,
            delaySocketMs: rec.delaySocketMs,
            delayTargetMs: rec.delayTargetMs,
          });
          setAnalysOpen(false);
        };

        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-3 sm:p-4 backdrop-blur-sm">
            <div
              className={`flex max-h-[90vh] w-full max-w-2xl flex-col rounded-2xl border shadow-2xl ${theme.cardBg} ${theme.cardBorder}`}
            >
              <div className={`flex items-center justify-between border-b px-4 py-3 ${theme.cardBorder}`}>
                <div className="flex items-center gap-2">
                  <BarChart3 className="h-4 w-4 text-sky-400" />
                  <h3 className="font-display text-sm font-bold uppercase tracking-wider">
                    ANALYS DUEL TERAKHIR
                  </h3>
                </div>
                <div className="flex items-center gap-1.5">
                  {readyBots.length > 0 && !duelRun.running && (
                    <button
                      type="button"
                      disabled={pingRefreshing}
                      onClick={() => {
                        setPingRefreshing(true);
                        void apiRequest('/api/bots/ping', 'POST', {})
                          .then(() => {
                            window.setTimeout(() => void refreshEngineSnapshot(), 320);
                            window.setTimeout(() => {
                              void refreshEngineSnapshot();
                              setPingRefreshing(false);
                            }, 850);
                          })
                          .catch(() => setPingRefreshing(false));
                      }}
                      className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[10px] font-bold uppercase tracking-wide ${theme.inputBg} ${theme.cardBorder} ${theme.textMuted} hover:text-emerald-400 disabled:opacity-60`}
                      title="Ukur ping realtime saat ini untuk kalibrasi TIMER KICKALL"
                    >
                      {pingRefreshing ? (
                        <Loader2 className="h-3 w-3 animate-spin text-sky-400" />
                      ) : (
                        <Wifi className="h-3 w-3 text-emerald-400" />
                      )}
                      <span>PING LIVE</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setAnalysOpen(false)}
                    className={`rounded-lg p-1 ${
                      theme.isDark ? 'text-slate-400 hover:text-slate-200' : 'text-slate-500 hover:text-slate-800'
                    }`}
                    aria-label="Tutup"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
              </div>

              <div className="flex-1 space-y-4 overflow-y-auto p-4">
                {!report ? (
                  <div className={`rounded-xl border px-4 py-8 text-center text-xs ${theme.inputBg} ${theme.inputBorder} ${theme.textMuted}`}>
                    Belum ada data duel terakhir. Jalankan minimal 1 duel atau countdown untuk melihat analisa lengkap.
                  </div>
                ) : (
                  <>
                    {/* Outcome + Meta */}
                    <div className={`rounded-xl border p-3.5 space-y-2.5 ${theme.inputBg} ${theme.inputBorder}`}>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span
                          className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 font-mono text-xs font-bold uppercase ${
                            rec?.outcome === 'win'
                              ? theme.isDark
                                ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                                : 'bg-emerald-100 text-emerald-800 border border-emerald-300'
                              : rec?.outcome === 'loss'
                                ? theme.isDark
                                  ? 'bg-rose-500/20 text-rose-300 border border-rose-500/40'
                                  : 'bg-rose-100 text-rose-800 border border-rose-300'
                                : theme.isDark
                                  ? 'bg-sky-500/20 text-sky-300 border border-sky-500/40'
                                  : 'bg-sky-100 text-sky-800 border border-sky-300'
                          }`}
                        >
                          {rec?.outcome === 'win' ? (
                            <CheckCircle2 className="h-3.5 w-3.5" />
                          ) : rec?.outcome === 'loss' ? (
                            <ShieldAlert className="h-3.5 w-3.5" />
                          ) : (
                            <Clock className="h-3.5 w-3.5" />
                          )}
                          {rec?.headline ?? 'RINGKASAN DUEL'}
                        </span>
                        <span className={`font-mono text-[11px] ${theme.textMuted}`}>
                          Room: <strong className={theme.textPrimary}>{report.room || '-'}</strong>
                        </span>
                      </div>

                      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 font-mono text-[11px] tabular-nums">
                        <div className={`rounded-lg border px-2.5 py-1.5 ${theme.cardBg} ${theme.cardBorder}`}>
                          <div className={`text-[9px] uppercase ${theme.textMuted}`}>VOTES / SUKSES / GAGAL</div>
                          <div className="font-bold">
                            {report.totalVotesSent} /{' '}
                            <span className={theme.isDark ? 'text-emerald-400' : 'text-emerald-700'}>
                              {report.jobsSucceeded}
                            </span>{' '}
                            /{' '}
                            <span className={theme.isDark ? 'text-amber-400' : 'text-amber-600'}>
                              {report.jobsFailed}
                            </span>
                          </div>
                        </div>
                        <div className={`rounded-lg border px-2.5 py-1.5 ${theme.cardBg} ${theme.cardBorder}`}>
                          <div className={`text-[9px] uppercase ${theme.textMuted}`}>PING (MIN / AVG / MAX)</div>
                          <div className="font-bold">
                            {rec?.minRttMs ?? '-'} / {rec?.avgRttMs ?? '-'} / {rec?.maxRttMs ?? '-'} ms
                          </div>
                        </div>
                        <div className={`rounded-lg border px-2.5 py-1.5 ${theme.cardBg} ${theme.cardBorder}`}>
                          <div className={`text-[9px] uppercase ${theme.textMuted}`}>DUEL MULAI (0MS)</div>
                          <div className="font-bold">
                            {formatExactMsTime(report.duelZeroAtMs ?? report.kickAllTriggeredAtMs ?? report.countdownEndsAtMs)}
                          </div>
                        </div>
                        <div className={`rounded-lg border px-2.5 py-1.5 ${theme.cardBg} ${theme.cardBorder}`}>
                          <div className={`text-[9px] uppercase ${theme.textMuted}`}>LOOP DIGUNAKAN</div>
                          <div className={`font-bold ${theme.isDark ? 'text-sky-400' : 'text-sky-700'}`}>
                            {loopsUsedDisplay} / {loopsTotalDisplay} loop
                          </div>
                        </div>
                      </div>

                      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 font-mono text-[11px] tabular-nums">
                        <div className={`rounded-lg border px-2.5 py-1.5 ${theme.cardBg} ${theme.cardBorder}`}>
                          <div className={`text-[9px] uppercase ${theme.textMuted}`}>LIMIT GUARD</div>
                          <div className={`font-bold ${theme.isDark ? 'text-sky-400' : 'text-sky-700'}`}>
                            {rec?.kickLimitUsed ?? report.usedConfig.kickLimit} / {rec?.effectiveWindowMs ?? 500}ms
                          </div>
                        </div>
                        <div className={`rounded-lg border px-2.5 py-1.5 ${theme.cardBg} ${theme.cardBorder}`}>
                          <div className={`text-[9px] uppercase ${theme.textMuted}`}>BURST AWAL</div>
                          <div className="font-bold">
                            {rec?.firstBurstVotes ?? '-'} vote ({rec?.firstBurstLoops ?? '-'} loop)
                          </div>
                        </div>
                        <div className={`rounded-lg border px-2.5 py-1.5 ${theme.cardBg} ${theme.cardBorder}`}>
                          <div className={`text-[9px] uppercase ${theme.textMuted}`}>JEDA NON-PAUSE</div>
                          <div className={`font-bold ${theme.isDark ? 'text-emerald-400' : 'text-emerald-700'}`}>
                            {rec?.sustainableDelaySocketMs ?? '-'} ms
                          </div>
                        </div>
                        <div className={`rounded-lg border px-2.5 py-1.5 ${theme.cardBg} ${theme.cardBorder}`}>
                          <div className={`text-[9px] uppercase ${theme.textMuted}`}>LIMIT PAUSE / JITTER</div>
                          <div className="font-bold">
                            <span
                              className={
                                (rec?.rateLimitWaitsCount ?? 0) > 0
                                  ? theme.isDark
                                    ? 'text-amber-400'
                                    : 'text-amber-600'
                                  : ''
                              }
                            >
                              {rec?.rateLimitWaitsCount ?? 0}x ({rec?.rateLimitTotalWaitMs ?? 0}ms)
                            </span>
                            {' · '}
                            {rec?.temporalOneWayJitterMs !== null && rec?.temporalOneWayJitterMs !== undefined
                              ? `±${rec.temporalOneWayJitterMs}ms (spread ${rec.rttJitterMs ?? '-'}ms)`
                              : `${rec?.rttJitterMs ?? '-'}ms`}
                          </div>
                        </div>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 font-mono text-[11px] tabular-nums">
                        <div className={`rounded-lg border px-2.5 py-1.5 ${theme.cardBg} ${theme.cardBorder}`}>
                          <div className={`text-[9px] uppercase ${theme.textMuted}`}>JEDA KICK #1</div>
                          <div className="font-bold">
                            {rec?.firstKickGapMs !== null && rec?.firstKickGapMs !== undefined
                              ? formatOffset(rec.firstKickGapMs)
                              : '-'}
                          </div>
                        </div>
                        <div className={`rounded-lg border px-2.5 py-1.5 ${theme.cardBg} ${theme.cardBorder}`}>
                          <div className={`text-[9px] uppercase ${theme.textMuted}`}>JEDA ANTAR MUSUH</div>
                          <div className={`font-bold ${theme.isDark ? 'text-emerald-400' : 'text-emerald-700'}`}>
                            {rec?.avgEnemyKickIntervalMs !== null && rec?.avgEnemyKickIntervalMs !== undefined
                              ? `${rec.avgEnemyKickIntervalMs} ms`
                              : '-'}
                          </div>
                        </div>
                        <div className={`rounded-lg border px-2.5 py-1.5 ${theme.cardBg} ${theme.cardBorder}`}>
                          <div className={`text-[9px] uppercase ${theme.textMuted}`}>JEDA ANTAR SQUAD</div>
                          <div className={`font-bold ${theme.isDark ? 'text-amber-400' : 'text-amber-600'}`}>
                            {rec?.avgSquadKickIntervalMs !== null && rec?.avgSquadKickIntervalMs !== undefined
                              ? `${rec.avgSquadKickIntervalMs} ms`
                              : '-'}
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* Recommendation Card */}
                    {rec && (
                      <div className={`rounded-xl border border-emerald-500/35 p-3.5 space-y-3 ${theme.inputBg}`}>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div>
                            <span
                              className={`text-xs font-bold tracking-wider uppercase ${
                                theme.isDark ? 'text-emerald-400' : 'text-emerald-700'
                              }`}
                            >
                              REKOMENDASI SETTING DUEL{' '}
                              <span className="font-mono text-[10px] opacity-85">
                                ({(rec.kickMethod ?? report.usedConfig.kickMethod ?? kickMethod) === 'rotary'
                                  ? `Rotary /${rec.socketDelayApply ?? report.usedConfig.socketDelayApply ?? socketDelayApply}S · /${rec.targetDelayApply ?? report.usedConfig.targetDelayApply ?? targetDelayApply}T`
                                  : 'Pararel'})
                              </span>
                            </span>
                            <div className={`font-mono text-[10px] ${theme.textMuted}`}>
                              Est. Loop 1:{' '}
                              <strong className={theme.isDark ? 'text-emerald-400' : 'text-emerald-700'}>
                                {rec.estimatedLoop1Ms ?? '-'} ms
                              </strong>{' '}
                              · Laju Aman:{' '}
                              <strong className={theme.textPrimary}>
                                ~{rec.estKicksPer500ms ?? '-'} / {rec.kickLimitUsed ?? report.usedConfig.kickLimit} per 500ms
                              </strong> · Drift:{' '}
                              <strong className={theme.textPrimary}>{rec.countdownDriftMs} ms</strong>
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => void applyRecommendedSettings()}
                            className={`rounded-lg px-3 py-1.5 text-[11px] font-bold uppercase tracking-wide ${theme.emeraldBtn}`}
                          >
                            TERAPKAN REKOMENDASI
                          </button>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 font-mono tabular-nums">
                          <div className={`rounded-lg border p-2.5 ${theme.cardBg} ${theme.cardBorder}`}>
                            <div className={`text-[9px] font-bold uppercase ${theme.textMuted}`}>
                              TIMER KICKALL
                            </div>
                            <div className="mt-1 flex items-baseline gap-1.5 text-xs">
                              <span className="opacity-60 line-through">
                                {report.usedConfig.timerKickAllMs}ms
                              </span>
                              <span className={`font-bold ${theme.isDark ? 'text-emerald-400' : 'text-emerald-700'}`}>
                                {rec.timerKickAllMs}ms
                              </span>
                            </div>
                            {(() => {
                              const expectedArrival =
                                rec.expectedPostZeroArrivalMs ??
                                (typeof rec.minRttMs === 'number' && rec.minRttMs > 0
                                  ? Math.round(Math.max(0.5, rec.minRttMs / 2 - rec.timerKickAllMs) * 10) / 10
                                  : null);
                              if (expectedArrival === null) return null;
                              return (
                                <div className={`mt-0.5 text-[9px] ${theme.textMuted}`}>
                                  Tiba ~+{expectedArrival}ms stlh 0ms
                                  {typeof rec.temporalOneWayJitterMs === 'number'
                                    ? ` · jitter ±${rec.temporalOneWayJitterMs}ms`
                                    : ''}
                                  {rec.serverClockSynced ? ' · synced' : ''}
                                </div>
                              );
                            })()}
                          </div>
                          <div className={`rounded-lg border p-2.5 ${theme.cardBg} ${theme.cardBorder}`}>
                            <div className={`text-[9px] font-bold uppercase ${theme.textMuted}`}>
                              DELAY SOCKET
                            </div>
                            <div className="mt-1 flex items-baseline gap-1.5 text-xs">
                              <span className="opacity-60 line-through">
                                {report.usedConfig.delaySocketMs}ms
                              </span>
                              <span className={`font-bold ${theme.isDark ? 'text-emerald-400' : 'text-emerald-700'}`}>
                                {rec.delaySocketMs}ms
                              </span>
                            </div>
                          </div>
                          <div className={`rounded-lg border p-2.5 ${theme.cardBg} ${theme.cardBorder}`}>
                            <div className={`text-[9px] font-bold uppercase ${theme.textMuted}`}>
                              DELAY TARGET
                            </div>
                            <div className="mt-1 flex items-baseline gap-1.5 text-xs">
                              <span className="opacity-60 line-through">
                                {report.usedConfig.delayTargetMs}ms
                              </span>
                              <span className={`font-bold ${theme.isDark ? 'text-emerald-400' : 'text-emerald-700'}`}>
                                {rec.delayTargetMs}ms
                              </span>
                            </div>
                          </div>
                        </div>

                        {rec.reasons.length > 0 && (
                          <ul className={`space-y-1 text-[11px] ${theme.textMuted}`}>
                            {rec.reasons.map((r, idx) => (
                              <li key={idx}>• {r}</li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )}

                    {/* Squad Kicked vs Enemy Kicked Side by Side */}
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      {/* Squad Kicked */}
                      <div className={`rounded-xl border border-amber-500/35 p-3 space-y-2 ${theme.inputBg}`}>
                        <div className="flex items-center justify-between text-xs font-bold uppercase">
                          <span className={theme.isDark ? 'text-amber-400' : 'text-amber-700'}>
                            SQUAD KITA KICKED
                          </span>
                          <span className={`font-mono tabular-nums ${theme.isDark ? 'text-amber-300' : 'text-amber-700'}`}>
                            {report.squadKicked.length}/{report.squadTotal}
                          </span>
                        </div>
                        <div className="max-h-44 space-y-1.5 overflow-y-auto pr-0.5 font-mono text-[11px]">
                          {report.squadKicked.length === 0 ? (
                            <p className={`py-4 text-center ${theme.textMuted}`}>
                              Tidak ada squad ter-kick
                            </p>
                          ) : (
                            report.squadKicked.map((ev) => (
                              <div
                                key={ev.id}
                                className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 ${theme.cardBg} ${theme.cardBorder}`}
                              >
                                <div className="min-w-0">
                                  <div className={`truncate font-bold ${theme.isDark ? 'text-amber-300' : 'text-amber-700'}`}>
                                    {ev.username}
                                  </div>
                                  <div className={`text-[10px] ${theme.textMuted}`}>
                                    {formatExactMsTime(ev.kickedAtMs)} · {ev.source}
                                  </div>
                                </div>
                                <div className="shrink-0 text-right tabular-nums">
                                  <div className={`text-[11px] font-bold ${theme.isDark ? 'text-amber-400' : 'text-amber-700'}`}>
                                    {formatOffset(getZeroAnchoredDelta(ev))}
                                  </div>
                                  <div className={`text-[9px] ${theme.textMuted}`}>
                                    vs 0ms
                                  </div>
                                </div>
                              </div>
                            ))
                          )}
                        </div>
                      </div>

                      {/* Enemy Kicked */}
                      <div className={`rounded-xl border border-emerald-500/35 p-3 space-y-2 ${theme.inputBg}`}>
                        <div className="flex items-center justify-between text-xs font-bold uppercase">
                          <span className={theme.isDark ? 'text-emerald-400' : 'text-emerald-700'}>
                            MUSUH KICKED
                          </span>
                          <span className={`font-mono tabular-nums ${theme.isDark ? 'text-emerald-300' : 'text-emerald-700'}`}>
                            {report.enemyKicked.length}/{report.enemyTotal}
                          </span>
                        </div>
                        <div className="max-h-44 space-y-1.5 overflow-y-auto pr-0.5 font-mono text-[11px]">
                          {report.enemyKicked.length === 0 ? (
                            <p className={`py-4 text-center ${theme.textMuted}`}>
                              Belum ada musuh ter-kick
                            </p>
                          ) : (
                            report.enemyKicked.map((ev) => (
                              <div
                                key={ev.id}
                                className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 ${theme.cardBg} ${theme.cardBorder}`}
                              >
                                <div className="min-w-0">
                                  <div className={`truncate font-bold ${theme.isDark ? 'text-emerald-300' : 'text-emerald-700'}`}>
                                    {ev.username}
                                  </div>
                                  <div className={`text-[10px] ${theme.textMuted}`}>
                                    {formatExactMsTime(ev.kickedAtMs)} · {ev.source}
                                  </div>
                                </div>
                                <div className="shrink-0 text-right tabular-nums">
                                  <div className={`text-[11px] font-bold ${theme.isDark ? 'text-emerald-400' : 'text-emerald-700'}`}>
                                    {formatOffset(getZeroAnchoredDelta(ev))}
                                  </div>
                                  <div className={`text-[9px] ${theme.textMuted}`}>
                                    vs 0ms
                                  </div>
                                </div>
                              </div>
                            ))
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Combined Chronological Timeline */}
                    <div className={`rounded-xl border p-3 space-y-2 ${theme.inputBg} ${theme.inputBorder}`}>
                      <div className="flex items-center justify-between text-xs font-bold uppercase">
                        <span>TIMELINE KICK (URUTAN WAKTU)</span>
                        <span className={`font-mono text-[11px] ${theme.textMuted}`}>
                          {combinedTimeline.length} kejadian
                        </span>
                      </div>
                      {combinedTimeline.length === 0 ? (
                        <p className={`py-3 text-center font-mono text-[11px] ${theme.textMuted}`}>
                          Belum ada kejadian kick tercatat pada sesi ini.
                        </p>
                      ) : (
                        <div className="max-h-44 space-y-1 overflow-y-auto pr-0.5 font-mono text-[11px]">
                          {combinedTimeline.map((ev, idx) => {
                            const prevEv = idx > 0 ? combinedTimeline[idx - 1] : null;
                            const stepGapMs =
                              prevEv !== null
                                ? Math.round(
                                    ((getZeroAnchoredDelta(ev) ?? ev.kickedAtMs) -
                                      (getZeroAnchoredDelta(prevEv) ?? prevEv.kickedAtMs)) *
                                      10
                                  ) / 10
                                : null;
                            return (
                              <div
                                key={ev.id}
                                className={`flex flex-wrap items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 ${theme.cardBg}`}
                              >
                                <div className="flex min-w-0 items-center gap-2">
                                  <span className={`w-5 shrink-0 text-[10px] ${theme.textMuted}`}>
                                    #{idx + 1}
                                  </span>
                                  <span
                                    className={`shrink-0 rounded px-1.5 py-0.5 text-[9px] font-bold uppercase ${
                                      ev.side === 'enemy'
                                        ? theme.isDark
                                          ? 'bg-emerald-500/20 text-emerald-300'
                                          : 'bg-emerald-100 text-emerald-800'
                                        : theme.isDark
                                          ? 'bg-amber-500/20 text-amber-300'
                                          : 'bg-amber-100 text-amber-800'
                                    }`}
                                  >
                                    {ev.side === 'enemy' ? 'MUSUH' : 'SQUAD'}
                                  </span>
                                  <span className="truncate font-bold">{ev.username}</span>
                                </div>
                                <div className="shrink-0 text-right tabular-nums">
                                  {stepGapMs !== null && (
                                    <span className={`mr-1.5 text-[10px] ${theme.textMuted}`}>
                                      +{stepGapMs}ms
                                    </span>
                                  )}
                                  <span className={theme.textMuted}>
                                    {formatExactMsTime(ev.kickedAtMs)}
                                  </span>{' '}
                                  <span
                                    className={`font-bold ${
                                      ev.side === 'enemy'
                                        ? theme.isDark
                                          ? 'text-emerald-400'
                                          : 'text-emerald-700'
                                        : theme.isDark
                                          ? 'text-amber-400'
                                          : 'text-amber-700'
                                    }`}
                                  >
                                    ({formatOffset(getZeroAnchoredDelta(ev))})
                                  </span>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  </>
                )}
              </div>
            </div>
          </div>
        );
      })()}

      {sandboxOpen && sandboxResult && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-3 sm:p-4 backdrop-blur-sm">
          <div
            className={`flex max-h-[90vh] w-full max-w-lg flex-col rounded-2xl border shadow-2xl ${theme.cardBg} ${theme.cardBorder}`}
          >
            <div className={`flex items-center justify-between border-b px-4 py-3 ${theme.cardBorder}`}>
              <div className="flex items-center gap-2">
                <FlaskConical className="h-4 w-4 text-amber-400" />
                <h3 className="font-display text-sm font-bold uppercase tracking-wider">
                  SANDBOX SIMULASI SENDKICK
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setSandboxOpen(false)}
                className={`rounded-lg p-1 ${
                  theme.isDark ? 'text-slate-400 hover:text-slate-200' : 'text-slate-500 hover:text-slate-800'
                }`}
                aria-label="Tutup Sandbox"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 space-y-4 overflow-y-auto p-4">
              {/* SAFE / DANGER Status Banner */}
              <div
                className={`rounded-xl border p-4 space-y-2.5 ${
                  sandboxResult.isDanger
                    ? theme.isDark
                      ? 'border-rose-500/45 bg-rose-950/35'
                      : 'border-rose-300 bg-rose-50'
                    : theme.isDark
                      ? 'border-emerald-500/45 bg-emerald-950/30'
                      : 'border-emerald-300 bg-emerald-50'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span
                    className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 font-mono text-xs font-extrabold uppercase tracking-wider ${
                      sandboxResult.isDanger
                        ? theme.isDark
                          ? 'border-rose-500/50 bg-rose-500/20 text-rose-300'
                          : 'border-rose-300 bg-rose-100 text-rose-800'
                        : theme.isDark
                          ? 'border-emerald-500/50 bg-emerald-500/20 text-emerald-300'
                          : 'border-emerald-300 bg-emerald-100 text-emerald-800'
                    }`}
                  >
                    {sandboxResult.isDanger ? (
                      <ShieldAlert className="h-4 w-4" />
                    ) : (
                      <ShieldCheck className="h-4 w-4" />
                    )}
                    {sandboxResult.isDanger ? 'DANGER (MELEBIHI LIMIT)' : 'SAFE (AMAN)'}
                  </span>
                  <span className={`font-mono text-xs font-bold tabular-nums ${theme.textMuted}`}>
                    Limit: {sandboxResult.kickLimit} / 500ms
                  </span>
                </div>

                <div className="flex items-baseline justify-between gap-3 pt-1">
                  <div>
                    <div className={`text-[10px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                      EST. TIBA DI SERVER / 500MS
                    </div>
                    <div
                      className={`font-mono text-2xl font-extrabold tabular-nums ${
                        sandboxResult.isDanger
                          ? theme.isDark
                            ? 'text-rose-400'
                            : 'text-rose-700'
                          : theme.isDark
                            ? 'text-emerald-400'
                            : 'text-emerald-700'
                      }`}
                    >
                      {sandboxResult.sendKickPer500ms}{' '}
                      <span className="text-sm font-bold">sendkick / 500ms</span>
                    </div>
                  </div>
                  <div className="text-right font-mono text-xs tabular-nums">
                    <div className={theme.textMuted}>Kirim Lokal / 500ms</div>
                    <div className="font-bold">
                      {sandboxResult.clientPeakIn500ms} / 500ms
                    </div>
                  </div>
                </div>

                <p
                  className={`text-xs leading-relaxed ${
                    sandboxResult.isDanger
                      ? theme.isDark
                        ? 'text-rose-200/90'
                        : 'text-rose-800'
                      : theme.isDark
                        ? 'text-emerald-200/90'
                        : 'text-emerald-800'
                  }`}
                >
                  {sandboxResult.isDanger
                    ? sandboxResult.dangerDueToNetworkOnly
                      ? `Kirim lokal (${sandboxResult.clientPeakIn500ms}/500ms) terlihat <= limit, TETAPI dengan jitter jaringan ${sandboxResult.networkJitterMs}ms (+${sandboxResult.networkCompressionMs}ms kompresi) paket dapat menumpuk di server menjadi ${sandboxResult.serverArrivalIn500ms}/500ms > limit ${sandboxResult.kickLimit}. Naikkan DELAY SOCKET & DELAY TARGET minimal ${sandboxResult.recommendedSafeDelayMs}ms.`
                      : `Pada simulasi ${sandboxResult.loopCount} loop × ${sandboxResult.targetCount} target + kondisi jaringan (jitter ${sandboxResult.networkJitterMs}ms), puncak mencapai ${sandboxResult.sendKickPer500ms}/500ms (melebihi limit +${Math.max(1, sandboxResult.diffFromLimit)}). Naikkan DELAY SOCKET & DELAY TARGET minimal ${sandboxResult.recommendedSafeDelayMs}ms.`
                    : sandboxResult.cappedByLoopTotal
                      ? `Total ${sandboxResult.totalKicksPerSocket} sendkick (${sandboxResult.loopCount} loop × ${sandboxResult.targetCount} target) masih di bawah limit ${sandboxResult.kickLimit}/500ms sehingga tetap aman meski jeda cepat.`
                      : `Aman dijalankan untuk ${sandboxResult.loopCount} loop × ${sandboxResult.targetCount} target termasuk margin jitter jaringan ${sandboxResult.networkJitterMs}ms (puncak tiba ~${sandboxResult.serverArrivalIn500ms}/${sandboxResult.kickLimit} per 500ms, margin aman ${Math.max(0, sandboxResult.kickLimit - sandboxResult.sendKickPer500ms)}).`}
                </p>

                {sandboxResult.serverRoundingNote && (
                  <p className={`font-mono text-[11px] ${theme.isDark ? 'text-amber-300' : 'text-amber-700'}`}>
                    Catatan: {sandboxResult.serverRoundingNote}
                  </p>
                )}
              </div>

              {/* Network Condition Estimate Card */}
              <div className={`rounded-xl border p-3 space-y-2 ${theme.inputBg} ${theme.cardBorder}`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider">
                    <Wifi
                      className={`h-3.5 w-3.5 ${
                        sandboxResult.networkCondition === 'high_jitter'
                          ? 'text-rose-400'
                          : sandboxResult.networkCondition === 'moderate'
                            ? 'text-amber-400'
                            : 'text-emerald-400'
                      }`}
                    />
                    <span>KONDISI JARINGAN ({sandboxResult.networkConditionLabel})</span>
                  </div>
                  <span className={`font-mono text-[10px] tabular-nums ${theme.textMuted}`}>
                    {sandboxResult.hasLivePing ? 'Ping Skuad Live' : 'Default (belum ada ping)'}
                  </span>
                </div>
                <div className="grid grid-cols-3 gap-2 font-mono text-[11px] tabular-nums">
                  <div className={`rounded-lg border px-2.5 py-1.5 ${theme.cardBg} ${theme.cardBorder}`}>
                    <div className={`text-[9px] uppercase ${theme.textMuted}`}>PING (MIN/AVG/MAX)</div>
                    <div className="font-bold">
                      {sandboxResult.minRttMs}/{sandboxResult.avgRttMs}/{sandboxResult.maxRttMs}ms
                    </div>
                  </div>
                  <div className={`rounded-lg border px-2.5 py-1.5 ${theme.cardBg} ${theme.cardBorder}`}>
                    <div className={`text-[9px] uppercase ${theme.textMuted}`}>JITTER / KOMPRESI</div>
                    <div className="font-bold">
                      {sandboxResult.networkJitterMs}ms (+{sandboxResult.networkCompressionMs}ms)
                    </div>
                  </div>
                  <div className={`rounded-lg border px-2.5 py-1.5 ${theme.cardBg} ${theme.cardBorder}`}>
                    <div className={`text-[9px] uppercase ${theme.textMuted}`}>ONE-WAY / SPREAD</div>
                    <div className="font-bold">
                      ~{sandboxResult.oneWayMs}ms / {sandboxResult.preFireSpreadMs}ms
                    </div>
                  </div>
                </div>
              </div>

              {/* Loop & Squad Detail Metrics */}
              <div className="grid grid-cols-2 gap-2 font-mono text-[11px] tabular-nums">
                <div className={`rounded-xl border px-3 py-2 ${theme.inputBg} ${theme.cardBorder}`}>
                  <div className={`text-[9px] uppercase ${theme.textMuted}`}>PENERAPAN LOOP</div>
                  <div className="font-bold">
                    {sandboxResult.loopCount}×{sandboxResult.targetCount} = {sandboxResult.totalKicksPerSocket} kick/sock
                  </div>
                </div>
                <div className={`rounded-xl border px-3 py-2 ${theme.inputBg} ${theme.cardBorder}`}>
                  <div className={`text-[9px] uppercase ${theme.textMuted}`}>DURASI LOOP 1 / TOTAL</div>
                  <div className="font-bold">
                    {sandboxResult.loop1DurationMs}ms /{' '}
                    {sandboxResult.totalLoopDurationMs >= 1000
                      ? `${Math.round((sandboxResult.totalLoopDurationMs / 1000) * 100) / 100}s`
                      : `${sandboxResult.totalLoopDurationMs}ms`}
                  </div>
                </div>
                <div className={`rounded-xl border px-3 py-2 ${theme.inputBg} ${theme.cardBorder}`}>
                  <div className={`text-[9px] uppercase ${theme.textMuted}`}>
                    SKUAD ({sandboxResult.readySockets} SOCKET READY)
                  </div>
                  <div className="font-bold">
                    {sandboxResult.readySockets > 0
                      ? `${sandboxResult.squadTotalPer500ms}/500ms · ${sandboxResult.totalSquadKicks} total`
                      : 'Belum ada socket ready'}
                  </div>
                </div>
                <div className={`rounded-xl border px-3 py-2 ${theme.inputBg} ${theme.cardBorder}`}>
                  <div className={`text-[9px] uppercase ${theme.textMuted}`}>
                    MIN / REKOMENDASI AMAN
                  </div>
                  <div className={`font-bold ${theme.isDark ? 'text-emerald-400' : 'text-emerald-700'}`}>
                    {sandboxResult.minSafeDelayMs}ms / {sandboxResult.recommendedSafeDelayMs}ms
                  </div>
                </div>
              </div>

              {/* Sandbox Input Controls */}
              <div className={`rounded-xl border p-3.5 space-y-3 ${theme.inputBg} ${theme.cardBorder}`}>
                <div className="flex items-center justify-between gap-2">
                  <div className={`text-[10px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                    UJI DELAY, LOOP &amp; KONDISI JARINGAN
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      const liveNet = computeLiveNetworkMetrics(snapshot);
                      setSandboxJitterInput(String(liveNet.jitterMs));
                      const sVal = parseDecimalOrDefault(sandboxSockInput, 10, 0);
                      const tVal = parseDecimalOrDefault(sandboxTargetInput, 10, 0);
                      const lVal = parseNumOrDefault(sandboxLimitInput, 200, 1, 200);
                      const loopVal = parseNumOrDefault(sandboxLoopInput, 50, 1, 1000);
                      const tgtVal = parseNumOrDefault(sandboxTargetCountInput, 10, 1, 50);
                      setSandboxResult(
                        computeSandboxKickRate({
                          delaySocketMs: sVal,
                          delayTargetMs: tVal,
                          kickLimit: lVal,
                          targetCount: tgtVal,
                          loopCount: loopVal,
                          networkJitterMs: liveNet.jitterMs,
                          networkInfo: liveNet,
                          readySockets: readyBots.length,
                          localApkMode: isApkLocalMode(),
                          kickMethod: sandboxKickMethod,
                          socketDelayApply: sandboxSocketApply,
                          targetDelayApply: sandboxTargetApply,
                        })
                      );
                    }}
                    className={`rounded-md border px-2 py-0.5 text-[9px] font-bold uppercase tracking-wider ${theme.cardBg} ${theme.cardBorder} ${theme.textMuted} hover:text-emerald-400`}
                  >
                    SYNC PING LIVE
                  </button>
                </div>

                <div className="grid grid-cols-3 gap-2">
                  <div>
                    <label className={`mb-1 block text-[9px] font-bold uppercase ${theme.textMuted}`}>
                      METODE KICK
                    </label>
                    <select
                      value={sandboxKickMethod}
                      onChange={(e) =>
                        setSandboxKickMethod(e.target.value === 'rotary' ? 'rotary' : 'parallel')
                      }
                      className={`w-full rounded-lg border px-2 py-2 text-xs font-mono font-semibold focus:outline-none ${theme.cardBg} ${theme.inputBorder}`}
                    >
                      <option value="parallel">Pararel</option>
                      <option value="rotary">Rotary</option>
                    </select>
                  </div>
                  {sandboxKickMethod === 'rotary' && (
                    <>
                      <div>
                        <label className={`mb-1 block text-[9px] font-bold uppercase ${theme.textMuted}`}>
                          SOCK APPLY
                        </label>
                        <select
                          value={sandboxSocketApply}
                          onChange={(e) =>
                            setSandboxSocketApply(
                              Math.max(1, Math.min(5, Number.parseInt(e.target.value, 10) || 1))
                            )
                          }
                          className={`w-full rounded-lg border px-2 py-2 text-xs font-mono font-semibold focus:outline-none ${theme.cardBg} ${theme.inputBorder}`}
                        >
                          <option value={1}>Tiap 1 Sock</option>
                          <option value={2}>Tiap 2 Sock</option>
                          <option value={3}>Tiap 3 Sock</option>
                          <option value={4}>Tiap 4 Sock</option>
                          <option value={5}>Tiap 5 Sock</option>
                        </select>
                      </div>
                      <div>
                        <label className={`mb-1 block text-[9px] font-bold uppercase ${theme.textMuted}`}>
                          TGT APPLY
                        </label>
                        <select
                          value={sandboxTargetApply}
                          onChange={(e) =>
                            setSandboxTargetApply(
                              Math.max(1, Math.min(5, Number.parseInt(e.target.value, 10) || 1))
                            )
                          }
                          className={`w-full rounded-lg border px-2 py-2 text-xs font-mono font-semibold focus:outline-none ${theme.cardBg} ${theme.inputBorder}`}
                        >
                          <option value={1}>Tiap 1 Tgt</option>
                          <option value={2}>Tiap 2 Tgt</option>
                          <option value={3}>Tiap 3 Tgt</option>
                          <option value={4}>Tiap 4 Tgt</option>
                          <option value={5}>Tiap 5 Tgt</option>
                        </select>
                      </div>
                    </>
                  )}
                </div>

                <div className="grid grid-cols-3 gap-2">
                  <div>
                    <label className={`mb-1 block text-[9px] font-bold uppercase ${theme.textMuted}`}>
                      DELAY SOCKET (MS)
                    </label>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={sandboxSockInput}
                      onChange={(e) => {
                        const raw = e.target.value.replace(',', '.').replace(/[^0-9.]/g, '');
                        const firstDot = raw.indexOf('.');
                        const cleaned =
                          firstDot >= 0
                            ? raw.slice(0, firstDot + 1) + raw.slice(firstDot + 1).replace(/\./g, '')
                            : raw;
                        setSandboxSockInput(cleaned);
                      }}
                      className={`w-full rounded-lg border px-2.5 py-2 text-xs font-mono tabular-nums focus:outline-none ${theme.cardBg} ${theme.inputBorder}`}
                    />
                  </div>
                  <div>
                    <label className={`mb-1 block text-[9px] font-bold uppercase ${theme.textMuted}`}>
                      DELAY TARGET (MS)
                    </label>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={sandboxTargetInput}
                      onChange={(e) => {
                        const raw = e.target.value.replace(',', '.').replace(/[^0-9.]/g, '');
                        const firstDot = raw.indexOf('.');
                        const cleaned =
                          firstDot >= 0
                            ? raw.slice(0, firstDot + 1) + raw.slice(firstDot + 1).replace(/\./g, '')
                            : raw;
                        setSandboxTargetInput(cleaned);
                      }}
                      className={`w-full rounded-lg border px-2.5 py-2 text-xs font-mono tabular-nums focus:outline-none ${theme.cardBg} ${theme.inputBorder}`}
                    />
                  </div>
                  <div>
                    <label className={`mb-1 block text-[9px] font-bold uppercase ${theme.textMuted}`}>
                      KICK LIMIT
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={200}
                      value={sandboxLimitInput}
                      onChange={(e) => setSandboxLimitInput(e.target.value)}
                      className={`w-full rounded-lg border px-2.5 py-2 text-xs font-mono tabular-nums focus:outline-none ${theme.cardBg} ${theme.inputBorder}`}
                    />
                  </div>
                  <div>
                    <label className={`mb-1 block text-[9px] font-bold uppercase ${theme.textMuted}`}>
                      LOOP
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={1000}
                      value={sandboxLoopInput}
                      onChange={(e) => setSandboxLoopInput(e.target.value)}
                      className={`w-full rounded-lg border px-2.5 py-2 text-xs font-mono tabular-nums focus:outline-none ${theme.cardBg} ${theme.inputBorder}`}
                    />
                  </div>
                  <div>
                    <label className={`mb-1 block text-[9px] font-bold uppercase ${theme.textMuted}`}>
                      JML TARGET
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={50}
                      value={sandboxTargetCountInput}
                      onChange={(e) => setSandboxTargetCountInput(e.target.value)}
                      className={`w-full rounded-lg border px-2.5 py-2 text-xs font-mono tabular-nums focus:outline-none ${theme.cardBg} ${theme.inputBorder}`}
                    />
                  </div>
                  <div>
                    <label className={`mb-1 block text-[9px] font-bold uppercase ${theme.textMuted}`}>
                      JITTER NET (MS)
                    </label>
                    <input
                      type="number"
                      min={0}
                      max={300}
                      value={sandboxJitterInput}
                      onChange={(e) => setSandboxJitterInput(e.target.value)}
                      className={`w-full rounded-lg border px-2.5 py-2 text-xs font-mono tabular-nums focus:outline-none ${theme.cardBg} ${theme.inputBorder}`}
                    />
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => {
                      const sVal = parseDecimalOrDefault(sandboxSockInput, 0, 0);
                      const tVal = parseDecimalOrDefault(sandboxTargetInput, 0, 0);
                      const lVal = parseNumOrDefault(sandboxLimitInput, 200, 1, 200);
                      const loopVal = parseNumOrDefault(sandboxLoopInput, 50, 1, 1000);
                      const tgtVal = parseNumOrDefault(sandboxTargetCountInput, 10, 1, 50);
                      const liveNet = computeLiveNetworkMetrics(snapshot);
                      const jitVal = parseNumOrDefault(sandboxJitterInput, liveNet.jitterMs, 0, 300);
                      setSandboxSockInput(String(sVal));
                      setSandboxTargetInput(String(tVal));
                      setSandboxLimitInput(String(lVal));
                      setSandboxLoopInput(String(loopVal));
                      setSandboxTargetCountInput(String(tgtVal));
                      setSandboxJitterInput(String(jitVal));
                      setSandboxResult(
                        computeSandboxKickRate({
                          delaySocketMs: sVal,
                          delayTargetMs: tVal,
                          kickLimit: lVal,
                          targetCount: tgtVal,
                          loopCount: loopVal,
                          networkJitterMs: jitVal,
                          networkInfo: liveNet,
                          readySockets: readyBots.length,
                          localApkMode: isApkLocalMode(),
                          kickMethod: sandboxKickMethod,
                          socketDelayApply: sandboxSocketApply,
                          targetDelayApply: sandboxTargetApply,
                        })
                      );
                    }}
                    className={`rounded-xl py-2.5 text-xs font-bold uppercase tracking-wide ${theme.limeBtn}`}
                  >
                    HITUNG SANDBOX
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      const sVal = parseDecimalOrDefault(sandboxSockInput, 10, 0);
                      const tVal = parseDecimalOrDefault(sandboxTargetInput, 10, 0);
                      const lVal = parseNumOrDefault(sandboxLimitInput, 200, 1, 200);
                      const loopVal = parseNumOrDefault(sandboxLoopInput, 50, 1, 1000);
                      const tgtVal = parseNumOrDefault(sandboxTargetCountInput, 10, 1, 50);
                      const liveNet = computeLiveNetworkMetrics(snapshot);
                      const jitVal = parseNumOrDefault(sandboxJitterInput, liveNet.jitterMs, 0, 300);
                      const now = Date.now();
                      lastLocalEditAtRef.current.delaySocketMs = now;
                      lastLocalEditAtRef.current.delayTargetMs = now;
                      lastLocalEditAtRef.current.kickLimit = now;
                      lastLocalEditAtRef.current.loopCount = now;
                      lastLocalEditAtRef.current.kickMethod = now;
                      lastLocalEditAtRef.current.socketDelayApply = now;
                      lastLocalEditAtRef.current.targetDelayApply = now;
                      setDelaySocketMs(String(sVal));
                      setDelayTargetMs(String(tVal));
                      setKickLimit(String(lVal));
                      setLoopCount(String(loopVal));
                      setKickMethod(sandboxKickMethod);
                      setSocketDelayApply(sandboxSocketApply);
                      setTargetDelayApply(sandboxTargetApply);
                      setSandboxResult(
                        computeSandboxKickRate({
                          delaySocketMs: sVal,
                          delayTargetMs: tVal,
                          kickLimit: lVal,
                          targetCount: tgtVal,
                          loopCount: loopVal,
                          networkJitterMs: jitVal,
                          networkInfo: liveNet,
                          readySockets: readyBots.length,
                          localApkMode: isApkLocalMode(),
                          kickMethod: sandboxKickMethod,
                          socketDelayApply: sandboxSocketApply,
                          targetDelayApply: sandboxTargetApply,
                        })
                      );
                      await patchConfig({
                        delaySocketMs: sVal,
                        delayTargetMs: tVal,
                        kickLimit: lVal,
                        loopCount: loopVal,
                        kickMethod: sandboxKickMethod,
                        socketDelayApply: sandboxSocketApply,
                        targetDelayApply: sandboxTargetApply,
                      });
                      setSandboxOpen(false);
                    }}
                    className={`rounded-xl py-2.5 text-xs font-bold uppercase tracking-wide ${theme.emeraldBtn}`}
                  >
                    TERAPKAN SETTING
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {kalibrasiOpen && (() => {
        const cal = snapshot.calibration;
        const phaseLabels: Record<string, string> = {
          idle: 'SIAP UJI',
          connecting: 'MEMBUKA WEBSOCKET',
          authenticating: 'AUTENTIKASI TERSEMBUNYI',
          joining_room: 'MASUK ROOM UJI',
          probing: 'PENGUJIAN LIMIT',
          completed: 'SELESAI & DITERAPKAN',
          cancelled: 'DIBATALKAN',
          error: 'GAGAL',
        };
        const phaseLabel = phaseLabels[cal.phase] || cal.phase.toUpperCase();

        const startCalibration = async () => {
          await runBusy('kalibrasi', async () => {
            await apiRequest('/api/duel/calibrate', 'POST', {
              preferredRoom: resolveLiveRoom(),
            });
            onNotify('success', 'Kalibrasi realtime dimulai pada 1 WebSocket terpisah.');
          });
        };

        const stopCalibration = async () => {
          await runBusy('kalibrasi-stop', async () => {
            await apiRequest('/api/duel/calibrate/stop', 'POST');
            onNotify('success', 'Kalibrasi dihentikan & WebSocket uji telah logout.');
          });
        };

        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-3 sm:p-4 backdrop-blur-sm">
            <div
              className={`flex max-h-[90vh] w-full max-w-lg flex-col rounded-2xl border shadow-2xl ${theme.cardBg} ${theme.cardBorder}`}
            >
              <div className={`flex items-center justify-between border-b px-4 py-3 ${theme.cardBorder}`}>
                <div className="flex items-center gap-2">
                  <Gauge className="h-4 w-4 text-emerald-400" />
                  <h3 className="font-display text-sm font-bold uppercase tracking-wider">
                    KALIBRASI LIMIT REALTIME
                  </h3>
                </div>
                <button
                  type="button"
                  onClick={() => setKalibrasiOpen(false)}
                  className={`rounded-lg p-1 ${
                    theme.isDark ? 'text-slate-400 hover:text-slate-200' : 'text-slate-500 hover:text-slate-800'
                  }`}
                  aria-label="Tutup Kalibrasi"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="flex-1 space-y-4 overflow-y-auto p-4">
                {/* Status Banner */}
                <div
                  className={`rounded-xl border p-4 space-y-2.5 ${
                    cal.phase === 'error'
                      ? theme.isDark
                        ? 'border-rose-500/45 bg-rose-950/35'
                        : 'border-rose-300 bg-rose-50'
                      : cal.phase === 'completed'
                        ? theme.isDark
                          ? 'border-emerald-500/45 bg-emerald-950/30'
                          : 'border-emerald-300 bg-emerald-50'
                        : theme.isDark
                          ? 'border-sky-500/35 bg-slate-900/60'
                          : 'border-sky-300 bg-sky-50/70'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span
                      className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 font-mono text-[11px] font-bold uppercase tracking-wider ${
                        cal.phase === 'error'
                          ? theme.isDark
                            ? 'border-rose-500/50 bg-rose-500/20 text-rose-300'
                            : 'border-rose-300 bg-rose-100 text-rose-800'
                          : cal.phase === 'completed'
                            ? theme.isDark
                              ? 'border-emerald-500/50 bg-emerald-500/20 text-emerald-300'
                              : 'border-emerald-300 bg-emerald-100 text-emerald-800'
                            : theme.isDark
                              ? 'border-sky-500/40 bg-sky-500/15 text-sky-300'
                              : 'border-sky-300 bg-sky-100 text-sky-800'
                      }`}
                    >
                      {cal.running ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : cal.phase === 'completed' ? (
                        <CheckCircle2 className="h-3.5 w-3.5" />
                      ) : cal.phase === 'error' ? (
                        <ShieldAlert className="h-3.5 w-3.5" />
                      ) : (
                        <Gauge className="h-3.5 w-3.5" />
                      )}
                      {phaseLabel}
                    </span>
                    <span className={`font-mono text-[11px] font-semibold ${theme.textMuted}`}>
                      WebSocket Uji: {cal.socketLoggedOut ? 'LOGOUT' : 'TERHUBUNG'}
                    </span>
                  </div>

                  <p className={`text-xs leading-relaxed ${theme.textPrimary}`}>
                    {cal.statusMessage ||
                      'Membuka 1 WebSocket terpisah dengan akun uji tersembunyi, mengirim sendkick/500ms bertahap sampai batas limit server terdeteksi, menerapkan hasil ke KICK LIMIT, lalu logout otomatis.'}
                  </p>

                  {cal.error && (
                    <p
                      className={`rounded-lg border px-2.5 py-2 font-mono text-[11px] ${
                        theme.isDark
                          ? 'border-rose-500/40 bg-rose-950/50 text-rose-300'
                          : 'border-rose-300 bg-rose-100 text-rose-800'
                      }`}
                    >
                      {cal.error}
                    </p>
                  )}
                </div>

                {/* Live Calibration Metrics */}
                <div className="grid grid-cols-2 gap-2 font-mono text-[11px] tabular-nums">
                  <div className={`rounded-xl border px-3 py-2 ${theme.inputBg} ${theme.cardBorder}`}>
                    <div className={`text-[9px] uppercase ${theme.textMuted}`}>LIMIT TERDETEKSI</div>
                    <div className={`text-sm font-extrabold ${theme.isDark ? 'text-emerald-400' : 'text-emerald-700'}`}>
                      {cal.detectedLimit !== null ? `${cal.detectedLimit} / 500ms` : '-'}
                    </div>
                  </div>
                  <div className={`rounded-xl border px-3 py-2 ${theme.inputBg} ${theme.cardBorder}`}>
                    <div className={`text-[9px] uppercase ${theme.textMuted}`}>TAHAP / MAX AMAN</div>
                    <div className="text-sm font-bold">
                      {cal.currentBatchSize || '-'} / {cal.maxCleanBatch || '-'}
                    </div>
                  </div>
                  <div className={`rounded-xl border px-3 py-2 ${theme.inputBg} ${theme.cardBorder}`}>
                    <div className={`text-[9px] uppercase ${theme.textMuted}`}>KIRIM / ANTRE / LIMIT</div>
                    <div className="font-bold">
                      {cal.totalSent} / {cal.totalQueued} /{' '}
                      <span className={cal.rateLimitHits > 0 ? 'text-amber-400' : ''}>
                        {cal.rateLimitHits}
                      </span>
                    </div>
                  </div>
                  <div className={`rounded-xl border px-3 py-2 ${theme.inputBg} ${theme.cardBorder}`}>
                    <div className={`text-[9px] uppercase ${theme.textMuted}`}>RTT &amp; KICK LIMIT</div>
                    <div className="font-bold">
                      {cal.rttMs !== null ? `${cal.rttMs} ms` : '-'} ·{' '}
                      <span className={theme.isDark ? 'text-sky-400' : 'text-sky-700'}>
                        {cal.appliedLimit ?? duelConfig.kickLimit}/500ms
                      </span>
                    </div>
                  </div>
                </div>

                {/* Step History */}
                <div className={`rounded-xl border p-3 space-y-2 ${theme.inputBg} ${theme.cardBorder}`}>
                  <div className="flex items-center justify-between text-[11px] font-bold uppercase tracking-wider">
                    <span>RIWAYAT UJI BERTAHAP (500MS)</span>
                    <span className={`font-mono ${theme.textMuted}`}>{cal.steps.length} tahap</span>
                  </div>
                  {cal.steps.length === 0 ? (
                    <p className={`py-4 text-center font-mono text-[11px] ${theme.textMuted}`}>
                      Tekan MULAI KALIBRASI untuk mengukur limit realtime dari server.
                    </p>
                  ) : (
                    <div className="max-h-48 space-y-1 overflow-y-auto pr-0.5 font-mono text-[11px] tabular-nums">
                      {cal.steps.map((st) => (
                        <div
                          key={st.step}
                          className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 ${theme.cardBg} ${theme.cardBorder}`}
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <span className={`text-[10px] ${theme.textMuted}`}>#{st.step}</span>
                            <span className="font-bold">{st.batchSize} kick/500ms</span>
                            <span className={`text-[10px] ${theme.textMuted}`}>
                              ({st.queued}/{st.sent} antre · {st.durationMs}ms)
                            </span>
                          </div>
                          <span
                            className={`shrink-0 rounded px-1.5 py-0.5 text-[9px] font-bold uppercase ${
                              st.status === 'passed'
                                ? theme.isDark
                                  ? 'bg-emerald-500/20 text-emerald-300'
                                  : 'bg-emerald-100 text-emerald-800'
                                : st.status === 'limit_hit'
                                  ? theme.isDark
                                    ? 'bg-amber-500/20 text-amber-300'
                                    : 'bg-amber-100 text-amber-800'
                                  : theme.isDark
                                    ? 'bg-rose-500/20 text-rose-300'
                                    : 'bg-rose-100 text-rose-800'
                            }`}
                          >
                            {st.status === 'passed'
                              ? 'LOLOS'
                              : st.status === 'limit_hit'
                                ? 'LIMIT HIT'
                                : 'STOP'}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Action Controls */}
                <div className="flex items-center gap-2">
                  {cal.running ? (
                    <button
                      type="button"
                      disabled={busyKey === 'kalibrasi-stop'}
                      onClick={() => void stopCalibration()}
                      className={`flex flex-1 items-center justify-center gap-2 rounded-xl py-3 text-xs font-bold uppercase tracking-wider disabled:opacity-50 ${theme.coralBtn}`}
                    >
                      <Square className="h-3.5 w-3.5 fill-current" />
                      HENTIKAN &amp; LOGOUT
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={busyKey === 'kalibrasi' || duelRun.running}
                      onClick={() => void startCalibration()}
                      className={`flex flex-1 items-center justify-center gap-2 rounded-xl py-3 text-xs font-bold uppercase tracking-wider disabled:opacity-50 ${theme.emeraldBtn}`}
                    >
                      <Gauge className="h-4 w-4" />
                      {cal.steps.length > 0 ? 'ULANGI KALIBRASI' : 'MULAI KALIBRASI'}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setKalibrasiOpen(false)}
                    className={`rounded-xl px-4 py-3 text-xs font-bold uppercase tracking-wider ${theme.darkBtn}`}
                  >
                    TUTUP
                  </button>
                </div>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}, (prev, next) => {
  if (prev.isActive === false && next.isActive === false) return true;
  return (
    prev.isActive === next.isActive &&
    prev.theme === next.theme &&
    prev.snapshot === next.snapshot &&
    prev.snapshotReceivedAtPerf === next.snapshotReceivedAtPerf &&
    prev.snapshotReceivedAtWall === next.snapshotReceivedAtWall &&
    prev.onNotify === next.onNotify
  );
});
