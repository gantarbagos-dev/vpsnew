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
  Loader2,
  Wifi,
  ChevronDown,
  ArrowUp01,
  ArrowDown10,
  Shuffle,
} from 'lucide-react';
import type { EngineSnapshot, KickMethod, LoopTailBurstPosition, TargetOrder } from '../types';
import type { UiThemeTokens } from '../lib/themes';
import { apiRequest, refreshEngineSnapshot } from '../lib/api';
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
  const [timerKickAllMs, setTimerKickAllMs] = useState(String(duelConfig.timerKickAllMs ?? 850));
  const [kickLimit, setKickLimit] = useState(
    String(Math.min(200, Math.max(1, duelConfig.kickLimit ?? 50)))
  );
  const [delaySocketMs, setDelaySocketMs] = useState(String(duelConfig.delaySocketMs ?? 10));
  const [delayTargetMs, setDelayTargetMs] = useState(String(duelConfig.delayTargetMs ?? 10));
  const [loopCount, setLoopCount] = useState(String(duelConfig.loopCount ?? 50));
  const [targetOrder, setTargetOrder] = useState<TargetOrder>(
    duelConfig.targetOrder || 'ascending'
  );
  const [kickMethod, setKickMethod] = useState<KickMethod>(
    duelConfig.kickMethod === 'rotary' ? 'rotary' : 'loop_tail'
  );
  const [loopTailBurstPosition, setLoopTailBurstPosition] = useState<LoopTailBurstPosition>(
    duelConfig.loopTailBurstPosition === 'end' ? 'end' : 'start'
  );
  const [loopTailBurstLoops, setLoopTailBurstLoops] = useState(
    String(Math.max(1, Math.min(500, Math.floor(duelConfig.loopTailBurstLoops || 10))))
  );
  const [loopTailDelayMs, setLoopTailDelayMs] = useState(
    String(Math.max(0, Math.min(3000, duelConfig.loopTailDelayMs ?? 200)))
  );
  const [socketDelayApply, setSocketDelayApply] = useState<number>(
    Math.max(1, Math.min(5, Math.floor(duelConfig.socketDelayApply || 1)))
  );
  const [targetDelayApply, setTargetDelayApply] = useState<number>(
    Math.max(1, Math.min(5, Math.floor(duelConfig.targetDelayApply || 1)))
  );
  const [rejectIsolationEnabled, setRejectIsolationEnabled] = useState<boolean>(
    duelConfig.rejectIsolationEnabled !== false
  );
  const [rejectCooldownMs, setRejectCooldownMs] = useState<string>(
    String(Math.max(200, Math.min(15000, Math.round(duelConfig.rejectCooldownMs ?? 1500))))
  );
  const [cooldownNowMs, setCooldownNowMs] = useState<number>(() => Date.now());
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
    loopTailBurstPosition: LoopTailBurstPosition;
    loopTailBurstLoops: number;
    loopTailDelayMs: number;
    socketDelayApply: number;
    targetDelayApply: number;
    rejectIsolationEnabled: boolean;
    rejectCooldownMs: number;
    targetsKey: string;
  }>({
    autoListMs: duelConfig.autoListMs || 60000,
    timerKickAllMs: duelConfig.timerKickAllMs ?? 850,
    kickLimit: Math.min(200, Math.max(1, duelConfig.kickLimit ?? 50)),
    delaySocketMs: duelConfig.delaySocketMs ?? 10,
    delayTargetMs: duelConfig.delayTargetMs ?? 10,
    loopCount: duelConfig.loopCount ?? 50,
    targetOrder: duelConfig.targetOrder || 'ascending',
    kickMethod: duelConfig.kickMethod === 'rotary' ? 'rotary' : 'loop_tail',
    loopTailBurstPosition: duelConfig.loopTailBurstPosition === 'end' ? 'end' : 'start',
    loopTailBurstLoops: Math.max(1, Math.min(500, Math.floor(duelConfig.loopTailBurstLoops || 10))),
    loopTailDelayMs: Math.max(0, Math.min(3000, duelConfig.loopTailDelayMs ?? 200)),
    socketDelayApply: Math.max(1, Math.min(5, Math.floor(duelConfig.socketDelayApply || 1))),
    targetDelayApply: Math.max(1, Math.min(5, Math.floor(duelConfig.targetDelayApply || 1))),
    rejectIsolationEnabled: duelConfig.rejectIsolationEnabled !== false,
    rejectCooldownMs: Math.max(200, Math.min(15000, Math.round(duelConfig.rejectCooldownMs ?? 1500))),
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
  const hasActiveBotCooldown = useMemo(
    () => bots.some((b) => typeof b.kickCooldownUntilMs === 'number' && b.kickCooldownUntilMs > Date.now()),
    [bots]
  );

  useEffect(() => {
    if (!isActive || !hasActiveBotCooldown) return;
    setCooldownNowMs(Date.now());
    const id = window.setInterval(() => {
      setCooldownNowMs(Date.now());
    }, 250);
    return () => window.clearInterval(id);
  }, [isActive, hasActiveBotCooldown]);

  const isolatedBots = useMemo(
    () =>
      readyBots
        .map((b) => ({
          bot: b,
          remMs:
            typeof b.kickCooldownUntilMs === 'number'
              ? Math.max(0, b.kickCooldownUntilMs - cooldownNowMs)
              : 0,
        }))
        .filter((x) => x.remMs > 0),
    [readyBots, cooldownNowMs]
  );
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

  const handleAddTargetRef = useRef<(username: string) => Promise<void>>(async () => {});
  const userListRows = useMemo(
    () =>
      participants.map((p) => {
        const lower = p.username.toLowerCase();
        const isSelf = botUserSet.has(lower);
        const alreadyTarget = targetSet.has(lower);
        const isKicked = kickedSet.has(lower);
        return (
          <button
            key={p.username}
            type="button"
            onClick={() => {
              if (!isSelf && (!alreadyTarget || isKicked)) {
                void handleAddTargetRef.current(p.username);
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
      }),
    [participants, botUserSet, targetSet, kickedSet, theme]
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
    loopTailBurstPosition,
    loopTailBurstLoops,
    loopTailDelayMs,
    socketDelayApply,
    targetDelayApply,
    rejectIsolationEnabled,
    rejectCooldownMs,
  });
  localFormRef.current = {
    timerKickAllMs,
    kickLimit,
    delaySocketMs,
    delayTargetMs,
    loopCount,
    targetOrder,
    kickMethod,
    loopTailBurstPosition,
    loopTailBurstLoops,
    loopTailDelayMs,
    socketDelayApply,
    targetDelayApply,
    rejectIsolationEnabled,
    rejectCooldownMs,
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

    const nextTimerKick = duelConfig.timerKickAllMs ?? 850;
    if (nextTimerKick !== prevSynced.timerKickAllMs) {
      if (canSyncFieldFromServer('timerKickAllMs')) {
        prevSynced.timerKickAllMs = nextTimerKick;
        const nextVal = String(nextTimerKick);
        setTimerKickAllMs((prev) => (prev === nextVal ? prev : nextVal));
      } else if (localForm.timerKickAllMs === String(nextTimerKick)) {
        prevSynced.timerKickAllMs = nextTimerKick;
      }
    }

    const nextKickLimit = Math.min(200, Math.max(1, duelConfig.kickLimit ?? 50));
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

    const nextMethod: KickMethod = duelConfig.kickMethod === 'rotary' ? 'rotary' : 'loop_tail';
    if (nextMethod !== prevSynced.kickMethod) {
      if (canSyncFieldFromServer('kickMethod')) {
        prevSynced.kickMethod = nextMethod;
        setKickMethod((prev) => (prev === nextMethod ? prev : nextMethod));
      } else if (localForm.kickMethod === nextMethod) {
        prevSynced.kickMethod = nextMethod;
      }
    }

    const nextLoopTailBurstPos: LoopTailBurstPosition =
      duelConfig.loopTailBurstPosition === 'end' ? 'end' : 'start';
    if (nextLoopTailBurstPos !== prevSynced.loopTailBurstPosition) {
      if (canSyncFieldFromServer('loopTailBurstPosition')) {
        prevSynced.loopTailBurstPosition = nextLoopTailBurstPos;
        setLoopTailBurstPosition((prev) =>
          prev === nextLoopTailBurstPos ? prev : nextLoopTailBurstPos
        );
      } else if (localForm.loopTailBurstPosition === nextLoopTailBurstPos) {
        prevSynced.loopTailBurstPosition = nextLoopTailBurstPos;
      }
    }

    const nextLoopTailBurst = Math.max(
      1,
      Math.min(500, Math.floor(duelConfig.loopTailBurstLoops || 10))
    );
    if (nextLoopTailBurst !== prevSynced.loopTailBurstLoops) {
      if (canSyncFieldFromServer('loopTailBurstLoops')) {
        prevSynced.loopTailBurstLoops = nextLoopTailBurst;
        const nextVal = String(nextLoopTailBurst);
        setLoopTailBurstLoops((prev) => (prev === nextVal ? prev : nextVal));
      } else if (localForm.loopTailBurstLoops === String(nextLoopTailBurst)) {
        prevSynced.loopTailBurstLoops = nextLoopTailBurst;
      }
    }

    const nextLoopTailDelay = Math.max(0, Math.min(3000, duelConfig.loopTailDelayMs ?? 200));
    if (nextLoopTailDelay !== prevSynced.loopTailDelayMs) {
      if (canSyncFieldFromServer('loopTailDelayMs')) {
        prevSynced.loopTailDelayMs = nextLoopTailDelay;
        const nextVal = String(nextLoopTailDelay);
        setLoopTailDelayMs((prev) => (prev === nextVal ? prev : nextVal));
      } else if (localForm.loopTailDelayMs === String(nextLoopTailDelay)) {
        prevSynced.loopTailDelayMs = nextLoopTailDelay;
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

    const nextRejectIsolation = duelConfig.rejectIsolationEnabled !== false;
    if (nextRejectIsolation !== prevSynced.rejectIsolationEnabled) {
      if (canSyncFieldFromServer('rejectIsolationEnabled')) {
        prevSynced.rejectIsolationEnabled = nextRejectIsolation;
        setRejectIsolationEnabled((prev) =>
          prev === nextRejectIsolation ? prev : nextRejectIsolation
        );
      } else if (localForm.rejectIsolationEnabled === nextRejectIsolation) {
        prevSynced.rejectIsolationEnabled = nextRejectIsolation;
      }
    }

    const nextRejectCooldown = Math.max(
      200,
      Math.min(15000, Math.round(duelConfig.rejectCooldownMs ?? 1500))
    );
    if (nextRejectCooldown !== prevSynced.rejectCooldownMs) {
      if (canSyncFieldFromServer('rejectCooldownMs')) {
        prevSynced.rejectCooldownMs = nextRejectCooldown;
        const nextVal = String(nextRejectCooldown);
        setRejectCooldownMs((prev) => (prev === nextVal ? prev : nextVal));
      } else if (localForm.rejectCooldownMs === String(nextRejectCooldown)) {
        prevSynced.rejectCooldownMs = nextRejectCooldown;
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
    duelConfig.loopTailBurstPosition,
    duelConfig.loopTailBurstLoops,
    duelConfig.loopTailDelayMs,
    duelConfig.socketDelayApply,
    duelConfig.targetDelayApply,
    duelConfig.rejectIsolationEnabled,
    duelConfig.rejectCooldownMs,
    duelConfig.targets,
  ]);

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
      if (!cancelled) {
        void refreshEngineSnapshot().finally(() => {
          if (!cancelled) setPingRefreshing(false);
        });
      }
    }, 650);
    void apiRequest('/api/bots/ping', 'POST', {}).catch(() => {
      if (!cancelled) setPingRefreshing(false);
    });
    return () => {
      cancelled = true;
      clearTimeout(t1);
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
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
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
    const intervalId = setInterval(tick, 90);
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
  handleAddTargetRef.current = handleAddTarget;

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
      timerKickAllMs: parseNumOrDefault(timerKickAllMs, 850, 0),
      kickLimit: parseNumOrDefault(kickLimit, 50, 1, 200),
      delaySocketMs: parseDecimalOrDefault(delaySocketMs, 10, 0),
      delayTargetMs: parseDecimalOrDefault(delayTargetMs, 10, 0),
      loopCount: parseNumOrDefault(loopCount, 50, 1),
      targetOrder,
      kickMethod,
      loopTailBurstPosition,
      loopTailBurstLoops: parseNumOrDefault(loopTailBurstLoops, 10, 1, 500),
      loopTailDelayMs: Math.min(3000, parseDecimalOrDefault(loopTailDelayMs, 200, 0)),
      socketDelayApply,
      targetDelayApply,
      rejectIsolationEnabled,
      rejectCooldownMs: parseNumOrDefault(rejectCooldownMs, 1500, 200, 15000),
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
        `KICK ALL dimulai [${kickMethod === 'rotary' ? 'Rotary' : 'Loop-Tail · Rotary'}] (${localTargetsRef.current.length} target · ${readyBots.length} socket).`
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
    if (data.kickMethod === 'loop_tail' || data.kickMethod === 'parallel' || data.kickMethod === 'rotary') {
      const normalizedMethod: KickMethod = data.kickMethod === 'rotary' ? 'rotary' : 'loop_tail';
      lastLocalEditAtRef.current.kickMethod = now;
      setKickMethod(normalizedMethod);
      payload.kickMethod = normalizedMethod;
    }
    if (data.loopTailBurstPosition === 'start' || data.loopTailBurstPosition === 'end') {
      lastLocalEditAtRef.current.loopTailBurstPosition = now;
      setLoopTailBurstPosition(data.loopTailBurstPosition);
      payload.loopTailBurstPosition = data.loopTailBurstPosition;
    }
    if (typeof data.loopTailBurstLoops === 'number' && Number.isFinite(data.loopTailBurstLoops)) {
      const clampedBurst = Math.max(1, Math.min(500, Math.floor(data.loopTailBurstLoops)));
      lastLocalEditAtRef.current.loopTailBurstLoops = now;
      setLoopTailBurstLoops(String(clampedBurst));
      payload.loopTailBurstLoops = clampedBurst;
    }
    if (typeof data.loopTailDelayMs === 'number' && Number.isFinite(data.loopTailDelayMs)) {
      const clampedTail = Math.max(0, Math.min(3000, Math.round(data.loopTailDelayMs * 10) / 10));
      lastLocalEditAtRef.current.loopTailDelayMs = now;
      setLoopTailDelayMs(String(clampedTail));
      payload.loopTailDelayMs = clampedTail;
    }
    if (typeof data.socketDelayApply === 'number' && Number.isFinite(data.socketDelayApply)) {
      lastLocalEditAtRef.current.socketDelayApply = now;
      setSocketDelayApply(Math.max(1, Math.min(5, Math.floor(data.socketDelayApply))));
    }
    if (typeof data.targetDelayApply === 'number' && Number.isFinite(data.targetDelayApply)) {
      lastLocalEditAtRef.current.targetDelayApply = now;
      setTargetDelayApply(Math.max(1, Math.min(5, Math.floor(data.targetDelayApply))));
    }
    if (typeof data.rejectIsolationEnabled === 'boolean') {
      lastLocalEditAtRef.current.rejectIsolationEnabled = now;
      setRejectIsolationEnabled(data.rejectIsolationEnabled);
      payload.rejectIsolationEnabled = data.rejectIsolationEnabled;
    }
    if (typeof data.rejectCooldownMs === 'number' && Number.isFinite(data.rejectCooldownMs)) {
      const clampedCd = Math.max(200, Math.min(15000, Math.round(data.rejectCooldownMs)));
      lastLocalEditAtRef.current.rejectCooldownMs = now;
      setRejectCooldownMs(String(clampedCd));
      payload.rejectCooldownMs = clampedCd;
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

                <div className="h-52 space-y-1 overflow-y-auto pr-0.5 migsock-list-opt">
                  {participants.length === 0 ? (
                    <p className={`pt-16 text-center text-[11px] ${theme.textMuted}`}>
                      Klik LIST USER
                    </p>
                  ) : (
                    userListRows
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
                  <Timer className="h-4 w-4" />
                </div>
                <input
                  ref={autoListInputRef}
                  type={kickCountdown.active ? 'text' : 'number'}
                  inputMode="numeric"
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
            {isolatedBots.length > 0 && (
              <div
                className={`mt-2 flex flex-wrap items-center gap-1.5 rounded-lg border px-2.5 py-1.5 font-mono text-[10px] ${
                  theme.isDark
                    ? 'border-amber-500/35 bg-amber-950/30 text-amber-300'
                    : 'border-amber-300 bg-amber-50 text-amber-800'
                }`}
              >
                <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                <span className="font-bold uppercase">
                  Isolasi ({isolatedBots.length}):
                </span>
                <span className="truncate">
                  {isolatedBots
                    .map(
                      ({ bot, remMs }) =>
                        `${bot.username} (${(remMs / 1000).toFixed(1)}s)`
                    )
                    .join(', ')}
                </span>
              </div>
            )}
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
                    const val = parseNumOrDefault(timerKickAllMs, 850, 0);
                    setTimerKickAllMs(String(val));
                    if (
                      val !== (duelConfig.timerKickAllMs ?? 850) ||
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
                  KICK LIMIT (/S)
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
                    const val = parseNumOrDefault(kickLimit, 50, 1, 200);
                    setKickLimit(String(val));
                    if (
                      val !== Math.min(200, Math.max(1, duelConfig.kickLimit ?? 50)) ||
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
                    className={`flex min-w-0 items-center justify-center gap-1 sm:gap-1.5 rounded-lg border px-1.5 sm:px-2.5 py-2.5 text-[11px] sm:text-xs font-bold tracking-wide transition-colors ${
                      targetOrder === 'ascending'
                        ? theme.isDark
                          ? 'border-emerald-500/45 bg-emerald-500/15 text-emerald-300'
                          : 'border-emerald-300 bg-emerald-50 text-emerald-800'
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
                    className={`flex min-w-0 items-center justify-center gap-1 sm:gap-1.5 rounded-lg border px-1.5 sm:px-2.5 py-2.5 text-[11px] sm:text-xs font-bold tracking-wide transition-colors ${
                      targetOrder === 'descending'
                        ? theme.isDark
                          ? 'border-amber-500/45 bg-amber-500/15 text-amber-300'
                          : 'border-amber-300 bg-amber-50 text-amber-800'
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
                    className={`flex min-w-0 items-center justify-center gap-1 sm:gap-1.5 rounded-lg border px-1.5 sm:px-2.5 py-2.5 text-[11px] sm:text-xs font-bold tracking-wide transition-colors ${
                      targetOrder === 'random'
                        ? theme.isDark
                          ? 'border-violet-500/45 bg-violet-500/15 text-violet-300'
                          : 'border-violet-300 bg-violet-50 text-violet-800'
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
                        : `Loop-Tail Rotary · Burst ${loopTailBurstPosition === 'end' ? 'Akhir' : 'Awal'} ${parseNumOrDefault(loopTailBurstLoops, 10, 1, 500)}L · +${Math.min(3000, parseDecimalOrDefault(loopTailDelayMs, 200, 0))}ms · /${socketDelayApply}S · /${targetDelayApply}T`}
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
                      aria-checked={kickMethod === 'loop_tail'}
                      onClick={() => {
                        if (kickMethod === 'loop_tail') return;
                        lastLocalEditAtRef.current.kickMethod = Date.now();
                        setKickMethod('loop_tail');
                        void patchConfig({ kickMethod: 'loop_tail' });
                      }}
                      className={`flex items-center justify-center gap-2 rounded-lg border px-3 py-2.5 text-xs font-bold tracking-wide transition-colors ${
                        kickMethod === 'loop_tail'
                          ? theme.isDark
                            ? 'border-emerald-500/45 bg-emerald-500/15 text-emerald-300'
                            : 'border-emerald-300 bg-emerald-50 text-emerald-800'
                          : `border-transparent ${theme.textMuted} hover:opacity-90`
                      }`}
                    >
                      <Zap className="h-3.5 w-3.5 shrink-0" />
                      <span>Loop-Tail</span>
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
                      className={`flex items-center justify-center gap-2 rounded-lg border px-3 py-2.5 text-xs font-bold tracking-wide transition-colors ${
                        kickMethod === 'rotary'
                          ? theme.isDark
                            ? 'border-sky-500/45 bg-sky-500/15 text-sky-300'
                            : 'border-sky-300 bg-sky-50 text-sky-800'
                          : `border-transparent ${theme.textMuted} hover:opacity-90`
                      }`}
                    >
                      <RotateCcw className="h-3.5 w-3.5 shrink-0" />
                      <span>Rotary</span>
                    </button>
                  </div>
                </div>

                <div
                  className={`grid grid-cols-1 gap-2.5 rounded-xl border p-2.5 sm:grid-cols-2 sm:p-3 ${
                    kickMethod === 'loop_tail'
                      ? theme.isDark
                        ? 'border-emerald-500/30 bg-[#080E1A]/80'
                        : 'border-emerald-200 bg-emerald-50/50'
                      : theme.isDark
                        ? 'border-sky-500/30 bg-[#080E1A]/80'
                        : 'border-sky-200 bg-sky-50/50'
                  }`}
                >
                  {kickMethod === 'loop_tail' && (() => {
                    const totalLoopsVal = parseNumOrDefault(loopCount, 50, 1);
                    const burstLoopsVal = parseNumOrDefault(loopTailBurstLoops, 10, 1, 500);
                    const isBurstEnd = loopTailBurstPosition === 'end';
                    const burstStartLoop = isBurstEnd
                      ? Math.max(1, totalLoopsVal - burstLoopsVal + 1)
                      : 1;
                    const burstEndLoop = isBurstEnd
                      ? totalLoopsVal
                      : Math.min(totalLoopsVal, burstLoopsVal);
                    const tailStartLoop = isBurstEnd ? 1 : burstLoopsVal + 1;
                    const tailEndLoop = isBurstEnd ? totalLoopsVal - burstLoopsVal : totalLoopsVal;
                    const hasTailLoops = tailEndLoop >= tailStartLoop;
                    return (
                      <>
                        <div className={`rounded-lg border p-2.5 ${theme.cardBg} ${theme.cardBorder}`}>
                          <div className="mb-1.5 flex flex-wrap items-center justify-between gap-1.5">
                            <label
                              className={`inline-flex items-center gap-1.5 text-[10px] font-bold tracking-wider uppercase ${theme.textMuted}`}
                            >
                              <Zap className="h-3 w-3 text-emerald-400" />
                              <span>{isBurstEnd ? 'BURST LOOP AKHIR' : 'BURST LOOP AWAL'}</span>
                            </label>
                            <span
                              className={`font-mono text-[10px] font-semibold ${
                                theme.isDark ? 'text-emerald-300' : 'text-emerald-700'
                              }`}
                            >
                              Loop {burstStartLoop}–{burstEndLoop}
                            </span>
                          </div>
                          <div
                            role="radiogroup"
                            aria-label="POSISI BURST LOOP"
                            className={`mb-2 grid grid-cols-2 gap-1 rounded-lg border p-0.5 ${theme.inputBg} ${theme.inputBorder}`}
                          >
                            <button
                              type="button"
                              role="radio"
                              aria-checked={loopTailBurstPosition === 'start'}
                              onClick={() => {
                                if (loopTailBurstPosition === 'start') return;
                                lastLocalEditAtRef.current.loopTailBurstPosition = Date.now();
                                setLoopTailBurstPosition('start');
                                void patchConfig({ loopTailBurstPosition: 'start' });
                              }}
                              className={`rounded-md border px-2 py-1 text-[10px] font-bold tracking-wide uppercase transition-colors ${
                                loopTailBurstPosition === 'start'
                                  ? theme.isDark
                                    ? 'border-emerald-500/45 bg-emerald-500/15 text-emerald-300'
                                    : 'border-emerald-300 bg-emerald-50 text-emerald-800'
                                  : `border-transparent ${theme.textMuted} hover:opacity-90`
                              }`}
                            >
                              Burst Awal
                            </button>
                            <button
                              type="button"
                              role="radio"
                              aria-checked={loopTailBurstPosition === 'end'}
                              onClick={() => {
                                if (loopTailBurstPosition === 'end') return;
                                lastLocalEditAtRef.current.loopTailBurstPosition = Date.now();
                                setLoopTailBurstPosition('end');
                                void patchConfig({ loopTailBurstPosition: 'end' });
                              }}
                              className={`rounded-md border px-2 py-1 text-[10px] font-bold tracking-wide uppercase transition-colors ${
                                loopTailBurstPosition === 'end'
                                  ? theme.isDark
                                    ? 'border-emerald-500/45 bg-emerald-500/15 text-emerald-300'
                                    : 'border-emerald-300 bg-emerald-50 text-emerald-800'
                                  : `border-transparent ${theme.textMuted} hover:opacity-90`
                              }`}
                            >
                              Burst Akhir
                            </button>
                          </div>
                          <input
                            type="number"
                            min={1}
                            max={500}
                            value={loopTailBurstLoops}
                            placeholder="10"
                            onFocus={() => {
                              focusedFieldRef.current = 'loopTailBurstLoops';
                            }}
                            onChange={(e) => {
                              lastLocalEditAtRef.current.loopTailBurstLoops = Date.now();
                              setLoopTailBurstLoops(e.target.value);
                              const parsed = Number.parseInt(e.target.value, 10);
                              if (Number.isFinite(parsed) && parsed >= 1) {
                                schedulePatch({ loopTailBurstLoops: Math.min(500, parsed) });
                              }
                            }}
                            onBlur={() => {
                              if (focusedFieldRef.current === 'loopTailBurstLoops') {
                                focusedFieldRef.current = null;
                              }
                              const val = parseNumOrDefault(loopTailBurstLoops, 10, 1, 500);
                              setLoopTailBurstLoops(String(val));
                              if (
                                val !== Math.max(1, Math.min(500, Math.floor(duelConfig.loopTailBurstLoops || 10))) ||
                                'loopTailBurstLoops' in debouncedPatchRef.current ||
                                'loopTailBurstLoops' in queuedPatchRef.current
                              ) {
                                lastLocalEditAtRef.current.loopTailBurstLoops = Date.now();
                                void patchConfig({ loopTailBurstLoops: val });
                              }
                            }}
                            className={`w-full rounded-lg border px-3 py-2 text-xs font-mono font-semibold tabular-nums focus:outline-none ${theme.inputBg} ${theme.inputBorder} ${theme.textPrimary}`}
                          />
                        </div>

                        <div className={`rounded-lg border p-2.5 flex flex-col justify-between ${theme.cardBg} ${theme.cardBorder}`}>
                          <div>
                            <div className="mb-1.5 flex flex-wrap items-center justify-between gap-1.5">
                              <label
                                className={`inline-flex items-center gap-1.5 text-[10px] font-bold tracking-wider uppercase ${theme.textMuted}`}
                              >
                                <Timer className="h-3 w-3 text-amber-400" />
                                <span>JEDA EKOR LOOP (MS)</span>
                              </label>
                              <span
                                className={`font-mono text-[10px] font-semibold ${
                                  theme.isDark ? 'text-amber-300' : 'text-amber-700'
                                }`}
                              >
                                +{Math.min(3000, parseDecimalOrDefault(loopTailDelayMs, 200, 0))}ms
                              </span>
                            </div>
                            <input
                              type="text"
                              inputMode="decimal"
                              value={loopTailDelayMs}
                              placeholder="200"
                              onFocus={() => {
                                focusedFieldRef.current = 'loopTailDelayMs';
                              }}
                              onChange={(e) => {
                                lastLocalEditAtRef.current.loopTailDelayMs = Date.now();
                                const raw = e.target.value.replace(',', '.').replace(/[^0-9.]/g, '');
                                const firstDot = raw.indexOf('.');
                                const cleaned =
                                  firstDot >= 0
                                    ? raw.slice(0, firstDot + 1) + raw.slice(firstDot + 1).replace(/\./g, '')
                                    : raw;
                                setLoopTailDelayMs(cleaned);
                                if (cleaned !== '' && !cleaned.endsWith('.')) {
                                  const parsed = Number.parseFloat(cleaned);
                                  if (Number.isFinite(parsed) && parsed >= 0) {
                                    schedulePatch({
                                      loopTailDelayMs: Math.min(3000, Math.round(parsed * 10) / 10),
                                    });
                                  }
                                }
                              }}
                              onBlur={() => {
                                if (focusedFieldRef.current === 'loopTailDelayMs') {
                                  focusedFieldRef.current = null;
                                }
                                const val = Math.min(3000, parseDecimalOrDefault(loopTailDelayMs, 200, 0));
                                setLoopTailDelayMs(String(val));
                                if (
                                  val !== Math.max(0, Math.min(3000, duelConfig.loopTailDelayMs ?? 200)) ||
                                  'loopTailDelayMs' in debouncedPatchRef.current ||
                                  'loopTailDelayMs' in queuedPatchRef.current
                                ) {
                                  lastLocalEditAtRef.current.loopTailDelayMs = Date.now();
                                  void patchConfig({ loopTailDelayMs: val });
                                }
                              }}
                              className={`w-full rounded-lg border px-3 py-2 text-xs font-mono font-semibold tabular-nums focus:outline-none ${theme.inputBg} ${theme.inputBorder} ${theme.textPrimary}`}
                            />
                          </div>
                          <div className={`mt-1.5 font-mono text-[10px] ${theme.textMuted}`}>
                            {hasTailLoops
                              ? isBurstEnd
                                ? `Ekor Loop ${tailStartLoop}–${tailEndLoop} · Burst Loop ${burstStartLoop}–${burstEndLoop}`
                                : `Burst Loop ${burstStartLoop}–${burstEndLoop} · Ekor Loop ${tailStartLoop}–${tailEndLoop}`
                              : `Semua Loop 1–${totalLoopsVal} masuk fase Burst`}
                          </div>
                        </div>
                      </>
                    );
                  })()}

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

                {/* Per-Socket Reject Isolation Card */}
                <div
                  className={`rounded-xl border p-2.5 sm:p-3 ${
                    rejectIsolationEnabled
                      ? theme.isDark
                        ? 'border-amber-500/30 bg-[#080E1A]/80'
                        : 'border-amber-200 bg-amber-50/50'
                      : `${theme.inputBg} ${theme.inputBorder}`
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 text-[10px] font-bold tracking-wider uppercase">
                        <ShieldAlert
                          className={`h-3.5 w-3.5 shrink-0 ${
                            rejectIsolationEnabled ? 'text-amber-400' : theme.textMuted
                          }`}
                        />
                        <span>ISOLASI SOCKET REJECT</span>
                      </div>
                      <p className={`mt-0.5 font-mono text-[10px] ${theme.textMuted}`}>
                        {rejectIsolationEnabled
                          ? 'Istirahatkan socket yg kena limit/reject; socket sehat tetap menembak.'
                          : 'Nonaktif: semua socket tetap ikut loop meski kena reject.'}
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {rejectIsolationEnabled && (
                        <div className="flex items-center gap-1">
                          <input
                            type="number"
                            min={200}
                            max={15000}
                            step={100}
                            value={rejectCooldownMs}
                            aria-label="Cooldown isolasi socket (ms)"
                            onFocus={() => {
                              focusedFieldRef.current = 'rejectCooldownMs';
                            }}
                            onChange={(e) => {
                              lastLocalEditAtRef.current.rejectCooldownMs = Date.now();
                              setRejectCooldownMs(e.target.value);
                              const parsed = Number.parseInt(e.target.value, 10);
                              if (Number.isFinite(parsed) && parsed >= 200) {
                                schedulePatch({
                                  rejectCooldownMs: Math.min(15000, Math.max(200, parsed)),
                                });
                              }
                            }}
                            onBlur={() => {
                              if (focusedFieldRef.current === 'rejectCooldownMs') {
                                focusedFieldRef.current = null;
                              }
                              const val = parseNumOrDefault(rejectCooldownMs, 1500, 200, 15000);
                              setRejectCooldownMs(String(val));
                              if (
                                val !==
                                  Math.max(
                                    200,
                                    Math.min(15000, Math.round(duelConfig.rejectCooldownMs ?? 1500))
                                  ) ||
                                'rejectCooldownMs' in debouncedPatchRef.current ||
                                'rejectCooldownMs' in queuedPatchRef.current
                              ) {
                                lastLocalEditAtRef.current.rejectCooldownMs = Date.now();
                                void patchConfig({ rejectCooldownMs: val });
                              }
                            }}
                            className={`w-20 rounded-lg border px-2 py-1 text-center font-mono text-xs font-semibold tabular-nums focus:outline-none ${theme.inputBg} ${theme.inputBorder} ${theme.textPrimary}`}
                          />
                          <span className={`font-mono text-[10px] ${theme.textMuted}`}>ms</span>
                        </div>
                      )}
                      <button
                        type="button"
                        role="switch"
                        aria-checked={rejectIsolationEnabled}
                        onClick={() => {
                          const next = !rejectIsolationEnabled;
                          lastLocalEditAtRef.current.rejectIsolationEnabled = Date.now();
                          setRejectIsolationEnabled(next);
                          void patchConfig({ rejectIsolationEnabled: next });
                        }}
                        className={`rounded-lg border px-2.5 py-1.5 text-[10px] font-bold uppercase tracking-wider transition-colors ${
                          rejectIsolationEnabled
                            ? theme.isDark
                              ? 'border-amber-500/45 bg-amber-500/15 text-amber-300'
                              : 'border-amber-300 bg-amber-100 text-amber-800'
                            : `${theme.cardBorder} ${theme.textMuted}`
                        }`}
                      >
                        {rejectIsolationEnabled ? 'ON' : 'OFF'}
                      </button>
                    </div>
                  </div>
                </div>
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

            {/* Bottom Execution Bar: KICK ALL + ANALYS (1 row) */}
            <div className="grid grid-cols-12 gap-2 pt-1">
              <button
                type="button"
                disabled={busyKey === 'kickall' || busyKey === 'stop'}
                onClick={() => void handleKickAllOrStop()}
                className={`col-span-8 flex items-center justify-center gap-2 rounded-xl py-3.5 px-3 text-xs font-bold tracking-wider uppercase whitespace-nowrap transition-colors disabled:opacity-50 ${theme.coralBtn}`}
              >
                {duelRun.running ? (
                  <>
                    <Square className="h-4 w-4 fill-current shrink-0" />
                    <span className="truncate">STOP ({duelRun.currentLoop}/{duelRun.totalLoops} · {duelRun.sent})</span>
                  </>
                ) : (
                  <>
                    <Zap className="h-4 w-4 shrink-0" />
                    <span>KICK ALL</span>
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={() => setAnalysOpen(true)}
                className={`col-span-4 flex items-center justify-center gap-1.5 rounded-xl py-3.5 px-3 text-xs font-bold tracking-wider uppercase whitespace-nowrap transition-colors ${theme.darkBtn}`}
              >
                <BarChart3 className="h-4 w-4 text-sky-400 shrink-0" />
                <span>ANALYS</span>
              </button>
            </div>
          </section>
        </div>
      </div>

      {loadModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4">
          <div
            className={`w-full max-w-md rounded-2xl border p-5 shadow-lg space-y-4 ${theme.cardBg} ${theme.cardBorder}`}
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
          onNotify(
            'success',
            `Rekomendasi Analys diterapkan (KickAll ${rec.timerKickAllMs}ms · Sock ${rec.delaySocketMs}ms · Target ${rec.delayTargetMs}ms).`
          );
        };

        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-3 sm:p-4">
            <div
              className={`flex max-h-[90vh] w-full max-w-2xl flex-col rounded-2xl border shadow-lg ${theme.cardBg} ${theme.cardBorder}`}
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
                            {rec?.kickLimitUsed ?? report.usedConfig.kickLimit} /{' '}
                            {(rec?.effectiveWindowMs ?? 1000) >= 1000
                              ? `${(rec?.effectiveWindowMs ?? 1000) / 1000}s`
                              : `${rec?.effectiveWindowMs ?? 1000}ms`}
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
                          <div
                            className={`font-bold ${
                              rec?.firstKickGapMs === null || rec?.firstKickGapMs === undefined
                                ? ''
                                : rec.firstKickGapMs < 0
                                  ? theme.isDark
                                    ? 'text-emerald-400'
                                    : 'text-emerald-700'
                                  : rec.firstKickGapMs > 0
                                    ? theme.isDark
                                      ? 'text-rose-400'
                                      : 'text-rose-700'
                                    : theme.isDark
                                      ? 'text-sky-400'
                                      : 'text-sky-700'
                            }`}
                          >
                            {rec?.firstKickGapMs !== null && rec?.firstKickGapMs !== undefined
                              ? rec.firstKickGapMs < 0
                                ? `Kita duluan ${Math.abs(rec.firstKickGapMs)} ms`
                                : rec.firstKickGapMs > 0
                                  ? `Lawan duluan ${rec.firstKickGapMs} ms`
                                  : 'Serentak (0 ms)'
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
                    {rec && (() => {
                      const usedLoop1 = rec.usedEstimatedLoop1Ms;
                      const recLoop1 = rec.estimatedLoop1Ms;
                      const loop1Delta =
                        typeof usedLoop1 === 'number' && typeof recLoop1 === 'number'
                          ? Math.round((usedLoop1 - recLoop1) * 10) / 10
                          : 0;
                      const timerChanged = rec.timerKickAllMs !== report.usedConfig.timerKickAllMs;
                      const sockChanged = rec.delaySocketMs !== report.usedConfig.delaySocketMs;
                      const targetChanged = rec.delayTargetMs !== report.usedConfig.delayTargetMs;
                      const expectedArrival =
                        rec.expectedPostZeroArrivalMs ??
                        (typeof rec.minRttMs === 'number' && rec.minRttMs > 0
                          ? Math.round(Math.max(0.5, rec.minRttMs / 2 - rec.timerKickAllMs) * 10) / 10
                          : null);
                      const usedArrival = rec.usedExpectedPostZeroArrivalMs;
                      const hasArrivalGain =
                        typeof usedArrival === 'number' &&
                        typeof expectedArrival === 'number' &&
                        Math.abs(usedArrival - expectedArrival) >= 0.2;

                      return (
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
                                    : `Loop-Tail Rotary · Burst ${(rec.loopTailBurstPosition ?? report.usedConfig.loopTailBurstPosition ?? loopTailBurstPosition) === 'end' ? 'Akhir' : 'Awal'} ${rec.loopTailBurstLoops ?? report.usedConfig.loopTailBurstLoops ?? parseNumOrDefault(loopTailBurstLoops, 10, 1, 500)}L · +${rec.loopTailDelayMs ?? report.usedConfig.loopTailDelayMs ?? Math.min(3000, parseDecimalOrDefault(loopTailDelayMs, 200, 0))}ms · /${rec.socketDelayApply ?? report.usedConfig.socketDelayApply ?? socketDelayApply}S · /${rec.targetDelayApply ?? report.usedConfig.targetDelayApply ?? targetDelayApply}T`})
                                </span>
                              </span>
                              <div className={`font-mono text-[10px] ${theme.textMuted}`}>
                                Est. Loop 1:{' '}
                                {loop1Delta > 0.05 && typeof usedLoop1 === 'number' ? (
                                  <>
                                    <span className="opacity-65 line-through">{usedLoop1} ms</span>{' '}
                                    <strong className={theme.isDark ? 'text-emerald-400' : 'text-emerald-700'}>
                                      {recLoop1 ?? '-'} ms
                                    </strong>{' '}
                                    <span className={theme.isDark ? 'text-emerald-300' : 'text-emerald-700'}>
                                      (-{loop1Delta} ms)
                                    </span>
                                  </>
                                ) : (
                                  <strong className={theme.isDark ? 'text-emerald-400' : 'text-emerald-700'}>
                                    {recLoop1 ?? '-'} ms
                                  </strong>
                                )}{' '}
                                · Laju Aman:{' '}
                                <strong className={theme.textPrimary}>
                                  ~{rec.estKicksPerSec ?? rec.estKicksPer500ms ?? '-'} / {rec.kickLimitUsed ?? report.usedConfig.kickLimit} per s
                                </strong>{' '}
                                · Drift: <strong className={theme.textPrimary}>{rec.countdownDriftMs} ms</strong>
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
                                {timerChanged && (
                                  <span className="opacity-60 line-through">
                                    {report.usedConfig.timerKickAllMs}ms
                                  </span>
                                )}
                                <span className={`font-bold ${theme.isDark ? 'text-emerald-400' : 'text-emerald-700'}`}>
                                  {rec.timerKickAllMs}ms
                                </span>
                                {!timerChanged && (
                                  <span className={`text-[9px] uppercase ${theme.textMuted}`}>Optimal</span>
                                )}
                              </div>
                              {expectedArrival !== null && (
                                <div className={`mt-0.5 text-[9px] ${theme.textMuted}`}>
                                  {hasArrivalGain ? (
                                    <>
                                      Tiba ~+{usedArrival}ms →{' '}
                                      <span className={theme.isDark ? 'text-emerald-400' : 'text-emerald-700'}>
                                        +{expectedArrival}ms
                                      </span>{' '}
                                      stlh 0ms
                                    </>
                                  ) : (
                                    <>Tiba ~+{expectedArrival}ms stlh 0ms</>
                                  )}
                                  {typeof rec.temporalOneWayJitterMs === 'number'
                                    ? ` · jitter ±${rec.temporalOneWayJitterMs}ms`
                                    : ''}
                                  {rec.serverClockSynced ? ' · synced' : ''}
                                </div>
                              )}
                            </div>
                            <div className={`rounded-lg border p-2.5 ${theme.cardBg} ${theme.cardBorder}`}>
                              <div className={`text-[9px] font-bold uppercase ${theme.textMuted}`}>
                                DELAY SOCKET
                              </div>
                              <div className="mt-1 flex items-baseline gap-1.5 text-xs">
                                {sockChanged && (
                                  <span className="opacity-60 line-through">
                                    {report.usedConfig.delaySocketMs}ms
                                  </span>
                                )}
                                <span className={`font-bold ${theme.isDark ? 'text-emerald-400' : 'text-emerald-700'}`}>
                                  {rec.delaySocketMs}ms
                                </span>
                                {!sockChanged && (
                                  <span className={`text-[9px] uppercase ${theme.textMuted}`}>Optimal</span>
                                )}
                              </div>
                            </div>
                            <div className={`rounded-lg border p-2.5 ${theme.cardBg} ${theme.cardBorder}`}>
                              <div className={`text-[9px] font-bold uppercase ${theme.textMuted}`}>
                                DELAY TARGET
                              </div>
                              <div className="mt-1 flex items-baseline gap-1.5 text-xs">
                                {targetChanged && (
                                  <span className="opacity-60 line-through">
                                    {report.usedConfig.delayTargetMs}ms
                                  </span>
                                )}
                                <span className={`font-bold ${theme.isDark ? 'text-emerald-400' : 'text-emerald-700'}`}>
                                  {rec.delayTargetMs}ms
                                </span>
                                {!targetChanged && (
                                  <span className={`text-[9px] uppercase ${theme.textMuted}`}>Optimal</span>
                                )}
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
                      );
                    })()}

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
                        <div className="max-h-44 space-y-1.5 overflow-y-auto pr-0.5 font-mono text-[11px] migsock-list-opt">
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
                        <div className="max-h-44 space-y-1.5 overflow-y-auto pr-0.5 font-mono text-[11px] migsock-list-opt">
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
                        <div className="max-h-44 space-y-1 overflow-y-auto pr-0.5 font-mono text-[11px] migsock-list-opt">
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
