import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Users,
  Crosshair,
  Trash2,
  ArrowRight,
  ArrowLeft,
  List,
  Timer,
  History,
  RotateCcw,
  Save,
  FolderOpen,
  Zap,
  Square,
  X,
} from 'lucide-react';
import type { EngineSnapshot, TargetOrder } from '../types';
import type { UiThemeTokens } from '../lib/themes';
import { apiRequest } from '../lib/api';
import {
  deleteStoredPreset,
  exportPresetFile,
  readStoredPresetMap,
  writeStoredPreset,
} from '../lib/presetFiles';

interface DuelViewProps {
  theme: UiThemeTokens;
  snapshot: EngineSnapshot;
  snapshotReceivedAtPerf: number;
  onNotify: (type: 'success' | 'error', message: string) => void;
}

export const DuelView: React.FC<DuelViewProps> = ({
  theme,
  snapshot,
  snapshotReceivedAtPerf,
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
      const elapsed = Math.max(0, performance.now() - snapshotReceivedAtPerf);
      return String(Math.max(0, Math.round(baseRem - elapsed)));
    }
    if (kickCountdown.remainingMs === 0) return '0';
    return String(duelConfig.autoListMs || 60000);
  });
  const [timerKickAllMs, setTimerKickAllMs] = useState(String(duelConfig.timerKickAllMs ?? 100));
  const [kickLimit, setKickLimit] = useState(
    String(Math.min(49, Math.max(1, duelConfig.kickLimit ?? 49)))
  );
  const [delaySocketMs, setDelaySocketMs] = useState(String(duelConfig.delaySocketMs ?? 10));
  const [delayTargetMs, setDelayTargetMs] = useState(String(duelConfig.delayTargetMs ?? 10));
  const [loopCount, setLoopCount] = useState(String(duelConfig.loopCount ?? 50));
  const [targetOrder, setTargetOrder] = useState<TargetOrder>(
    duelConfig.targetOrder || 'ascending'
  );
  const [presetName, setPresetName] = useState(
    () => localStorage.getItem('migsock_duel_preset_name') || 'kickset1'
  );
  const [presetFmt, setPresetFmt] = useState<'json'>('json');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [loadModalOpen, setLoadModalOpen] = useState(false);
  const [savedPresetNames, setSavedPresetNames] = useState<string[]>(() =>
    Object.keys(readStoredPresetMap<Record<string, unknown>>('migsock_kick_presets'))
  );
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const roomInputRef = useRef<HTMLInputElement | null>(null);
  const localDeadlinePerfRef = useRef<number>(0);
  const syncedCountdownKeyRef = useRef<string>('');
  const resettingCountdownRef = useRef<boolean>(false);
  const wasCountdownActiveRef = useRef<boolean>(false);
  const syncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingPatchRef = useRef<Record<string, unknown>>({});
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

  const readyBots = useMemo(() => bots.filter((b) => b.status === 'ready'), [bots]);
  const botUserSet = useMemo(
    () => new Set(bots.map((b) => b.username.toLowerCase())),
    [bots]
  );

  const activeRoom = roomInput.trim();
  const roomRoster = useMemo(() => {
    if (!activeRoom) return undefined;
    if (participantsByRoom[activeRoom]) return participantsByRoom[activeRoom];
    const lower = activeRoom.toLowerCase();
    return Object.values(participantsByRoom).find((r) => r.room.toLowerCase() === lower);
  }, [participantsByRoom, activeRoom]);

  const participants = roomRoster?.participants ?? [];
  const targetSet = useMemo(
    () => new Set(duelConfig.targets.map((t) => t.toLowerCase())),
    [duelConfig.targets]
  );
  const kickedSet = useMemo(
    () => new Set((snapshot.kickedTargets ?? []).map((t) => t.toLowerCase())),
    [snapshot.kickedTargets]
  );

  function resolveLiveRoom(): string {
    const domVal = (roomInputRef.current?.value ?? roomInput).trim();
    const resolved = domVal || duelConfig.arenaRoom.trim();
    if (resolved && resolved !== roomInput.trim()) {
      setRoomInput(resolved);
    }
    if (resolved) {
      localStorage.setItem('migsock_arena_room', resolved);
    }
    return resolved;
  }

  async function patchConfig(partial: Record<string, unknown>) {
    if (syncTimerRef.current) {
      clearTimeout(syncTimerRef.current);
      syncTimerRef.current = null;
    }
    const merged = { ...pendingPatchRef.current, ...partial };
    pendingPatchRef.current = {};
    try {
      await apiRequest('/api/duel/config', 'POST', merged);
    } catch (err) {
      onNotify('error', (err as Error).message);
    }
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

  function schedulePatch(partial: Record<string, unknown>) {
    pendingPatchRef.current = { ...pendingPatchRef.current, ...partial };
    if (syncTimerRef.current) clearTimeout(syncTimerRef.current);
    syncTimerRef.current = setTimeout(() => {
      syncTimerRef.current = null;
      const merged = pendingPatchRef.current;
      pendingPatchRef.current = {};
      void patchConfig(merged);
    }, 80);
  }

  useEffect(() => {
    if (!duelConfig.arenaRoom.trim()) {
      const savedRoom = (localStorage.getItem('migsock_arena_room') ?? '').trim();
      if (savedRoom) {
        setRoomInput(savedRoom);
        void apiRequest('/api/duel/config', 'POST', { arenaRoom: savedRoom }).catch(() => {});
      }
    }
    return () => {
      if (syncTimerRef.current) {
        clearTimeout(syncTimerRef.current);
        syncTimerRef.current = null;
      }
      const leftover = pendingPatchRef.current;
      if (Object.keys(leftover).length > 0) {
        pendingPatchRef.current = {};
        void apiRequest('/api/duel/config', 'POST', leftover).catch(() => {});
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const f = focusedFieldRef.current;
    if (f !== 'arenaRoom' && !('arenaRoom' in pendingPatchRef.current)) {
      const nextRoom = duelConfig.arenaRoom.trim();
      if (nextRoom) {
        setRoomInput((prev) => (prev === duelConfig.arenaRoom ? prev : duelConfig.arenaRoom));
        localStorage.setItem('migsock_arena_room', nextRoom);
      }
    }
    if (f !== 'timerKickAllMs' && !('timerKickAllMs' in pendingPatchRef.current)) {
      const nextVal = String(duelConfig.timerKickAllMs ?? 100);
      setTimerKickAllMs((prev) => (prev === nextVal ? prev : nextVal));
    }
    if (f !== 'kickLimit' && !('kickLimit' in pendingPatchRef.current)) {
      const nextVal = String(Math.min(49, Math.max(1, duelConfig.kickLimit ?? 49)));
      setKickLimit((prev) => (prev === nextVal ? prev : nextVal));
    }
    if (f !== 'delaySocketMs' && !('delaySocketMs' in pendingPatchRef.current)) {
      const nextVal = String(duelConfig.delaySocketMs ?? 10);
      setDelaySocketMs((prev) => (prev === nextVal ? prev : nextVal));
    }
    if (f !== 'delayTargetMs' && !('delayTargetMs' in pendingPatchRef.current)) {
      const nextVal = String(duelConfig.delayTargetMs ?? 10);
      setDelayTargetMs((prev) => (prev === nextVal ? prev : nextVal));
    }
    if (f !== 'loopCount' && !('loopCount' in pendingPatchRef.current)) {
      const nextVal = String(duelConfig.loopCount ?? 50);
      setLoopCount((prev) => (prev === nextVal ? prev : nextVal));
    }
    if (f !== 'targetOrder' && !('targetOrder' in pendingPatchRef.current)) {
      const nextOrder = duelConfig.targetOrder || 'ascending';
      setTargetOrder((prev) => (prev === nextOrder ? prev : nextOrder));
    }
  }, [
    duelConfig.arenaRoom,
    duelConfig.timerKickAllMs,
    duelConfig.kickLimit,
    duelConfig.delaySocketMs,
    duelConfig.delayTargetMs,
    duelConfig.loopCount,
    duelConfig.targetOrder,
  ]);

  // Keep localDeadlinePerfRef synchronized with exact server remainingMs & snapshot receipt timestamp
  useEffect(() => {
    if (!kickCountdown.active) {
      resettingCountdownRef.current = false;
      if (wasCountdownActiveRef.current) {
        wasCountdownActiveRef.current = false;
        syncedCountdownKeyRef.current = '';
        const nextVal =
          kickCountdown.remainingMs === 0 ? '0' : String(duelConfig.autoListMs || 60000);
        setAutoListMs((prev) => (prev === nextVal ? prev : nextVal));
      } else if (kickCountdown.remainingMs === 0) {
        setAutoListMs((prev) => (prev === '0' ? prev : '0'));
      }
      return;
    }

    if (resettingCountdownRef.current) {
      return;
    }

    wasCountdownActiveRef.current = true;
    const key = `${kickCountdown.startedAtMs}:${kickCountdown.endsAtMs}`;
    const baseRem = Math.max(0, kickCountdown.remainingMs ?? kickCountdown.durationMs);
    const candidateDeadlinePerf = snapshotReceivedAtPerf + baseRem;

    if (
      syncedCountdownKeyRef.current !== key ||
      Math.abs(candidateDeadlinePerf - localDeadlinePerfRef.current) > 4
    ) {
      syncedCountdownKeyRef.current = key;
      localDeadlinePerfRef.current = candidateDeadlinePerf;
    }
  }, [
    kickCountdown.active,
    kickCountdown.startedAtMs,
    kickCountdown.endsAtMs,
    kickCountdown.remainingMs,
    kickCountdown.durationMs,
    kickCountdown.accumulatedDelayMs,
    snapshotReceivedAtPerf,
    duelConfig.autoListMs,
  ]);

  // Smooth ~30fps display-only countdown ticker (execution is triggered strictly by backend timer)
  useEffect(() => {
    if (!kickCountdown.active || resettingCountdownRef.current) {
      return;
    }

    let intervalId: ReturnType<typeof setInterval> | null = null;
    let lastRendered = '';

    const tick = () => {
      if (resettingCountdownRef.current) return;
      const rem = Math.max(0, Math.round(localDeadlinePerfRef.current - performance.now()));
      const nextStr = String(rem);
      if (nextStr !== lastRendered) {
        lastRendered = nextStr;
        setAutoListMs(nextStr);
      }

      if (rem <= 0 && intervalId !== null) {
        clearInterval(intervalId);
        intervalId = null;
      }
    };

    tick();
    intervalId = setInterval(tick, 33);
    const onVisChange = () => {
      if (document.visibilityState === 'visible') {
        tick();
      }
    };
    document.addEventListener('visibilitychange', onVisChange);

    return () => {
      if (intervalId !== null) clearInterval(intervalId);
      document.removeEventListener('visibilitychange', onVisChange);
    };
  }, [
    kickCountdown.active,
    kickCountdown.startedAtMs,
    kickCountdown.endsAtMs,
  ]);

  useEffect(() => {
    const info = listTriggerRef.current;
    if (!info.awaiting) return;
    if (roomRoster?.updatedAt && roomRoster.updatedAt !== info.prevUpdatedAt) {
      info.awaiting = false;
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
    await runBusy('list', async () => {
      listTriggerRef.current = {
        awaiting: true,
        prevTargetCount: 0,
        prevUpdatedAt: undefined,
      };
      await apiRequest('/api/rooms/participants', 'POST', {
        room: targetRoom,
        autoDetectTargets: true,
      });
      onNotify('success', `Mengambil LIST USER dari room "${targetRoom}".`);
    });
  }

  async function handleResetCountdown() {
    resettingCountdownRef.current = kickCountdown.active;
    wasCountdownActiveRef.current = false;
    syncedCountdownKeyRef.current = '';
    setAutoListMs('60000');
    try {
      await apiRequest('/api/duel/countdown/reset', 'POST');
      onNotify('success', 'Timer countdown direset ke 60000. Menunggu event room.kick.state berikutnya.');
    } catch (err) {
      resettingCountdownRef.current = false;
      onNotify('error', (err as Error).message);
    }
  }

  async function handleAddTarget(username: string) {
    const clean = username.trim();
    if (!clean) return;
    if (botUserSet.has(clean.toLowerCase())) {
      onNotify('error', `"${clean}" adalah akun skuad sendiri (dilindungi).`);
      return;
    }
    if (
      duelConfig.targets.length >= 10 &&
      !duelConfig.targets.some((t) => t.toLowerCase() === clean.toLowerCase())
    ) {
      onNotify('error', 'List TARGET maksimal 10 username.');
      return;
    }
    if (kickedSet.has(clean.toLowerCase())) {
      await apiRequest('/api/duel/targets/unkick', 'POST', { username: clean });
    }
    const next = Array.from(new Set([...duelConfig.targets, clean])).slice(0, 10);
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
    await patchConfig({
      targets: duelConfig.targets.filter((t) => t.toLowerCase() !== username.toLowerCase()),
    });
  }

  async function handleClearTargets() {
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
    return {
      arenaRoom: resolveLiveRoom(),
      autoListMs: parseNumOrDefault(autoListMs, 60000, 1500),
      timerKickAllMs: parseNumOrDefault(timerKickAllMs, 100, 0),
      kickLimit: parseNumOrDefault(kickLimit, 49, 1, 49),
      delaySocketMs: parseDecimalOrDefault(delaySocketMs, 10, 0),
      delayTargetMs: parseDecimalOrDefault(delayTargetMs, 10, 0),
      loopCount: parseNumOrDefault(loopCount, 50, 1),
      targetOrder,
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
    pendingPatchRef.current = {};
    await runBusy('kickall', async () => {
      await apiRequest('/api/duel/kick-all', 'POST', currentKickPayload());
      onNotify(
        'success',
        `KICK ALL dimulai (${duelConfig.targets.length} target · ${readyBots.length} socket).`
      );
    });
  }

  function handleSaveSet() {
    const rawName = presetName.trim().replace(/\.json$/i, '').trim() || 'kickset1';
    const data = {
      ...currentKickPayload(),
      targets: duelConfig.targets,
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
    if (typeof data.arenaRoom === 'string') {
      setRoomInput(data.arenaRoom);
      localStorage.setItem('migsock_arena_room', data.arenaRoom.trim());
    }
    if (typeof data.autoListMs === 'number') setAutoListMs(String(data.autoListMs));
    if (typeof data.timerKickAllMs === 'number') setTimerKickAllMs(String(data.timerKickAllMs));
    if (typeof data.kickLimit === 'number') {
      setKickLimit(String(Math.min(49, Math.max(1, Math.floor(data.kickLimit)))));
    }
    if (typeof data.delaySocketMs === 'number') setDelaySocketMs(String(data.delaySocketMs));
    if (typeof data.delayTargetMs === 'number') setDelayTargetMs(String(data.delayTargetMs));
    if (typeof data.loopCount === 'number') setLoopCount(String(data.loopCount));
    if (
      data.targetOrder === 'ascending' ||
      data.targetOrder === 'descending' ||
      data.targetOrder === 'random'
    ) {
      setTargetOrder(data.targetOrder);
    }
    const patched = Array.isArray(data.targets)
      ? { ...data, targets: data.targets.slice(0, 10) }
      : data;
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
            <div className="grid grid-cols-2 gap-3">
              {/* USER Box */}
              <div className={`flex flex-col rounded-2xl border border-sky-500/30 p-3 ${theme.inputBg}`}>
                <div className="mb-2.5 flex items-center justify-between">
                  <div className="flex items-center gap-1.5 text-xs font-bold tracking-wider uppercase">
                    <Users className="h-3.5 w-3.5 text-sky-400" />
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
                              ? 'text-emerald-400/80 cursor-default'
                              : isKicked
                                ? 'bg-rose-950/30 text-rose-300/80'
                                : alreadyTarget
                                  ? 'bg-purple-950/30 text-purple-300'
                                  : 'hover:bg-slate-800/70'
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
              <div className={`flex flex-col rounded-2xl border border-purple-500/35 p-3 ${theme.inputBg}`}>
                <div className="mb-2.5 flex items-center justify-between">
                  <div className="flex items-center gap-1.5 text-xs font-bold tracking-wider uppercase">
                    <Crosshair className="h-3.5 w-3.5 text-rose-500" />
                    <span>TARGET</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span className="inline-flex h-6 min-w-6 items-center justify-center rounded-full bg-purple-600/85 px-2 font-mono text-[11px] font-bold text-white tabular-nums">
                      {duelConfig.targets.length}
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleClearTargets()}
                      title="Hapus semua target"
                      className={`inline-flex h-6 w-6 items-center justify-center rounded-lg border ${theme.cardBorder} text-slate-400 hover:text-rose-400`}
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                </div>

                <div className="h-52 space-y-1 overflow-y-auto pr-0.5">
                  {duelConfig.targets.length === 0 ? (
                    <p className={`pt-16 text-center text-[11px] ${theme.textMuted}`}>
                      Tap user di daftar USER
                    </p>
                  ) : (
                    duelConfig.targets.map((t) => {
                      const isKicked = kickedSet.has(t.toLowerCase());
                      return (
                        <div
                          key={t}
                          className={`flex items-center justify-between gap-1.5 rounded-lg px-2 py-1.5 text-xs font-mono ${
                            isKicked
                              ? 'border border-rose-500/30 bg-rose-950/35 text-rose-300/80'
                              : 'bg-purple-950/25'
                          }`}
                        >
                          <span className={`min-w-0 flex-1 truncate ${isKicked ? 'line-through' : ''}`}>
                            {t}
                          </span>
                          {isKicked && (
                            <button
                              type="button"
                              onClick={() => void handleUnmarkKicked(t)}
                              title="Target sudah kicked (klik untuk aktifkan ulang)"
                              className="shrink-0 rounded bg-rose-500/20 px-1.5 py-0.5 text-[9px] font-bold tracking-wider text-rose-300 uppercase hover:bg-rose-500/35"
                            >
                              KICKED
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => void handleRemoveTarget(t)}
                            className="shrink-0 text-[11px] text-rose-400 hover:text-rose-300"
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
              <div className="flex items-center gap-2">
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
                    const trimmed = next.trim();
                    localStorage.setItem('migsock_arena_room', trimmed);
                    schedulePatch({ arenaRoom: trimmed });
                  }}
                  onBlur={() => {
                    focusedFieldRef.current = null;
                    const trimmed = (roomInputRef.current?.value ?? roomInput).trim();
                    localStorage.setItem('migsock_arena_room', trimmed);
                    void patchConfig({ arenaRoom: trimmed });
                  }}
                  placeholder="Nama room"
                  className={`min-w-0 flex-1 rounded-xl border px-3.5 py-2.5 text-sm font-mono focus:outline-none ${theme.inputBg} ${theme.inputBorder}`}
                />
                <button
                  type="button"
                  disabled={busyKey === 'enter' || readyBots.length === 0}
                  onClick={() => void handleEnterAll()}
                  className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2.5 text-[11px] font-bold uppercase tracking-wide whitespace-nowrap shrink-0 disabled:opacity-40 ${theme.darkBtn}`}
                >
                  <ArrowRight className="h-3.5 w-3.5" />
                  ENTER ALL
                </button>
                <button
                  type="button"
                  disabled={busyKey === 'leave'}
                  onClick={() => void handleLeaveAll()}
                  className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2.5 text-[11px] font-bold uppercase tracking-wide whitespace-nowrap shrink-0 disabled:opacity-40 ${theme.darkBtn}`}
                >
                  <ArrowLeft className="h-3.5 w-3.5" />
                  LEAVE ALL
                </button>
              </div>
            </div>

            {/* Full-Width Emerald LIST USER */}
            <button
              type="button"
              disabled={busyKey === 'list' || readyBots.length === 0}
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
                  type="number"
                  value={autoListMs}
                  readOnly={kickCountdown.active}
                  onChange={(e) => {
                    if (!kickCountdown.active) {
                      setAutoListMs(e.target.value);
                    }
                  }}
                  onBlur={() => {
                    if (!kickCountdown.active) {
                      void patchConfig({
                        autoListMs: Math.max(1500, Number.parseInt(autoListMs, 10) || 60000),
                      });
                    }
                  }}
                  aria-label="Timer Countdown (ms)"
                  className={`min-w-0 flex-1 rounded-xl border px-3 py-2.5 text-center font-mono text-sm font-bold tabular-nums focus:outline-none ${theme.inputBg} ${theme.inputBorder}`}
                />
                <button
                  type="button"
                  onClick={() => void handleResetCountdown()}
                  title="Reset timer countdown ke 60000"
                  aria-label="Reset timer countdown ke 60000"
                  className={`inline-flex h-11 items-center justify-center gap-1.5 rounded-xl px-3.5 shrink-0 ${theme.darkBtn}`}
                >
                  <History className="h-4 w-4" />
                  <RotateCcw className="h-4 w-4" />
                </button>
              </div>
              {kickCountdown.active && (
                <div className={`flex flex-wrap items-center justify-between gap-2 px-1 font-mono text-[10px] tabular-nums ${theme.textMuted}`}>
                  <span className="text-emerald-400">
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
                Socket Ready: <strong className="text-emerald-400">{readyBots.length}</strong>/{bots.length}
                {duelRun.totalLoops > 0 && (
                  <>
                    {' '}
                    · Loop:{' '}
                    <strong className="text-sky-400 tabular-nums">
                      {duelRun.currentLoop}/{duelRun.totalLoops}
                    </strong>
                  </>
                )}
              </span>
              <span>
                Votes: <strong className="text-rose-400">{duelStats.totalVotesSent}</strong> · Sukses:{' '}
                <strong className="text-emerald-400">{duelStats.jobsSucceeded}</strong> · Gagal:{' '}
                <strong className="text-amber-400">{duelStats.jobsFailed}</strong>
              </span>
            </div>
            {roomEvents.length > 0 && (
              <div className={`mt-2.5 max-h-28 space-y-1 overflow-y-auto border-t pt-2 font-mono text-[11px] ${theme.cardBorder} ${theme.textMuted}`}>
                {roomEvents.slice(0, 6).map((ev) => (
                  <div key={ev.id} className="truncate">
                    <span className="text-slate-300">{ev.username}</span>{' '}
                    <span className="opacity-70">{ev.eventType}</span> {ev.text}
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>

        {/* Right: Kick Config Grid + Split Socket + SaveLoad + OFF / KICK ALL */}
        <div className="space-y-4 lg:col-span-6">
          <section className={`rounded-2xl border p-4 space-y-4 ${theme.cardBg} ${theme.cardBorder}`}>
            {/* 4x2 Kick Config Grid */}
            <div className="grid grid-cols-2 gap-3">
              <div>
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
                    setTimerKickAllMs(e.target.value);
                    const parsed = Number.parseInt(e.target.value, 10);
                    if (Number.isFinite(parsed) && parsed >= 0) {
                      schedulePatch({ timerKickAllMs: parsed });
                    }
                  }}
                  onBlur={() => {
                    focusedFieldRef.current = null;
                    const val = parseNumOrDefault(timerKickAllMs, 100, 0);
                    setTimerKickAllMs(String(val));
                    void patchConfig({ timerKickAllMs: val });
                  }}
                  className={`w-full rounded-xl border px-3.5 py-2.5 text-sm font-mono tabular-nums focus:outline-none ${theme.inputBg} ${theme.inputBorder}`}
                />
              </div>

              <div>
                <label className={`mb-1 block text-[10px] font-bold tracking-wider uppercase ${theme.textMuted}`}>
                  KICK LIMIT <span className="font-normal opacity-75">(MAX 49/500MS)</span>
                </label>
                <input
                  type="number"
                  min={1}
                  max={49}
                  value={kickLimit}
                  onFocus={() => {
                    focusedFieldRef.current = 'kickLimit';
                  }}
                  onChange={(e) => {
                    setKickLimit(e.target.value);
                    const parsed = Number.parseInt(e.target.value, 10);
                    if (Number.isFinite(parsed) && parsed >= 1) {
                      schedulePatch({ kickLimit: Math.min(49, parsed) });
                    }
                  }}
                  onBlur={() => {
                    focusedFieldRef.current = null;
                    const val = parseNumOrDefault(kickLimit, 49, 1, 49);
                    setKickLimit(String(val));
                    void patchConfig({ kickLimit: val });
                  }}
                  className={`w-full rounded-xl border px-3.5 py-2.5 text-sm font-mono tabular-nums focus:outline-none ${theme.inputBg} ${theme.inputBorder}`}
                />
              </div>

              <div>
                <label className={`mb-1 block text-[10px] font-bold tracking-wider uppercase ${theme.textMuted}`}>
                  DELAY SOCKET (MS) <span className="font-normal opacity-75">· KICK</span>
                </label>
                <input
                  type="text"
                  inputMode="decimal"
                  value={delaySocketMs}
                  placeholder="contoh: 1.5"
                  onFocus={() => {
                    focusedFieldRef.current = 'delaySocketMs';
                  }}
                  onChange={(e) => {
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
                    focusedFieldRef.current = null;
                    const val = parseDecimalOrDefault(delaySocketMs, 10, 0);
                    setDelaySocketMs(String(val));
                    void patchConfig({ delaySocketMs: val });
                  }}
                  className={`w-full rounded-xl border px-3.5 py-2.5 text-sm font-mono tabular-nums focus:outline-none ${theme.inputBg} ${theme.inputBorder}`}
                />
              </div>

              <div>
                <label className={`mb-1 block text-[10px] font-bold tracking-wider uppercase ${theme.textMuted}`}>
                  DELAY TARGET (MS) <span className="font-normal opacity-75">· WAVE 10</span>
                </label>
                <input
                  type="text"
                  inputMode="decimal"
                  value={delayTargetMs}
                  placeholder="contoh: 2.3"
                  onFocus={() => {
                    focusedFieldRef.current = 'delayTargetMs';
                  }}
                  onChange={(e) => {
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
                    focusedFieldRef.current = null;
                    const val = parseDecimalOrDefault(delayTargetMs, 10, 0);
                    setDelayTargetMs(String(val));
                    void patchConfig({ delayTargetMs: val });
                  }}
                  className={`w-full rounded-xl border px-3.5 py-2.5 text-sm font-mono tabular-nums focus:outline-none ${theme.inputBg} ${theme.inputBorder}`}
                />
              </div>

              <div>
                <label className={`mb-1 block text-[10px] font-bold tracking-wider uppercase ${theme.textMuted}`}>
                  LOOP
                </label>
                <input
                  type="number"
                  value={loopCount}
                  onFocus={() => {
                    focusedFieldRef.current = 'loopCount';
                  }}
                  onChange={(e) => {
                    setLoopCount(e.target.value);
                    const parsed = Number.parseInt(e.target.value, 10);
                    if (Number.isFinite(parsed) && parsed >= 1) {
                      schedulePatch({ loopCount: parsed });
                    }
                  }}
                  onBlur={() => {
                    focusedFieldRef.current = null;
                    const val = parseNumOrDefault(loopCount, 50, 1);
                    setLoopCount(String(val));
                    void patchConfig({ loopCount: val });
                  }}
                  className={`w-full rounded-xl border px-3.5 py-2.5 text-sm font-mono tabular-nums focus:outline-none ${theme.inputBg} ${theme.inputBorder}`}
                />
              </div>

              <div>
                <label className={`mb-1 block text-[10px] font-bold tracking-wider uppercase ${theme.textMuted}`}>
                  TARGET ORDER
                </label>
                <select
                  value={targetOrder}
                  onChange={(e) => {
                    const nextOrder = e.target.value as TargetOrder;
                    setTargetOrder(nextOrder);
                    void patchConfig({ targetOrder: nextOrder });
                  }}
                  className={`w-full rounded-xl border px-3 py-2.5 text-sm focus:outline-none ${theme.inputBg} ${theme.inputBorder}`}
                >
                  <option value="ascending">Ascending</option>
                  <option value="descending">Descending</option>
                  <option value="random">Random</option>
                </select>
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

            {/* Bottom Execution Bar: KICK ALL */}
            <div className="pt-1">
              <button
                type="button"
                disabled={busyKey === 'kickall' || busyKey === 'stop'}
                onClick={() => void handleKickAllOrStop()}
                className={`flex w-full items-center justify-center gap-2 rounded-xl py-3.5 text-xs font-bold tracking-wider uppercase transition-colors disabled:opacity-50 ${theme.coralBtn}`}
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
                className="rounded-lg p-1 text-slate-400 hover:text-slate-200"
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
                        className="rounded-lg border border-rose-500/40 bg-rose-950/40 p-1.5 text-rose-300 hover:bg-rose-900/50"
                        title="Hapus preset"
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
    </div>
  );
};
