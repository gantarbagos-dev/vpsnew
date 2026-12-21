import type {
  BotConnectionStatus,
  BotPublicState,
  BotRole,
  DuelAnalysisRecommendation,
  DuelAnalysisReport,
  DuelKickSettings,
  DuelKickTimelineEvent,
  DuelRunStatus,
  DuelStats,
  EngineSnapshot,
  FlatRunStatus,
  KickCountdownState,
  KickMethod,
  ProtocolLogEntry,
  RoomParticipant,
  RoomTextEvent,
  SuicideState,
  TargetOrder,
  TrackedJob,
  WalletInfo,
} from "../types";

export const SOCKET_OPEN = 1;
export const SOCKET_CLOSED = 3;

export interface EngineSocket {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate?: () => void;
  removeAllListeners?: () => void;
  on(event: "open", listener: () => void): void;
  on(event: "message", listener: (data: string | { toString(): string }) => void): void;
  on(event: "error", listener: (err: Error) => void): void;
  on(event: "close", listener: (code: number, reason?: { toString(): string }) => void): void;
}

export type SocketFactory = (url: string) => EngineSocket;

const MIG33_WS_URL = 'wss://developer.mig33.id/developer/ws';
const PING_INTERVAL_MS = 25_000;
const WALLET_RATE_LIMIT_MAX = 10;
const WALLET_RATE_LIMIT_WINDOW_MS = 1000;
const KICK_RATE_LIMIT_WINDOW_MS = 500;
const KICK_RATE_LIMIT_MAX = 200;
const KICK_RATE_LIMIT_DEFAULT = 50;
const AUTO_LOOP_SAFETY_MAX = 10_000;
const MAX_RTT_PREFIRE_SPREAD_MS = 120;
const WAVE_TARGET_COUNT = 10; // 1 wave = 10 target
const MAX_LOGS = 20;
const MAX_JOBS = 30;
const MAX_ROOM_EVENTS = 250;

interface InternalBotSession {
  id: string;
  slotIndex: number | null;
  role: BotRole;
  username: string;
  password: string;
  status: BotConnectionStatus;
  developerId: string | null;
  permissions: string[];
  wallet: WalletInfo | null;
  expiresAt: string | null;
  joinedRooms: Set<string>;
  kickedFromRooms: Set<string>;
  manualLeaveRooms: Set<string>;
  lastError: string | null;
  lastPingAt: string | null;
  lastPongAt: string | null;
  lastPingSentMs: number | null;
  lastPingSentPerfMs: number | null;
  latencyMs: number | null;
  latencyExactMs: number | null;
  recentRttSamplesMs: number[];
  autoRejoin: boolean;
  votesSent: number;
  jobsCompleted: number;
  jobsFailed: number;
  connectedAt: string | null;
  socket: EngineSocket | null;
  pingTimer: ReturnType<typeof setInterval> | null;
  walletRequestTimestamps: number[];
  kickTimestamps: number[];
  kickCooldownUntilPerfMs: number;
  kickRejectStreak: number;
  lastKickRejectAtPerfMs: number;
  adaptiveKickLimitCap: number | null;
  adaptiveExtraWindowMs: number;
  lastRateLimitPenaltyAtPerfMs: number;
  firstKickSentAtPerfMs: number;
  rateLimitHoldUntilPerfMs: number;
  kickSuspendedUntilPerfMs: number;
  lastLiveJobPollAtPerfMs: number;
  manualDisconnect: boolean;
}

function nowIso(): string {
  return new Date().toISOString();
}

function getPerfNow(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface BgTimerWorkerState {
  worker: Worker;
  nextId: number;
  callbacks: Map<number, () => void>;
  blobUrl: string;
  revoked: boolean;
  verified: boolean;
}

let bgTimerWorkerState: BgTimerWorkerState | null | undefined;

function getBgTimerWorker(): BgTimerWorkerState | null {
  if (bgTimerWorkerState !== undefined) return bgTimerWorkerState;
  try {
    if (
      typeof Worker === 'undefined' ||
      typeof Blob === 'undefined' ||
      typeof URL === 'undefined' ||
      typeof URL.createObjectURL !== 'function'
    ) {
      bgTimerWorkerState = null;
      return null;
    }
    const code = [
      'const t = new Map();',
      'self.onmessage = function(e) {',
      '  const d = e.data;',
      '  if (!d) return;',
      '  if (d.op === "ping") {',
      '    self.postMessage(-1);',
      '  } else if (d.op === "set") {',
      '    const id = d.id;',
      '    const h = setTimeout(function() { t.delete(id); self.postMessage(id); }, d.ms);',
      '    t.set(id, h);',
      '  } else if (d.op === "clear") {',
      '    const h = t.get(d.id);',
      '    if (h !== undefined) { clearTimeout(h); t.delete(d.id); }',
      '  }',
      '};',
    ].join('\n');
    const blobUrl = URL.createObjectURL(new Blob([code], { type: 'application/javascript' }));
    const worker = new Worker(blobUrl);
    const callbacks = new Map<number, () => void>();
    const state: BgTimerWorkerState = {
      worker,
      nextId: 1,
      callbacks,
      blobUrl,
      revoked: false,
      verified: false,
    };
    const revokeBlob = () => {
      if (state.revoked) return;
      state.revoked = true;
      try {
        URL.revokeObjectURL(state.blobUrl);
      } catch {
        // ignore
      }
    };
    worker.onmessage = (ev: MessageEvent<number>) => {
      state.verified = true;
      revokeBlob();
      const id = ev.data;
      if (id === -1) return;
      const cb = callbacks.get(id);
      if (cb) {
        callbacks.delete(id);
        try {
          cb();
        } catch {
          // ignore
        }
      }
    };
    worker.onerror = () => {
      revokeBlob();
      if (bgTimerWorkerState === state) {
        bgTimerWorkerState = null;
      }
      const pending = Array.from(callbacks.values());
      callbacks.clear();
      for (const cb of pending) {
        setTimeout(cb, 1);
      }
    };
    try {
      worker.postMessage({ op: 'ping' });
    } catch {
      revokeBlob();
      bgTimerWorkerState = null;
      return null;
    }
    bgTimerWorkerState = state;
    return bgTimerWorkerState;
  } catch {
    bgTimerWorkerState = null;
    return null;
  }
}

function scheduleBgSafeTimeout(cb: () => void, delayMs: number): () => void {
  const safeMs = Math.max(1, Math.ceil(delayMs));
  const workerState = getBgTimerWorker();
  if (workerState && workerState.verified) {
    try {
      const id = workerState.nextId++;
      workerState.callbacks.set(id, cb);
      workerState.worker.postMessage({ op: 'set', id, ms: safeMs });
      return () => {
        if (workerState.callbacks.delete(id)) {
          try {
            workerState.worker.postMessage({ op: 'clear', id });
          } catch {
            // ignore
          }
        }
      };
    } catch {
      bgTimerWorkerState = null;
    }
  }
  const timer = setTimeout(cb, safeMs);
  return () => clearTimeout(timer);
}

function parseServerTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw > 1e9 && raw < 1e12) return Math.round(raw * 1000);
    if (raw >= 1e12 && raw < 1e15) return Math.round(raw);
    return null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num)) {
        if (num > 1e9 && num < 1e12) return Math.round(num * 1000);
        if (num >= 1e12 && num < 1e15) return Math.round(num);
      }
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function extractFrameServerTimeMs(...objs: Array<Record<string, unknown> | undefined>): number | null {
  const keys = [
    'server_time',
    'serverTime',
    'now',
    'sent_at',
    'sentAt',
    'time',
    'timestamp',
  ];
  for (const obj of objs) {
    if (!obj) continue;
    for (const key of keys) {
      if (obj[key] !== undefined && obj[key] !== null) {
        const parsed = parseServerTimestampMs(obj[key]);
        if (parsed !== null && parsed >= 1_577_836_800_000) {
          return parsed;
        }
      }
    }
  }
  return null;
}

function redactSensitive(payload: unknown): unknown {
  if (!payload || typeof payload !== 'object') {
    return payload;
  }
  if (Array.isArray(payload)) {
    return payload.map(redactSensitive);
  }
  const clone: Record<string, unknown> = { ...(payload as Record<string, unknown>) };
  if (typeof clone.password === 'string') {
    clone.password = '********';
  }
  if (typeof clone.pin === 'string') {
    clone.pin = '******';
  }
  return clone;
}

function extractWallet(obj: unknown): WalletInfo | null {
  if (!obj || typeof obj !== 'object') return null;
  const rec = obj as Record<string, unknown>;
  const nested = rec.data && typeof rec.data === 'object' ? (rec.data as Record<string, unknown>) : null;
  const w = (rec.wallet ?? nested?.wallet) as Record<string, unknown> | undefined;
  if (!w || typeof w !== 'object') return null;
  if (typeof w.balance_milli_cr === 'number' && typeof w.balance_cr === 'string') {
    return {
      balance_milli_cr: w.balance_milli_cr,
      balance_cr: w.balance_cr,
      label: typeof w.label === 'string' ? w.label : `${w.balance_cr} CR`,
    };
  }
  return null;
}

function extractParticipants(data: unknown): RoomParticipant[] {
  if (!data || typeof data !== 'object') return [];
  const rec = data as Record<string, unknown>;
  const candidates =
    rec.participants ??
    rec.users ??
    rec.members ??
    rec.roster ??
    rec.items ??
    (Array.isArray(data) ? data : null);

  if (!Array.isArray(candidates)) return [];

  const result: RoomParticipant[] = [];
  for (const item of candidates) {
    if (typeof item === 'string') {
      result.push({ username: item });
    } else if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      const uname =
        (typeof obj.username === 'string' && obj.username) ||
        (typeof obj.user === 'string' && obj.user) ||
        (typeof obj.nick === 'string' && obj.nick) ||
        (typeof obj.name === 'string' && obj.name) ||
        '';
      if (uname) {
        const rolesArr = Array.isArray(obj.roles) ? obj.roles : [];
        const roleStr =
          (typeof obj.room_member_role === 'string' && obj.room_member_role) ||
          (typeof obj.role === 'string' && obj.role) ||
          (typeof rolesArr[0] === 'string' ? (rolesArr[0] as string) : undefined);
        result.push({
          username: uname,
          role: roleStr,
          level: typeof obj.level === 'number' ? obj.level : undefined,
          presence: typeof obj.presence === 'string' ? obj.presence : undefined,
        });
      }
    }
  }
  return result;
}

function orderTargets(list: string[], order: TargetOrder): string[] {
  const arr = [...list];
  if (order === 'ascending') {
    return arr.sort((a, b) => a.localeCompare(b));
  }
  if (order === 'descending') {
    return arr.sort((a, b) => b.localeCompare(a));
  }
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

function parseKickStateDurationMs(text: string): number | null {
  if (!text) return null;
  const minSec = /(\d+(?:\.\d+)?)\s*(?:m|min|mins|minute|minutes|menit)\s*(?:,?\s*(?:and\s*)?)?(\d+(?:\.\d+)?)\s*(?:s|sec|secs|second|seconds|detik)\b/i.exec(
    text
  );
  if (minSec) {
    const ms = Math.round((Number(minSec[1]) * 60 + Number(minSec[2])) * 1000);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  const secMatch = /(\d+(?:\.\d+)?)\s*(?:s|sec|secs|second|seconds|detik)\b/i.exec(text);
  if (secMatch) {
    const ms = Math.round(Number(secMatch[1]) * 1000);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  const minMatch = /(\d+(?:\.\d+)?)\s*(?:m|min|mins|minute|minutes|menit)\b/i.exec(text);
  if (minMatch) {
    const ms = Math.round(Number(minMatch[1]) * 60_000);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  const msMatch = /(\d+(?:\.\d+)?)\s*ms\b/i.exec(text);
  if (msMatch) {
    const ms = Math.round(Number(msMatch[1]));
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  const clockMatch = /\b([0-9]):([0-5]\d)(?!:\d|\s*(?:am|pm)\b)\b/i.exec(text);
  if (clockMatch) {
    const ms = (Number(clockMatch[1]) * 60 + Number(clockMatch[2])) * 1000;
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return null;
}

export class MigBotEngine {
  private socketFactory: SocketFactory;
  private snapshotListeners = new Set<(snapshot: EngineSnapshot) => void>();

  constructor(socketFactory: SocketFactory) {
    this.socketFactory = socketFactory;
  }
  private bots = new Map<string, InternalBotSession>();
  private bankBot: InternalBotSession | null = null;
  private jobs = new Map<string, TrackedJob>();
  private jobOrder: string[] = [];
  private logs: ProtocolLogEntry[] = [];
  private roomEvents: RoomTextEvent[] = [];
  private participantsByRoom = new Map<
    string,
    { room: string; participants: RoomParticipant[]; updatedAt: string; queriedBy: string }
  >();

  private readonly engineInstanceId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  private snapshotSeq = 0;

  private duelConfig: DuelKickSettings = {
    arenaRoom: '',
    autoListMs: 60_000,
    autoListEnabled: false,
    timerKickAllMs: 850,
    kickLimit: KICK_RATE_LIMIT_DEFAULT,
    delaySocketMs: 10,
    delaySocketWingchunMs: 10,
    delayTargetMs: 10,
    delayWingchunMs: 2000,
    wingchunSwitchAfterKicks: 0,
    loopCount: 50,
    autoLoop: true,
    targetOrder: 'ascending',
    kickMethod: 'wingchun',
    socketDelayApply: 1,
    targetDelayApply: 1,
    rejectIsolationEnabled: true,
    rejectCooldownMs: 500,
    autoRejoin: false,
    suicideEnabled: false,
    suicideFirstEnabled: true,
    suicideSecondEnabled: true,
    suicideTarget1Username: '',
    suicideTarget2Username: '',
    suicideMaxTargets: 2,
    targets: [],
    whitelist: [],
  };
  private kickedTargets = new Map<string, string>();
  private activeKickTargetsLower = new Set<string>();
  private suicideRoundRoomLower = '';
  private suicideDetectedTargets: string[] = [];
  private suicideSuicidedTargets: string[] = [];
  private suicideBlockedReason: string | null = null;
  private suicideUpdatedAtMs: number | null = null;
  private suicideLastUnnamedVoteAtMs = 0;
  private suicideLastUnnamedVoteRoomLower = '';

  private duelRun: DuelRunStatus = {
    running: false,
    sent: 0,
    limit: KICK_RATE_LIMIT_DEFAULT,
    currentLoop: 0,
    totalLoops: 0,
    autoLoop: false,
    startedAt: null,
  };
  private cancelKickRun = false;
  private activeRunSwitchedToRotary = false;
  private wingchunSwitchCheckHook: (() => void) | null = null;

  private duelStats: DuelStats = {
    totalVotesSent: 0,
    jobsSucceeded: 0,
    jobsFailed: 0,
    targetsKickedObserved: 0,
    squadRejoins: 0,
  };

  private kickCountdown: KickCountdownState = {
    active: false,
    room: '',
    durationMs: 0,
    startedAtMs: 0,
    endsAtMs: 0,
    remainingMs: null,
    statusMessage: '',
    kickTriggered: false,
    serverSynced: false,
    serverClockOffsetMs: 0,
    accumulatedDelayMs: 0,
    checkedDelayCheckpoints: [],
    snapshotSentAtMs: 0,
  };
  private countdownKickCleanup: (() => void) | null = null;
  private countdownEndCleanup: (() => void) | null = null;
  private countdownPreFireCalibrateCleanup: (() => void) | null = null;
  private countdownCheckpointCleanups = new Set<() => void>();
  private completedCountdownCheckpoints = new Set<number>();
  private countdownInitialRemainingMs = 0;
  private pendingCountdownCheckpoint: {
    checkpointMs: number;
    checkpointSec: number;
    botId: string;
    sentAtPerfMs: number;
    prevOffsetMs: number | null;
    prevOneWayMs: number;
    wallDriftBeforePingMs: number;
    cleanupTimer: (() => void) | null;
  } | null = null;
  private countdownEndsAtPerfMs = 0;
  private countdownAnchorPerfMs = 0;
  private countdownAnchorWallMs = 0;
  private countdownAccumulatedDelayMs = 0;
  private countdownKickToken = 0;
  private lastTriggeredCountdownEndsAtMs = 0;
  private kickCountdownHasExplicitMs = false;
  private reschedulingFromWallDrift = false;
  private serverClockOffsetMs: number | null = null;
  private minObservedRttMs: number | null = null;
  private maxObservedRttMs: number | null = null;
  private recentRttSamples: number[] = [];
  private lastObservedWakeupLagMs: number | null = null;

  private flatRun: FlatRunStatus = {
    running: false,
    mode: 'idle',
    progress: 0,
    total: 0,
    totalSent: 0,
    succeeded: 0,
    failed: 0,
    rows: [],
  };

  private pendingFlatResults: Array<{
    botId: string;
    senderBotId: string;
    createdAt: number;
  }> = [];

  private pendingKickMeta = new Map<
    string,
    Array<{ botId: string; room: string; targetUsername: string; createdAt: number }>
  >();
  private pendingMsgMeta = new Map<
    string,
    Array<{ botId: string; room: string; message: string; createdAt: number }>
  >();
  private pendingChatEchoIds = new Set<string>();
  private bankReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private bankRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private bankSessionActiveRetries = 0;
  private wingchunStateTimers = new Set<ReturnType<typeof setTimeout>>();
  private wingchunTriggeredKeys = new Map<string, number>();
  private autoListTimer: ReturnType<typeof setInterval> | null = null;
  private recentTargetsKickedCheck = new Map<string, number>();
  private pendingAutoTargetRooms = new Set<string>();
  private kickRunToken = 0;
  private burstQuietUntilPerfMs = 0;
  private preWarmedKickState: {
    roomLower: string;
    botIdsSig: string;
    frames: Map<string, string>;
    preFirePlan: {
      maxLeadMs: number;
      minOneWayMs: number;
      leadByBotId: Map<string, number>;
    };
    warmedAtPerfMs: number;
  } | null = null;
  private deferredBurstLogs: Array<{
    direction: 'send' | 'recv' | 'system';
    botId: string;
    botUsername: string;
    frameType: string;
    payload: unknown;
    timestampMs: number;
  }> = [];
  private deferredJobPolls: Array<{ botId: string; jobId: string }> = [];
  private activeKickSleepCleanups = new Set<() => void>();
  private jobPollTimers = new Set<ReturnType<typeof setTimeout>>();
  private rejectCooldownTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private participantsFetchState = new Map<
    string,
    {
      roomName: string;
      autoDetect: boolean;
      triedBotIds: Set<string>;
      attempts: number;
      timer: ReturnType<typeof setTimeout> | null;
      secondaryTimer: ReturnType<typeof setTimeout> | null;
    }
  >();
  private clients = new Set<EngineSocket>();
  private broadcastTimer: ReturnType<typeof setTimeout> | null = null;
  private cachedDuelAnalysisKey = '';
  private cachedDuelAnalysisReport: DuelAnalysisReport | null = null;

  private activeDuelSession: {
    sessionId: string;
    room: string;
    startedAtMs: number;
    startedAtPerfMs: number;
    endedAtMs: number | null;
    countdownStartedAtMs: number | null;
    countdownStartedAtPerfMs: number | null;
    countdownEndsAtMs: number | null;
    countdownEndsAtPerfMs: number | null;
    kickAllTriggeredAtMs: number | null;
    kickAllTriggeredAtPerfMs: number | null;
    kickWakeupLagMs: number | null;
    countdownTriggeredAtRemainingMs: number | null;
    countdownAccumulatedDelayMs: number;
    usedConfig: {
      timerKickAllMs: number;
      kickLimit: number;
      delaySocketMs: number;
      delaySocketWingchunMs?: number;
      delayTargetMs: number;
      delayWingchunMs?: number;
      loopCount: number;
      autoLoop?: boolean;
      kickMethod?: KickMethod;
      socketDelayApply?: number;
      targetDelayApply?: number;
    };
    effectiveWindowMs: number;
    squadTotal: number;
    enemyTotal: number;
    baseVotesSent: number;
    baseJobsSucceeded: number;
    baseJobsFailed: number;
    totalVotesSentSnapshot: number | null;
    jobsSucceededSnapshot: number | null;
    jobsFailedSnapshot: number | null;
    rateLimitWaitsCount: number;
    rateLimitTotalWaitMs: number;
    rateLimitRejections: number;
    rttSamplesMs: number[];
    loopsExecuted: number;
    squadKicked: Array<DuelKickTimelineEvent & { perfMs?: number }>;
    enemyKicked: Array<DuelKickTimelineEvent & { perfMs?: number }>;
  } | null = null;

  public subscribeSnapshot(listener: (snapshot: EngineSnapshot) => void): () => void {
    this.snapshotListeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.snapshotListeners.delete(listener);
    };
  }

  public registerUiClient(ws: EngineSocket): void {
    this.clients.add(ws);
    this.sendSnapshotToClient(ws);
    const cleanup = () => {
      this.clients.delete(ws);
    };
    ws.on('close', cleanup);
    ws.on('error', cleanup);
  }

  private sendSnapshotToClient(ws: EngineSocket): void {
    if (ws.readyState === SOCKET_OPEN) {
      try {
        ws.send(JSON.stringify({ type: 'snapshot', data: this.getSnapshot() }));
      } catch {
        this.clients.delete(ws);
      }
    }
  }

  private broadcastNow(): void {
    if (this.broadcastTimer) {
      clearTimeout(this.broadcastTimer);
      this.broadcastTimer = null;
    }
    const snap = this.getSnapshot();
    for (const listener of this.snapshotListeners) {
      try {
        listener(snap);
      } catch {
        // ignore
      }
    }
    const payload = JSON.stringify({ type: 'snapshot', data: snap });
    for (const client of Array.from(this.clients)) {
      if (client.readyState === SOCKET_OPEN) {
        try {
          client.send(payload);
        } catch {
          this.clients.delete(client);
        }
      } else {
        this.clients.delete(client);
      }
    }
  }

  private scheduleBroadcast(): void {
    if (this.duelRun.running) {
      if (getPerfNow() < this.burstQuietUntilPerfMs) {
        return;
      }
      if (this.broadcastTimer) return;
      this.broadcastTimer = setTimeout(() => {
        this.broadcastNow();
      }, 850);
      return;
    }
    if (this.broadcastTimer) return;
    this.broadcastTimer = setTimeout(() => {
      this.broadcastNow();
    }, 260);
  }

  private toPublicBot(b: InternalBotSession): BotPublicState {
    const nowPerf = getPerfNow();
    const cooldownRemMs = this.getBotRejectCooldownMs(b, nowPerf);
    const suspendRemMs = b.kickSuspendedUntilPerfMs > nowPerf ? b.kickSuspendedUntilPerfMs - nowPerf : 0;
    const effectiveCooldownMs = Math.max(cooldownRemMs, suspendRemMs);
    return {
      id: b.id,
      slotIndex: b.slotIndex,
      role: b.role,
      username: b.username,
      status: b.status,
      developerId: b.developerId,
      permissions: [...b.permissions],
      wallet: b.wallet,
      expiresAt: b.expiresAt,
      joinedRooms: Array.from(b.joinedRooms),
      lastError: b.lastError,
      lastPingAt: b.lastPingAt,
      lastPongAt: b.lastPongAt,
      latencyMs: b.latencyMs,
      autoRejoin: b.autoRejoin,
      votesSent: b.votesSent,
      jobsCompleted: b.jobsCompleted,
      jobsFailed: b.jobsFailed,
      connectedAt: b.connectedAt,
      kickCooldownUntilMs: effectiveCooldownMs > 0 ? Date.now() + Math.round(effectiveCooldownMs) : null,
      kickRejectStreak: b.kickRejectStreak,
    };
  }

  private buildLogEntry(
    direction: 'send' | 'recv' | 'system',
    botId: string,
    botUsername: string,
    frameType: string,
    payload: unknown,
    timestampIso: string
  ): ProtocolLogEntry {
    let compactPayload = payload;
    if (
      (frameType === 'room.participants' || frameType === 'room.participants.result') &&
      payload &&
      typeof payload === 'object'
    ) {
      const rec = payload as Record<string, unknown>;
      const dataObj = (rec.data && typeof rec.data === 'object' ? rec.data : rec) as Record<string, unknown>;
      const list = extractParticipants(dataObj);
      compactPayload = {
        type: frameType,
        room: dataObj.room ?? rec.room ?? '',
        count: list.length,
      };
    }

    return {
      id: crypto.randomUUID(),
      timestamp: timestampIso,
      direction,
      botId,
      botUsername,
      frameType,
      payload: redactSensitive(compactPayload),
    };
  }

  private addLog(
    direction: 'send' | 'recv' | 'system',
    bot: InternalBotSession | { id: string; username: string },
    frameType: string,
    payload: unknown
  ): void {
    if (this.duelRun.running) {
      if (this.deferredBurstLogs.length >= MAX_LOGS) {
        this.deferredBurstLogs.shift();
      }
      this.deferredBurstLogs.push({
        direction,
        botId: bot.id,
        botUsername: bot.username,
        frameType,
        payload,
        timestampMs: Date.now(),
      });
      return;
    }

    const entry = this.buildLogEntry(direction, bot.id, bot.username, frameType, payload, nowIso());
    this.logs.unshift(entry);
    if (this.logs.length > MAX_LOGS) {
      this.logs.length = MAX_LOGS;
    }
  }

  private flushDeferredBurstWork(schedulePolls: boolean): void {
    this.burstQuietUntilPerfMs = 0;

    if (this.deferredBurstLogs.length > 0) {
      for (const raw of this.deferredBurstLogs) {
        const entry = this.buildLogEntry(
          raw.direction,
          raw.botId,
          raw.botUsername,
          raw.frameType,
          raw.payload,
          new Date(raw.timestampMs).toISOString()
        );
        this.logs.unshift(entry);
      }
      if (this.logs.length > MAX_LOGS) {
        this.logs.length = MAX_LOGS;
      }
      this.deferredBurstLogs = [];
    }

    if (this.deferredJobPolls.length > 0) {
      if (schedulePolls && !this.cancelKickRun) {
        for (const item of this.deferredJobPolls) {
          const tracked = this.jobs.get(item.jobId);
          if (tracked && tracked.status === 'queued') {
            this.pollJobStatus(item.botId, item.jobId, 1);
          }
        }
      }
      this.deferredJobPolls = [];
    }
  }

  public getSnapshot(): EngineSnapshot {
    const bots = Array.from(this.bots.values())
      .sort((a, b) => (a.slotIndex ?? 999) - (b.slotIndex ?? 999))
      .map((b) => this.toPublicBot(b));

    const participantsObj: EngineSnapshot['participantsByRoom'] = {};
    for (const [k, v] of this.participantsByRoom.entries()) {
      participantsObj[k] = v;
    }

    return {
      engineInstanceId: this.engineInstanceId,
      snapshotSeq: ++this.snapshotSeq,
      bots,
      bankBot: this.bankBot ? this.toPublicBot(this.bankBot) : null,
      duelConfig: {
        ...this.duelConfig,
        targets: [...this.duelConfig.targets],
        whitelist: [...this.duelConfig.whitelist],
      },
      duelRun: { ...this.duelRun },
      duelStats: { ...this.duelStats },
      kickedTargets: Array.from(this.kickedTargets.values()),
      suicideState: this.getSuicideState(),
      kickCountdown: {
        ...this.kickCountdown,
        remainingMs: this.kickCountdown.active
          ? this.getEffectiveCountdownRemainingMs()
          : this.kickCountdown.remainingMs,
        serverSynced: this.serverClockOffsetMs !== null || Boolean(this.kickCountdown.serverSynced),
        serverClockOffsetMs: this.serverClockOffsetMs ?? 0,
        accumulatedDelayMs: this.countdownAccumulatedDelayMs,
        checkedDelayCheckpoints: Array.from(this.completedCountdownCheckpoints)
          .map((ms) => Math.round(ms / 1000))
          .sort((a, b) => b - a),
        snapshotSentAtMs: Date.now(),
      },
      lastDuelAnalysis: this.buildLastDuelAnalysisSnapshot(),
      flatRun: {
        ...this.flatRun,
        rows: [...this.flatRun.rows],
      },
      participantsByRoom: participantsObj,
      roomEvents: [...this.roomEvents],
      jobs: [],
      logs: [],
    };
  }

  private getLiveBotRttMetrics(roomFilter?: string): {
    minRttMs: number | null;
    avgRttMs: number | null;
    maxRttMs: number | null;
    rttJitterMs: number | null;
    temporalOneWayJitterMs: number | null;
  } {
    const cleanRoomLower = roomFilter?.trim().toLowerCase() ?? '';
    const allBotsWithRtt = Array.from(this.bots.values()).filter((b) => {
      const val = b.latencyExactMs ?? b.latencyMs;
      return val !== null && Number.isFinite(val) && val >= 0;
    });

    const readyBotsWithRtt = allBotsWithRtt.filter((b) => b.status === 'ready');
    const inRoomNonKicked =
      cleanRoomLower && readyBotsWithRtt.length > 0
        ? readyBotsWithRtt.filter(
            (b) => b.joinedRooms.has(cleanRoomLower) && !b.kickedFromRooms.has(cleanRoomLower)
          )
        : [];
    const nonKickedReady =
      cleanRoomLower && readyBotsWithRtt.length > 0
        ? readyBotsWithRtt.filter((b) => !b.kickedFromRooms.has(cleanRoomLower))
        : [];

    const selectedBots =
      inRoomNonKicked.length > 0
        ? inRoomNonKicked
        : nonKickedReady.length > 0
          ? nonKickedReady
          : readyBotsWithRtt.length > 0
            ? readyBotsWithRtt
            : allBotsWithRtt;

    const exactRtts = selectedBots
      .map((b) => b.latencyExactMs ?? b.latencyMs)
      .filter((v): v is number => v !== null && Number.isFinite(v) && v >= 0);

    const source = exactRtts.length > 0 ? exactRtts : (this.activeDuelSession?.rttSamplesMs ?? []);
    if (source.length === 0) {
      return {
        minRttMs: null,
        avgRttMs: null,
        maxRttMs: null,
        rttJitterMs: null,
        temporalOneWayJitterMs: null,
      };
    }

    const sum = source.reduce((a, b) => a + b, 0);
    const minExact = Math.min(...source);
    const maxExact = Math.max(...source);
    const minRttMs = this.roundTenths(minExact);
    const avgRttMs = this.roundTenths(sum / source.length);
    const maxRttMs = this.roundTenths(maxExact);
    const rttJitterMs = this.roundTenths(Math.max(0, maxExact - minExact));

    // Compute true intra-socket temporal one-way jitter from per-bot recent ping samples,
    // prioritizing the fastest sockets that determine the squad's earliest arrival edge.
    const edgeRttCap = minExact * 1.4 + 12;
    const fastEdgeBots = selectedBots.filter((b) => {
      const val = b.latencyExactMs ?? b.latencyMs;
      return val !== null && val <= edgeRttCap && b.recentRttSamplesMs.length >= 2;
    });
    const jitterPool =
      fastEdgeBots.length > 0
        ? fastEdgeBots
        : selectedBots.filter((b) => b.recentRttSamplesMs.length >= 2);

    const perBotTemporalOneWay: number[] = [];
    for (const bot of jitterPool) {
      const samples = bot.recentRttSamplesMs;
      if (samples.length < 2) continue;
      const sMin = Math.min(...samples);
      const sMax = Math.max(...samples);
      let diffSum = 0;
      for (let i = 1; i < samples.length; i++) {
        diffSum += Math.abs(samples[i] - samples[i - 1]);
      }
      const avgAbsDiff = diffSum / (samples.length - 1);
      // One-way jitter estimate: asymmetric uplink spikes can take ~55-75% of RTT variation.
      const estOneWayJitter = Math.max((sMax - sMin) * 0.55, avgAbsDiff * 0.75);
      perBotTemporalOneWay.push(estOneWayJitter);
    }

    let temporalOneWayJitterMs: number | null = null;
    if (perBotTemporalOneWay.length > 0) {
      perBotTemporalOneWay.sort((a, b) => b - a);
      const topHalfCount = Math.max(1, Math.ceil(perBotTemporalOneWay.length / 2));
      const topSum = perBotTemporalOneWay
        .slice(0, topHalfCount)
        .reduce((a, b) => a + b, 0);
      temporalOneWayJitterMs = this.roundTenths(Math.max(0.4, topSum / topHalfCount));
    }

    return {
      minRttMs,
      avgRttMs,
      maxRttMs,
      rttJitterMs,
      temporalOneWayJitterMs,
    };
  }

  private getSessionEffectiveWindowMs(): number {
    return KICK_RATE_LIMIT_WINDOW_MS;
  }

  private createDuelSession(room: string, startedAtMs = Date.now(), startedAtPerfMs = getPerfNow()) {
    const prev = this.activeDuelSession;
    if (prev && prev.endedAtMs === null) {
      const prevVotes = Math.max(0, this.duelStats.totalVotesSent - prev.baseVotesSent);
      if (
        prev.kickAllTriggeredAtMs !== null ||
        prev.squadKicked.length > 0 ||
        prev.enemyKicked.length > 0 ||
        prevVotes > 0
      ) {
        this.finalizeActiveDuelSession();
      }
    }
    const readyBots = Array.from(this.bots.values()).filter((b) => b.status === 'ready');
    const squadPool = readyBots.length > 0 ? readyBots : Array.from(this.bots.values());
    const uniqueSquadNames = new Set(squadPool.map((b) => b.username.trim().toLowerCase()).filter(Boolean));
    const uniqueEnemyNames = new Set(
      this.duelConfig.targets
        .map((t) => t.trim())
        .filter((t) => Boolean(t) && !this.isWhitelisted(t))
        .map((t) => t.toLowerCase())
    );
    const rtts = Array.from(this.bots.values())
      .map((b) => b.latencyExactMs ?? b.latencyMs)
      .filter((v): v is number => v !== null && Number.isFinite(v) && v >= 0)
      .map((v) => Math.round(v));

    this.activeDuelSession = {
      sessionId: crypto.randomUUID(),
      room: room.trim(),
      startedAtMs,
      startedAtPerfMs,
      endedAtMs: null,
      countdownStartedAtMs: null,
      countdownStartedAtPerfMs: null,
      countdownEndsAtMs: null,
      countdownEndsAtPerfMs: null,
      kickAllTriggeredAtMs: null,
      kickAllTriggeredAtPerfMs: null,
      kickWakeupLagMs: this.lastObservedWakeupLagMs,
      countdownTriggeredAtRemainingMs: null,
      countdownAccumulatedDelayMs: 0,
      usedConfig: {
        timerKickAllMs: Math.max(0, this.duelConfig.timerKickAllMs || 0),
        kickLimit: this.getEffectiveKickLimit(),
        delaySocketMs: Math.max(0, this.duelConfig.delaySocketMs || 0),
        delaySocketWingchunMs: Math.max(0, this.duelConfig.delaySocketWingchunMs ?? 10),
        delayTargetMs: Math.max(0, this.duelConfig.delayTargetMs || 0),
        delayWingchunMs: Math.max(0, this.duelConfig.delayWingchunMs ?? 2000),
        loopCount: Math.max(1, this.duelConfig.loopCount || 1),
        autoLoop: this.duelConfig.kickMethod === 'wingchun' || this.duelConfig.autoLoop === true,
        kickMethod: this.duelConfig.kickMethod === 'rotary' ? 'rotary' : 'wingchun',
        socketDelayApply: Math.max(1, Math.min(5, Math.floor(this.duelConfig.socketDelayApply || 1))),
        targetDelayApply: Math.max(1, Math.min(5, Math.floor(this.duelConfig.targetDelayApply || 1))),
      },
      effectiveWindowMs: this.getSessionEffectiveWindowMs(),
      squadTotal: uniqueSquadNames.size,
      enemyTotal: uniqueEnemyNames.size,
      baseVotesSent: this.duelStats.totalVotesSent,
      baseJobsSucceeded: this.duelStats.jobsSucceeded,
      baseJobsFailed: this.duelStats.jobsFailed,
      totalVotesSentSnapshot: null,
      jobsSucceededSnapshot: null,
      jobsFailedSnapshot: null,
      rateLimitWaitsCount: 0,
      rateLimitTotalWaitMs: 0,
      rateLimitRejections: 0,
      rttSamplesMs: rtts,
      loopsExecuted: 0,
      squadKicked: [],
      enemyKicked: [],
    };
    return this.activeDuelSession;
  }

  private ensureDuelSessionForRoom(room: string, nowMs = Date.now(), nowPerfMs = getPerfNow()) {
    const cleanRoom = room.trim();
    if (!this.activeDuelSession) {
      return this.createDuelSession(cleanRoom, nowMs, nowPerfMs);
    }
    if (
      cleanRoom &&
      this.activeDuelSession.room &&
      this.activeDuelSession.room.toLowerCase() !== cleanRoom.toLowerCase()
    ) {
      return this.createDuelSession(cleanRoom, nowMs, nowPerfMs);
    }
    if (
      this.activeDuelSession.endedAtMs !== null &&
      nowMs - this.activeDuelSession.endedAtMs > 15_000
    ) {
      return this.createDuelSession(cleanRoom || this.activeDuelSession.room, nowMs, nowPerfMs);
    }
    if (
      this.activeDuelSession.kickAllTriggeredAtMs === null &&
      nowMs - this.activeDuelSession.startedAtMs > 120_000
    ) {
      return this.createDuelSession(cleanRoom || this.activeDuelSession.room, nowMs, nowPerfMs);
    }
    if (cleanRoom && !this.activeDuelSession.room) {
      this.activeDuelSession.room = cleanRoom;
    }
    return this.activeDuelSession;
  }

  private finalizeActiveDuelSession(): void {
    const s = this.activeDuelSession;
    if (!s) return;
    if (s.endedAtMs === null) {
      s.endedAtMs = Date.now();
    }
    if (s.totalVotesSentSnapshot === null) {
      s.totalVotesSentSnapshot = Math.max(0, this.duelStats.totalVotesSent - s.baseVotesSent);
    }
    if (s.jobsSucceededSnapshot === null) {
      s.jobsSucceededSnapshot = Math.max(0, this.duelStats.jobsSucceeded - s.baseJobsSucceeded);
    }
    if (s.jobsFailedSnapshot === null) {
      s.jobsFailedSnapshot = Math.max(0, this.duelStats.jobsFailed - s.baseJobsFailed);
    }
    const rtts = Array.from(this.bots.values())
      .map((b) => b.latencyMs)
      .filter((v): v is number => v !== null && Number.isFinite(v) && v >= 0)
      .map((v) => Math.round(v));
    if (rtts.length > 0) {
      s.rttSamplesMs = rtts;
    }
  }

  private roundTenths(val: number): number {
    return Math.round(val * 10) / 10;
  }

  private ceilTenths(val: number): number {
    return Math.ceil(val * 10 - 1e-9) / 10;
  }

  private recordDuelKickEvent(
    side: 'squad' | 'enemy',
    username: string,
    room: string,
    source: string,
    observedBy?: string,
    kickedAtMs = Date.now(),
    kickedPerfMs = getPerfNow()
  ): void {
    const cleanUser = username.trim();
    const cleanRoom = room.trim() || this.duelConfig.arenaRoom.trim();
    if (!cleanUser) return;
    const configuredRoom = this.duelConfig.arenaRoom.trim();
    if (
      configuredRoom &&
      cleanRoom &&
      configuredRoom.toLowerCase() !== cleanRoom.toLowerCase()
    ) {
      return;
    }

    const session = this.ensureDuelSessionForRoom(cleanRoom || configuredRoom, kickedAtMs, kickedPerfMs);
    const list = side === 'squad' ? session.squadKicked : session.enemyKicked;
    const lowerUser = cleanUser.toLowerCase();

    // Enforce strict squad vs enemy separation so totals never cross-contaminate
    if (side === 'squad') {
      const ownBot = Array.from(this.bots.values()).find(
        (b) => b.username.toLowerCase() === lowerUser
      );
      if (!ownBot) return;
    } else if (this.isWhitelisted(cleanUser)) {
      return;
    }

    const deltaFromCountdownStartMs =
      session.countdownStartedAtPerfMs !== null
        ? this.roundTenths(kickedPerfMs - session.countdownStartedAtPerfMs)
        : session.countdownStartedAtMs !== null
          ? kickedAtMs - session.countdownStartedAtMs
          : null;
    const deltaFromCountdownEndMs =
      session.countdownEndsAtPerfMs !== null
        ? this.roundTenths(kickedPerfMs - session.countdownEndsAtPerfMs)
        : session.countdownEndsAtMs !== null
          ? kickedAtMs - session.countdownEndsAtMs
          : null;
    const deltaFromKickAllStartMs =
      session.kickAllTriggeredAtPerfMs !== null
        ? this.roundTenths(kickedPerfMs - session.kickAllTriggeredAtPerfMs)
        : session.kickAllTriggeredAtMs !== null
          ? kickedAtMs - session.kickAllTriggeredAtMs
          : null;

    // Deduplicate strictly by unique lowercase username per session (keep earliest timestamp)
    const dupIdx = list.findIndex((ev) => ev.username.toLowerCase() === lowerUser);
    if (dupIdx >= 0) {
      const existing = list[dupIdx];
      const isEarlier =
        kickedAtMs < existing.kickedAtMs ||
        (kickedAtMs === existing.kickedAtMs && kickedPerfMs < (existing.perfMs ?? Infinity));
      if (isEarlier) {
        list[dupIdx] = {
          ...existing,
          kickedAtMs,
          kickedAtIso: new Date(kickedAtMs).toISOString(),
          deltaFromCountdownStartMs,
          deltaFromCountdownEndMs,
          deltaFromKickAllStartMs,
          source,
          observedBy,
          perfMs: kickedPerfMs,
        };
        this.scheduleBroadcast();
      }
      return;
    }

    const rtts = Array.from(this.bots.values())
      .map((b) => b.latencyMs)
      .filter((v): v is number => v !== null && Number.isFinite(v) && v >= 0)
      .map((v) => Math.round(v));
    if (rtts.length > 0) {
      session.rttSamplesMs = rtts;
    }

    list.push({
      id: crypto.randomUUID(),
      side,
      username: cleanUser,
      room: cleanRoom,
      kickedAtMs,
      kickedAtIso: new Date(kickedAtMs).toISOString(),
      deltaFromCountdownStartMs,
      deltaFromCountdownEndMs,
      deltaFromKickAllStartMs,
      deltaFromDuelZeroMs: null,
      source,
      observedBy,
      perfMs: kickedPerfMs,
    });
    if (side === 'squad' && session.squadTotal < list.length) {
      session.squadTotal = list.length;
    } else if (side === 'enemy' && session.enemyTotal < list.length) {
      session.enemyTotal = list.length;
    }
    this.scheduleBroadcast();
  }

  private matchesExactUsername(text: string, username: string): boolean {
    const clean = username.trim();
    if (!clean || !text) return false;
    const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(^|[^a-z0-9_.-])${escaped}(?=$|[^a-z0-9_.-])`, 'i');
    return re.test(text);
  }

  private extractKickedSubjectFromText(text: string): string | null {
    if (!text) return null;
    const prefixMatch = text.match(
      /^\s*([a-z0-9_.-]+)\s+(?:has been kicked|was kicked|telah di-?kick|ter-?kick|kicked from)\b/i
    );
    if (prefixMatch?.[1]) return prefixMatch[1];
    const inlineMatch = text.match(
      /\b([a-z0-9_.-]+)\s+(?:has been kicked|was kicked|telah di-?kick|ter-?kick)\b/i
    );
    if (inlineMatch?.[1]) {
      const candidate = inlineMatch[1].toLowerCase();
      if (candidate !== 'you' && candidate !== 'anda') {
        return inlineMatch[1];
      }
    }
    return null;
  }

  private resolveDuelZeroAnchor(
    session: NonNullable<MigBotEngine['activeDuelSession']>,
    allEvents: Array<DuelKickTimelineEvent & { perfMs?: number }>
  ): { zeroPerfMs: number | null; zeroWallMs: number | null } {
    const sorted = [...allEvents].sort((a, b) => a.kickedAtMs - b.kickedAtMs);
    const firstEv = sorted[0];

    let candidatePerfMs: number | null = null;
    let candidateWallMs: number | null = null;

    if (session.countdownEndsAtMs !== null) {
      if (
        !firstEv ||
        Math.abs(firstEv.kickedAtMs - session.countdownEndsAtMs) <= 25_000
      ) {
        candidatePerfMs = session.countdownEndsAtPerfMs ?? session.countdownEndsAtMs;
        candidateWallMs = session.countdownEndsAtMs;
      }
    }

    if (candidateWallMs === null && session.kickAllTriggeredAtMs !== null) {
      if (
        !firstEv ||
        Math.abs(firstEv.kickedAtMs - session.kickAllTriggeredAtMs) <= 25_000
      ) {
        candidatePerfMs = session.kickAllTriggeredAtPerfMs ?? session.kickAllTriggeredAtMs;
        candidateWallMs = session.kickAllTriggeredAtMs;
      }
    }

    if (firstEv) {
      if (candidateWallMs === null) {
        return {
          zeroPerfMs: firstEv.perfMs ?? null,
          zeroWallMs: firstEv.kickedAtMs,
        };
      }
      return {
        zeroPerfMs: candidatePerfMs,
        zeroWallMs: candidateWallMs,
      };
    }

    if (candidateWallMs !== null) {
      return {
        zeroPerfMs: candidatePerfMs,
        zeroWallMs: candidateWallMs,
      };
    }

    if (session.countdownEndsAtMs !== null) {
      return {
        zeroPerfMs: session.countdownEndsAtPerfMs ?? session.countdownEndsAtMs,
        zeroWallMs: session.countdownEndsAtMs,
      };
    }

    if (session.countdownStartedAtMs !== null) {
      return {
        zeroPerfMs: session.countdownStartedAtPerfMs,
        zeroWallMs: session.countdownStartedAtMs,
      };
    }

    return {
      zeroPerfMs: session.startedAtPerfMs,
      zeroWallMs: session.startedAtMs,
    };
  }

  private buildDuelRecommendation(
    session: NonNullable<MigBotEngine['activeDuelSession']>,
    totalVotesSent: number,
    jobsSucceeded: number,
    jobsFailed: number
  ): DuelAnalysisRecommendation {
    const {
      minRttMs,
      avgRttMs,
      maxRttMs,
      rttJitterMs,
      temporalOneWayJitterMs,
    } = this.getLiveBotRttMetrics(session.room);
    const minRtt = minRttMs ?? avgRttMs ?? 40;
    const avgRtt = avgRttMs ?? minRtt;
    const maxRtt = maxRttMs ?? avgRtt;
    const minOneWayMs = minRtt / 2;
    const avgOneWayMs = avgRtt / 2;

    const countdownDriftMs = Math.max(0, Math.round(session.countdownAccumulatedDelayMs));
    const kickLimitUsed = Math.max(1, Math.min(KICK_RATE_LIMIT_MAX, session.usedConfig.kickLimit || KICK_RATE_LIMIT_DEFAULT));
    const readySockets = Math.max(1, session.squadTotal);
    const enemyTargets = Math.max(1, session.enemyTotal);

    const sortedSquadEvents = [...session.squadKicked]
      .map((e) => ({
        ev: e,
        offset: e.deltaFromDuelZeroMs ?? e.deltaFromKickAllStartMs ?? e.deltaFromCountdownEndMs,
      }))
      .filter((item): item is { ev: DuelKickTimelineEvent; offset: number } => item.offset !== null)
      .sort((a, b) => a.offset - b.offset);
    const sortedEnemyEvents = [...session.enemyKicked]
      .map((e) => ({
        ev: e,
        offset: e.deltaFromDuelZeroMs ?? e.deltaFromKickAllStartMs ?? e.deltaFromCountdownEndMs,
      }))
      .filter((item): item is { ev: DuelKickTimelineEvent; offset: number } => item.offset !== null)
      .sort((a, b) => a.offset - b.offset);

    const squadOffsets = sortedSquadEvents.map((x) => x.offset);
    const enemyOffsets = sortedEnemyEvents.map((x) => x.offset);

    const firstSquadEvent = sortedSquadEvents.length > 0 ? sortedSquadEvents[0].ev : null;
    const firstEnemyEvent = sortedEnemyEvents.length > 0 ? sortedEnemyEvents[0].ev : null;
    const firstSquadOffset = squadOffsets.length > 0 ? squadOffsets[0] : null;
    const firstEnemyOffset = enemyOffsets.length > 0 ? enemyOffsets[0] : null;
    const firstKickGapMs =
      firstEnemyOffset !== null && firstSquadOffset !== null
        ? this.roundTenths(firstEnemyOffset - firstSquadOffset)
        : null;

    const calcAvgInterval = (offsets: number[]): number | null => {
      if (offsets.length < 2) return null;
      const span = offsets[offsets.length - 1] - offsets[0];
      return this.roundTenths(Math.max(0, span / (offsets.length - 1)));
    };
    const avgEnemyKickIntervalMs = calcAvgInterval(enemyOffsets);
    const avgSquadKickIntervalMs = calcAvgInterval(squadOffsets);

    const avgOffset = (offsets: number[]): number | null =>
      offsets.length > 0 ? offsets.reduce((a, b) => a + b, 0) / offsets.length : null;
    const avgEnemyOff = avgOffset(enemyOffsets);
    const avgSquadOff = avgOffset(squadOffsets);
    const avgEnemyVsSquadLeadMs =
      avgEnemyOff !== null && avgSquadOff !== null
        ? this.roundTenths(avgSquadOff - avgEnemyOff)
        : null;

    const squadCount = session.squadKicked.length;
    const enemyCount = session.enemyKicked.length;

    let outcome: DuelAnalysisRecommendation['outcome'] = 'idle';
    if (enemyCount === 0 && squadCount === 0) {
      if (session.kickAllTriggeredAtMs !== null && jobsFailed > jobsSucceeded && jobsFailed > 0) {
        outcome = 'loss';
      } else {
        outcome = 'idle';
      }
    } else if (
      session.enemyTotal > 0 &&
      enemyCount >= session.enemyTotal &&
      squadCount < Math.max(1, session.squadTotal)
    ) {
      outcome = 'win';
    } else if (
      session.squadTotal > 0 &&
      squadCount >= session.squadTotal &&
      enemyCount < Math.max(1, session.enemyTotal)
    ) {
      outcome = 'loss';
    } else if (enemyCount > squadCount) {
      outcome = 'win';
    } else if (squadCount > enemyCount) {
      outcome = 'loss';
    } else if (firstEnemyOffset !== null && firstSquadOffset !== null) {
      if (firstEnemyOffset < firstSquadOffset) outcome = 'win';
      else if (firstSquadOffset < firstEnemyOffset) outcome = 'loss';
      else outcome = 'draw';
    } else {
      outcome = 'draw';
    }

    const kickMethod: KickMethod =
      (session.usedConfig.kickMethod ?? this.duelConfig.kickMethod) === 'rotary'
        ? 'rotary'
        : 'wingchun';
    const currTimer = Math.max(0, Math.round(session.usedConfig.timerKickAllMs));
    const currSockRotary = Math.max(0, session.usedConfig.delaySocketMs);
    const currSockWingchun = Math.max(
      0,
      session.usedConfig.delaySocketWingchunMs ?? this.duelConfig.delaySocketWingchunMs ?? 10
    );
    const currSock = kickMethod === 'rotary' ? currSockRotary : currSockWingchun;
    const currTarget = Math.max(0, session.usedConfig.delayTargetMs);
    const currWingchun = Math.max(
      0,
      session.usedConfig.delayWingchunMs ?? this.duelConfig.delayWingchunMs ?? 2000
    );
    const socketApplyEvery = Math.max(
      1,
      Math.min(
        5,
        Math.floor(session.usedConfig.socketDelayApply ?? this.duelConfig.socketDelayApply ?? 1)
      )
    );
    const targetApplyEvery = Math.max(
      1,
      Math.min(
        5,
        Math.floor(session.usedConfig.targetDelayApply ?? this.duelConfig.targetDelayApply ?? 1)
      )
    );
    const isRotary = kickMethod === 'rotary';
    const isAutoLoop = session.usedConfig.autoLoop === true;
    const totalLoopsConfigured = Math.max(1, Math.round(session.usedConfig.loopCount || 50));
    const estimatedLoopsFromVotes =
      totalVotesSent > 0
        ? this.roundTenths(totalVotesSent / Math.max(1, readySockets * enemyTargets))
        : 0;
    const loopsExecuted =
      session.loopsExecuted > 0
        ? session.loopsExecuted
        : isAutoLoop
          ? Math.max(0, Math.ceil(estimatedLoopsFromVotes))
          : Math.min(totalLoopsConfigured, Math.max(0, Math.ceil(estimatedLoopsFromVotes)));

    const totalJobs = jobsSucceeded + jobsFailed;
    const failRatio = totalJobs > 0 ? jobsFailed / totalJobs : 0;

    const effectiveWindowMs = KICK_RATE_LIMIT_WINDOW_MS;
    const firstBurstVotes = kickLimitUsed * readySockets;
    const firstBurstLoops = this.roundTenths(kickLimitUsed / enemyTargets);

    // Batas matematis minimum per kick agar TIDAK PERNAH melebihi kickLimit / 500ms (sisakan 12% margin aman)
    const effectivePlannedLoops = isAutoLoop
      ? Math.max(1, loopsExecuted || totalLoopsConfigured)
      : totalLoopsConfigured;
    const totalKicksPerSocket = enemyTargets * effectivePlannedLoops;
    const safeMicroBurstCap = Math.min(Math.max(1, Math.floor(kickLimitUsed * 0.5)), 25);
    const fitsInSingleBurst = totalKicksPerSocket <= safeMicroBurstCap;
    const safeSustainedLimit = Math.max(1, Math.floor(kickLimitUsed * 0.88));
    const rotaryDivisor = isRotary ? Math.max(1, readySockets) : 1;
    const rotaryStepMult = isRotary ? socketApplyEvery : 1;
    const rawStrictFloor = fitsInSingleBurst
      ? 0
      : ((effectiveWindowMs / safeSustainedLimit) * rotaryStepMult) / rotaryDivisor;
    const strictFloorMs = fitsInSingleBurst
      ? 0
      : this.ceilTenths(Math.max(isRotary ? 0.2 : 0.25, rawStrictFloor));
    const sustainableDelaySocketMs = strictFloorMs;

    const rateLimitWaitsCount = session.rateLimitWaitsCount;
    const rateLimitTotalWaitMs = Math.round(session.rateLimitTotalWaitMs);
    const rateLimitRejections = session.rateLimitRejections;
    const liveJitter = rttJitterMs ?? Math.max(0, Math.round(maxRtt - minRtt));

    // Margin anti-kompresi jaringan disesuaikan dengan presisi timer sub-4ms Node.js
    const jitterPadMs = fitsInSingleBurst
      ? 0
      : Math.min(45, Math.max(8, Math.round(liveJitter * 0.3 + 8)));
    const safeFastSockMs = fitsInSingleBurst
      ? 0
      : this.ceilTenths(
          Math.max(
            strictFloorMs,
            (((effectiveWindowMs + jitterPadMs) / safeSustainedLimit) * rotaryStepMult) / rotaryDivisor
          )
        );
    const safeBalancedSockMs = fitsInSingleBurst
      ? 0
      : this.ceilTenths(
          Math.max(
            safeFastSockMs,
            (((effectiveWindowMs + jitterPadMs + 6) / safeSustainedLimit) * rotaryStepMult) / rotaryDivisor
          )
        );

    const trimFasterDelay = (ms: number, ratio = 0.5): number => {
      if (ms <= 0.35) return 0;
      const reduced = this.roundTenths(ms * ratio);
      return reduced < 0.2 ? 0 : reduced;
    };

    let recSock = safeBalancedSockMs;
    let recTarget = safeBalancedSockMs;
    let recTimer = currTimer;
    const reasons: string[] = [];

    const enemyStruckFirst =
      firstSquadOffset !== null && (firstEnemyOffset === null || firstSquadOffset < firstEnemyOffset);
    const enemyPaceFaster =
      avgEnemyVsSquadLeadMs !== null
        ? avgEnemyVsSquadLeadMs < 0
        : avgSquadKickIntervalMs !== null &&
          avgEnemyKickIntervalMs !== null &&
          avgSquadKickIntervalMs < avgEnemyKickIntervalMs;

    const rotaryModeDesc = isRotary
      ? `Mode Rotary (/${socketApplyEvery} socket · /${targetApplyEvery} target · ${readySockets} socket aktif)`
      : `Mode Wingchun (${readySockets} socket → 1:1 target · Delay Wingchun ${currWingchun}ms)`;

    // 1. Optimasi DELAY SOCKET & DELAY TARGET (khusus Rotary) supaya SELALU lebih bagus / lebih cepat
    // (Delay Wingchun independen dan tidak mempengaruhi Delay Target)
    if (rateLimitRejections > 0 || failRatio >= 0.25) {
      const backoffFloor = Math.max(strictFloorMs, safeFastSockMs, isRotary ? 0.3 : 0.8);
      const backoffBase = Math.max(
        safeBalancedSockMs * 1.15,
        currSock >= safeFastSockMs ? currSock * 1.15 : backoffFloor * 1.2
      );
      recSock = this.ceilTenths(Math.min(45, Math.max(backoffFloor, backoffBase)));
      recTarget = isRotary
        ? this.ceilTenths(
            Math.min(50, Math.max(recSock * 1.15, currTarget >= recSock ? currTarget * 1.1 : recSock * 1.15))
          )
        : currTarget;
      reasons.push(
        isRotary
          ? `Terdeteksi penolakan server (${rateLimitRejections > 0 ? `${rateLimitRejections} rate-limit` : `${jobsFailed}/${totalJobs} gagal`}) pada ${loopsExecuted}/${isAutoLoop ? 'AUTO' : totalLoopsConfigured} loop; naikkan jeda ke ${recSock}/${recTarget} ms agar bebas reject.`
          : `Terdeteksi penolakan server (${rateLimitRejections > 0 ? `${rateLimitRejections} rate-limit` : `${jobsFailed}/${totalJobs} gagal`}) pada ${loopsExecuted}/${isAutoLoop ? 'AUTO' : totalLoopsConfigured} loop; naikkan DELAY SOCKET ke ${recSock} ms agar bebas reject.`
      );
    } else if (fitsInSingleBurst) {
      // Total vote per socket <= safeMicroBurstCap (limit /500ms): seluruh duel muat di 1 burst instan, bebas limit!
      recSock = 0;
      recTarget = isRotary ? 0 : currTarget;
      if (isRotary ? currSock > 0 || currTarget > 0 : currSock > 0) {
        reasons.push(
          isRotary
            ? `Total ${totalKicksPerSocket} kick/socket <= limit ${kickLimitUsed}/500ms: pangkas DELAY SOCKET (${currSock}→0 ms) & DELAY TARGET (${currTarget}→0 ms) agar Loop 1 tembak instan.`
            : `Total ${totalKicksPerSocket} kick/socket <= limit ${kickLimitUsed}/500ms: pangkas DELAY SOCKET (${currSock}→0 ms) agar Loop 1 tembak instan.`
        );
      } else {
        reasons.push(
          isRotary
            ? `Total ${totalKicksPerSocket} kick/socket <= limit ${kickLimitUsed}/500ms: jeda 0/0 ms sudah kecepatan maksimal bebas limit.`
            : `Total ${totalKicksPerSocket} kick/socket <= limit ${kickLimitUsed}/500ms: DELAY SOCKET 0 ms sudah kecepatan maksimal bebas limit.`
        );
      }
    } else if (rateLimitWaitsCount === 0) {
      // Tidak pernah kena limit pause & 0 rejection: prioritaskan kecepatan lebih tajam dari set sekarang
      if (outcome === 'loss' || enemyStruckFirst || enemyPaceFaster) {
        if (currSock > safeFastSockMs * 1.35 && safeFastSockMs > 0) {
          recSock = safeFastSockMs;
        } else {
          recSock = trimFasterDelay(currSock, currSock > safeFastSockMs ? 0.55 : 0.45);
        }
        if (isRotary) {
          recTarget =
            currTarget > recSock * 1.5 && safeFastSockMs > 0 && recSock >= safeFastSockMs
              ? this.ceilTenths(Math.max(recSock, recSock * 1.04))
              : trimFasterDelay(currTarget, 0.45);
          if (recTarget < recSock && currTarget >= currSock && recSock > 0) {
            recTarget = recSock;
          }
        } else {
          recTarget = currTarget;
        }
        reasons.push(
          isRotary
            ? `0x limit pause pada ${loopsExecuted}/${isAutoLoop ? 'AUTO' : totalLoopsConfigured} loop: percepat jeda (${currSock}/${currTarget} → ${recSock}/${recTarget} ms) supaya Loop 1 lebih unggul sebelum lawan menembak.`
            : `0x limit pause pada ${loopsExecuted}/${isAutoLoop ? 'AUTO' : totalLoopsConfigured} loop: percepat DELAY SOCKET (${currSock} → ${recSock} ms) supaya Loop 1 lebih unggul sebelum lawan menembak.`
        );
      } else if (outcome === 'win') {
        if (currSock > safeBalancedSockMs) {
          recSock = this.roundTenths(Math.max(safeFastSockMs, currSock * 0.72));
        } else if (currSock > 0.4) {
          recSock = this.roundTenths(Math.max(0.2, currSock * 0.8));
        } else {
          recSock = currSock;
        }
        if (isRotary) {
          if (currTarget > Math.max(recSock * 1.3, safeBalancedSockMs)) {
            recTarget = this.ceilTenths(Math.max(recSock, currTarget * 0.75));
          } else if (currTarget > 0.4) {
            recTarget = this.roundTenths(Math.max(recSock, currTarget * 0.8));
          } else {
            recTarget = currTarget;
          }
          reasons.push(
            recSock < currSock || recTarget < currTarget
              ? `Skuad menang bersih tanpa limit pause; rapatkan jeda (${currSock}/${currTarget} → ${recSock}/${recTarget} ms) untuk Loop 1 lebih kencang.`
              : `Skuad menang bersih dengan jeda cepat (${recSock}/${recTarget} ms, Rotary); pertahankan jeda optimal ini.`
          );
        } else {
          recTarget = currTarget;
          reasons.push(
            recSock < currSock
              ? `Skuad menang bersih tanpa limit pause; rapatkan DELAY SOCKET (${currSock} → ${recSock} ms) untuk Loop 1 lebih kencang.`
              : `Skuad menang bersih dengan DELAY SOCKET cepat (${recSock} ms, Wingchun); pertahankan jeda optimal ini.`
          );
        }
      } else {
        recSock = currSock > 0 ? Math.min(currSock, safeFastSockMs) : 0;
        recTarget = isRotary
          ? (currTarget > 0 ? Math.min(currTarget, this.ceilTenths(Math.max(recSock, recSock * 1.05))) : 0)
          : currTarget;
        reasons.push(
          isRotary
            ? `Optimasi ${rotaryModeDesc}: jeda ${recSock}/${recTarget} ms seimbang untuk burst awal (${firstBurstLoops} loop) & laju <= ${kickLimitUsed}/500ms.`
            : `Optimasi ${rotaryModeDesc}: DELAY SOCKET ${recSock} ms seimbang untuk burst awal (${firstBurstLoops} loop) & laju <= ${kickLimitUsed}/500ms.`
        );
      }
    } else if (enemyStruckFirst || outcome === 'loss') {
      // Kena limit pause di loop lanjutan, tapi kalah di kick #1 -> jangan memperlambat Loop 1!
      recSock = currSock > safeFastSockMs ? safeFastSockMs : trimFasterDelay(currSock, 0.6);
      recTarget = isRotary
        ? (currTarget > safeFastSockMs ? this.ceilTenths(Math.max(recSock, recSock * 1.05)) : trimFasterDelay(currTarget, 0.6))
        : currTarget;
      reasons.push(
        isRotary
          ? `Kalah di kick awal walau sempat pause di loop lanjutan (${rateLimitWaitsCount}x): jaga jeda burst cepat ${recSock}/${recTarget} ms (maks ${firstBurstVotes} vote awal tetap instan bebas pause).`
          : `Kalah di kick awal walau sempat pause di loop lanjutan (${rateLimitWaitsCount}x): jaga DELAY SOCKET burst cepat ${recSock} ms (maks ${firstBurstVotes} vote awal tetap instan bebas pause).`
      );
    } else {
      recSock = currSock > safeFastSockMs ? safeFastSockMs : Math.min(safeBalancedSockMs, Math.max(currSock, safeFastSockMs));
      recTarget = isRotary ? this.ceilTenths(Math.max(recSock, recSock * 1.05)) : currTarget;
      reasons.push(
        isRotary
          ? `Terjadi ${rateLimitWaitsCount}x limit pause (${rateLimitTotalWaitMs}ms): haluskan jeda ke ${recSock}/${recTarget} ms agar aliran tembak stabil di bawah ${kickLimitUsed}/500ms.`
          : `Terjadi ${rateLimitWaitsCount}x limit pause (${rateLimitTotalWaitMs}ms): haluskan DELAY SOCKET ke ${recSock} ms agar aliran tembak stabil di bawah ${kickLimitUsed}/500ms.`
      );
    }

    const calcLoop1AndRate = (sockMs: number, targetMs: number): { loop1Ms: number; ratePerSec: number } => {
      const effSock = sockMs > 0 ? Math.max(0.12, sockMs) : 0.03;
      const effTarget = targetMs > 0 ? Math.max(0.12, targetMs) : 0.03;
      if (isRotary) {
        const sockStepAvg = effSock / socketApplyEvery;
        const boundaryAvgMs =
          effTarget / targetApplyEvery + (1 - 1 / targetApplyEvery) * sockStepAvg;
        const loop1Ms = this.roundTenths(
          Math.max(
            0.1,
            enemyTargets * Math.max(0, readySockets - 1) * sockStepAvg +
              Math.max(0, enemyTargets - 1) * boundaryAvgMs
          )
        );
        const perSockInterval = Math.max(
          0.03,
          Math.max(0, readySockets - 1) * sockStepAvg + boundaryAvgMs
        );
        const ratePerSec = fitsInSingleBurst
          ? totalKicksPerSocket
          : this.roundTenths(Math.min(totalKicksPerSocket, effectiveWindowMs / perSockInterval));
        return { loop1Ms, ratePerSec };
      }
      const waveGapsInLoop1 = Math.floor(Math.max(0, enemyTargets - 1) / WAVE_TARGET_COUNT);
      const sockGapsInLoop1 = Math.max(0, enemyTargets - 1) - waveGapsInLoop1;
      const loop1Ms = this.roundTenths(
        Math.max(0.1, sockGapsInLoop1 * effSock + waveGapsInLoop1 * effTarget)
      );
      const perSockInterval = Math.max(0.03, 0.9 * effSock + 0.1 * effTarget);
      const ratePerSec = fitsInSingleBurst
        ? totalKicksPerSocket
        : this.roundTenths(Math.min(totalKicksPerSocket, effectiveWindowMs / perSockInterval));
      return { loop1Ms, ratePerSec };
    };

    const usedPerf = calcLoop1AndRate(currSock, currTarget);
    const recPerf = calcLoop1AndRate(recSock, recTarget);
    const usedEstimatedLoop1Ms = usedPerf.loop1Ms;
    const estimatedLoop1Ms = recPerf.loop1Ms;
    const estKicksPerSec = recPerf.ratePerSec;

    // 2. Kalibrasi TIMER KICKALL (MS) lebih akurat & TIDAK PERNAH merekomendasikan 0ms (min 1ms)
    const MIN_RECOMMENDED_TIMER_KICKALL_MS = 1;
    const resolveBotSmoothedOneWayMs = (bot: InternalBotSession | undefined): number | null => {
      if (!bot) return null;
      const samples = bot.recentRttSamplesMs;
      if (samples.length >= 3) {
        const sorted = [...samples].sort((a, b) => a - b);
        const lowQuartile = sorted[Math.floor(sorted.length * 0.25)] ?? sorted[0];
        const latest = bot.latencyExactMs ?? bot.latencyMs ?? lowQuartile;
        return Math.max(1, (latest * 0.55 + lowQuartile * 0.45) / 2);
      }
      const raw = bot.latencyExactMs ?? bot.latencyMs;
      return raw !== null && Number.isFinite(raw) && raw > 0 ? Math.max(1, raw / 2) : null;
    };

    const readyEdgeBots = Array.from(this.bots.values())
      .filter((b) => b.status === 'ready')
      .map((b) => resolveBotSmoothedOneWayMs(b))
      .filter((v): v is number => v !== null);
    const smoothedMinOneWayMs =
      readyEdgeBots.length > 0
        ? this.roundTenths(Math.min(...readyEdgeBots))
        : minOneWayMs;
    const safeMinOneWayMs = Math.max(1.5, smoothedMinOneWayMs * 0.75 + minOneWayMs * 0.25);

    const serverClockSynced =
      this.serverClockOffsetMs !== null || Boolean(this.kickCountdown.serverSynced);
    const liveTemporalJitter =
      temporalOneWayJitterMs !== null && Number.isFinite(temporalOneWayJitterMs)
        ? Math.max(0.4, temporalOneWayJitterMs)
        : this.roundTenths(Math.max(1.0, Math.min(5.0, safeMinOneWayMs * 0.05)));

    const wakeupLagMs = this.roundTenths(
      Math.min(25, Math.max(0, session.kickWakeupLagMs ?? this.lastObservedWakeupLagMs ?? 0))
    );
    const localDispatchOverheadMs = this.roundTenths(
      Math.max(1.2, Math.min(10, wakeupLagMs * 0.7 + 0.9))
    );
    const clockUncertaintyMs = serverClockSynced ? 0.5 : 1.6;
    const driftSafetyMs =
      countdownDriftMs > 25 ? Math.min(3.0, this.roundTenths(countdownDriftMs * 0.025)) : 0;
    const multiSocketSpreadPadMs =
      readySockets > 1
        ? Math.min(1.8, this.roundTenths(Math.max(0, avgOneWayMs - safeMinOneWayMs) * 0.05))
        : 0;
    const nonRateFailCount = Math.max(0, jobsFailed - rateLimitRejections);
    const hasEarlyRejects = nonRateFailCount > 0 && failRatio >= 0.12;
    const earlyRejectPadMs = hasEarlyRejects
      ? Math.min(8, Math.max(2.5, Math.round(failRatio * 12)))
      : 0;

    // Batas minimum absolut sesudah 0ms agar tidak hangus pre-0ms (selalu tetap di atas 0ms)
    const minSafePostZeroFloorMs = Math.max(
      1.5,
      Math.min(7.5, this.roundTenths((serverClockSynced ? 1.4 : 2.1) + Math.min(4.0, liveTemporalJitter * 0.42)))
    );

    const desiredPostZeroBufferMs = Math.max(
      minSafePostZeroFloorMs,
      Math.min(
        16,
        this.roundTenths(
          0.9 +
            clockUncertaintyMs +
            Math.min(8, liveTemporalJitter * 0.85) +
            multiSocketSpreadPadMs +
            driftSafetyMs +
            earlyRejectPadMs
        )
      )
    );

    // Cap maksimum pre-zero mempertimbangkan overhead kirim lokal (~1.2ms + lag) dan selalu >= 1ms
    const maxSafePreZeroCap = Math.max(
      MIN_RECOMMENDED_TIMER_KICKALL_MS,
      Math.floor(safeMinOneWayMs - minSafePostZeroFloorMs + Math.min(4.5, localDispatchOverheadMs * 0.65))
    );
    const idealPostZeroTimer = Math.min(
      maxSafePreZeroCap,
      Math.max(
        MIN_RECOMMENDED_TIMER_KICKALL_MS,
        Math.round(safeMinOneWayMs - desiredPostZeroBufferMs + localDispatchOverheadMs)
      )
    );

    const maxAdvanceStepMs =
      currTimer >= 200
        ? Math.min(20, Math.max(4, Math.round(currTimer * 0.025)))
        : Math.min(10, Math.max(2, Math.round(Math.max(8, currTimer) * 0.12)));
    const maxPullbackStepMs =
      currTimer >= 200
        ? Math.min(35, Math.max(5, Math.round(currTimer * 0.04)))
        : Math.min(18, Math.max(3, Math.round(Math.max(8, currTimer) * 0.18)));

    // Gunakan downlink aktual dari bot observer pertama agar margin empiris dari timer yang baru dipakai akurat
    const lookupObserverDownlinkMs = (observerUsername?: string): number => {
      if (observerUsername) {
        const lower = observerUsername.trim().toLowerCase();
        const obsBot = Array.from(this.bots.values()).find(
          (b) => b.username.toLowerCase() === lower
        );
        const obsOneWay = resolveBotSmoothedOneWayMs(obsBot);
        if (obsOneWay !== null) {
          return Math.max(1, obsOneWay);
        }
      }
      return safeMinOneWayMs;
    };

    const serverKickProcMs = 1.5;
    const enemyObserverDownlinkMs = lookupObserverDownlinkMs(firstEnemyEvent?.observedBy);
    const rawMeasuredEnemyMarginMs =
      session.countdownEndsAtMs !== null && firstEnemyOffset !== null
        ? this.roundTenths(firstEnemyOffset - enemyObserverDownlinkMs - serverKickProcMs)
        : null;
    const measuredPostZeroMarginMs =
      rawMeasuredEnemyMarginMs !== null &&
      rawMeasuredEnemyMarginMs >= -15 &&
      rawMeasuredEnemyMarginMs <= 400
        ? rawMeasuredEnemyMarginMs
        : null;

    const squadObserverDownlinkMs = lookupObserverDownlinkMs(firstSquadEvent?.observedBy);
    const rawMeasuredSquadMarginMs =
      session.countdownEndsAtMs !== null && firstSquadOffset !== null
        ? this.roundTenths(firstSquadOffset - squadObserverDownlinkMs - serverKickProcMs)
        : null;
    const usableSquadMarginMs =
      rawMeasuredSquadMarginMs !== null &&
      rawMeasuredSquadMarginMs >= minSafePostZeroFloorMs &&
      rawMeasuredSquadMarginMs <= 400
        ? rawMeasuredSquadMarginMs
        : null;

    const actualTriggerLeadFromZeroMs =
      session.countdownEndsAtPerfMs !== null && session.kickAllTriggeredAtPerfMs !== null
        ? this.roundTenths(session.countdownEndsAtPerfMs - session.kickAllTriggeredAtPerfMs)
        : null;

    // Cek kondisi AKTUAL keamanan & margin timer yang barusan dipakai pada duel terakhir
    const hasRateOrSuspendDanger = rateLimitRejections > 0;
    const measuredTooEarlyOrPreZero =
      measuredPostZeroMarginMs !== null && measuredPostZeroMarginMs < minSafePostZeroFloorMs;
    const hasRejectOrEarlyDanger = hasRateOrSuspendDanger || hasEarlyRejects;

    const empiricalSafeCap =
      measuredPostZeroMarginMs !== null && !hasRejectOrEarlyDanger
        ? Math.max(
            MIN_RECOMMENDED_TIMER_KICKALL_MS,
            Math.floor(currTimer + measuredPostZeroMarginMs - minSafePostZeroFloorMs)
          )
        : null;
    const effectiveMaxSafeCap =
      currTimer === 0
        ? maxSafePreZeroCap
        : empiricalSafeCap !== null
          ? Math.max(currTimer, Math.min(currTimer + maxAdvanceStepMs, empiricalSafeCap))
          : currTimer + maxAdvanceStepMs;

    const netDiagText = `ping ${minRtt}/${avgRtt}/${maxRtt} ms · jitter ±${liveTemporalJitter} ms${
      wakeupLagMs >= 0.5 ? ` · lag timer ${wakeupLagMs} ms` : ''
    }${actualTriggerLeadFromZeroMs !== null ? ` · aktual trigger -${actualTriggerLeadFromZeroMs}ms` : ''}${
      serverClockSynced ? ' · clock synced' : ' · clock belum sync'
    }`;

    if (currTimer === 0) {
      recTimer = Math.max(
        MIN_RECOMMENDED_TIMER_KICKALL_MS,
        Math.min(maxSafePreZeroCap, idealPostZeroTimer)
      );
      reasons.push(
        `TIMER KICKALL ${currTimer} ms baru menembak sesudah 0ms; majukan ke ${recTimer} ms (${netDiagText}) agar kick tiba lebih cepat tepat sesudah 0ms.`
      );
    } else if (measuredTooEarlyOrPreZero && measuredPostZeroMarginMs !== null) {
      const safeTargetBufferMs = Math.max(
        minSafePostZeroFloorMs + 1.2,
        Math.min(11, desiredPostZeroBufferMs)
      );
      const rawPullBack = Math.max(1, Math.ceil(safeTargetBufferMs - measuredPostZeroMarginMs));
      const pullBackMs = Math.min(maxPullbackStepMs, rawPullBack);
      recTimer = Math.max(MIN_RECOMMENDED_TIMER_KICKALL_MS, currTimer - pullBackMs);
      reasons.push(
        `TIMER KICKALL ${currTimer} ms barusan tiba terlalu mepet/pre-0ms (${
          measuredPostZeroMarginMs <= 0
            ? `${measuredPostZeroMarginMs} ms`
            : `+${measuredPostZeroMarginMs} ms`
        }); mundurkan halus ${currTimer}→${recTimer} ms (${netDiagText}) agar aman dari reject & tetap mendarat sesudah 0ms.`
      );
    } else if (hasEarlyRejects || (hasRateOrSuspendDanger && (measuredPostZeroMarginMs === null || measuredPostZeroMarginMs < desiredPostZeroBufferMs + 2 || enemyCount === 0))) {
      const rejectPullBack = Math.min(
        maxPullbackStepMs,
        Math.max(
          2,
          Math.round(
            (hasEarlyRejects ? earlyRejectPadMs : 2) +
              Math.min(6, liveTemporalJitter * 0.7) +
              Math.min(5, rateLimitRejections)
          )
        )
      );
      recTimer = Math.max(MIN_RECOMMENDED_TIMER_KICKALL_MS, currTimer - rejectPullBack);
      reasons.push(
        `Terdeteksi ${
          rateLimitRejections > 0
            ? `${rateLimitRejections}x reject/limit`
            : `${jobsFailed}/${totalJobs} vote gagal`
        } pada TIMER KICKALL ${currTimer} ms; tarik aman ${currTimer}→${recTimer} ms (${netDiagText}) agar terhindar dari suspend/reject dan tetap masuk sesudah 0ms.`
      );
    } else if (hasRateOrSuspendDanger && measuredPostZeroMarginMs !== null) {
      // Tembakan awal sudah aman di +measuredPostZeroMarginMs setelah 0ms; reject terjadi di loop lanjutan -> jaga timer tetap stabil & aman
      recTimer = Math.max(MIN_RECOMMENDED_TIMER_KICKALL_MS, currTimer - 1);
      reasons.push(
        `Masuk awal sudah aman (+${measuredPostZeroMarginMs} ms stlh 0ms), namun terjadi ${rateLimitRejections}x reject di loop lanjutan; tahan aman ke ${recTimer} ms & rapikan jeda socket/target.`
      );
    } else if (enemyStruckFirst || outcome === 'loss') {
      let advanceMs = 0;
      if (measuredPostZeroMarginMs !== null) {
        const headroom = Math.max(0, measuredPostZeroMarginMs - minSafePostZeroFloorMs);
        advanceMs = headroom >= 0.8 ? Math.max(1, Math.round(headroom * 0.72)) : 0;
      } else if (usableSquadMarginMs !== null) {
        const inferredHeadroom = Math.max(0, usableSquadMarginMs - minSafePostZeroFloorMs);
        advanceMs =
          inferredHeadroom >= 1.2
            ? Math.min(12, Math.max(2, Math.round(inferredHeadroom * 0.45)))
            : 2;
      } else if (currTimer < maxSafePreZeroCap) {
        advanceMs = Math.max(2, Math.round((maxSafePreZeroCap - currTimer) * 0.65));
      } else {
        advanceMs = Math.max(3, Math.round(4 + Math.min(6, liveTemporalJitter * 0.8)));
      }
      advanceMs = Math.min(maxAdvanceStepMs, advanceMs);
      recTimer = Math.min(effectiveMaxSafeCap, currTimer + advanceMs);
      reasons.push(
        recTimer > currTimer
          ? `${
              enemyStruckFirst ? 'Lawan lebih dulu di kick #1' : 'Duel kalah'
            } tanpa reject pada TIMER KICKALL ${currTimer} ms${
              measuredPostZeroMarginMs !== null ? ` (tiba +${measuredPostZeroMarginMs} ms stlh 0ms)` : ''
            }; majukan ${currTimer}→${recTimer} ms (${netDiagText}) agar kick lebih cepat sampai sesudah 0ms & tetap aman.`
          : `TIMER KICKALL ${currTimer} ms sudah di batas agresif teraman (+${measuredPostZeroMarginMs} ms stlh 0ms, ${netDiagText}); percepat lewat DELAY SOCKET/TARGET.`
      );
    } else if (outcome === 'win' || outcome === 'draw') {
      let advanceMs = 0;
      if (measuredPostZeroMarginMs !== null) {
        const headroom = Math.max(0, measuredPostZeroMarginMs - minSafePostZeroFloorMs);
        advanceMs = headroom >= 1.0 ? Math.max(1, Math.round(headroom * 0.55)) : 0;
      } else if (usableSquadMarginMs !== null) {
        const inferredHeadroom = Math.max(0, usableSquadMarginMs - minSafePostZeroFloorMs);
        advanceMs =
          inferredHeadroom >= 1.5
            ? Math.min(8, Math.max(2, Math.round(inferredHeadroom * 0.35)))
            : 2;
      } else if (currTimer < maxSafePreZeroCap) {
        advanceMs = Math.max(2, Math.round((maxSafePreZeroCap - currTimer) * 0.45));
      } else {
        advanceMs = Math.max(2, Math.round(2 + Math.min(4, liveTemporalJitter * 0.5)));
      }
      advanceMs = Math.min(maxAdvanceStepMs, advanceMs);
      recTimer = Math.min(effectiveMaxSafeCap, currTimer + advanceMs);
      reasons.push(
        recTimer > currTimer
          ? `${outcome === 'win' ? 'Menang bersih' : 'Duel imbang'} bebas reject pada TIMER KICKALL ${currTimer} ms${
              measuredPostZeroMarginMs !== null ? ` (tiba +${measuredPostZeroMarginMs} ms stlh 0ms)` : ''
            }; rapatkan sedikit ${currTimer}→${recTimer} ms (${netDiagText}) agar tembakan tiba lebih cepat sesudah 0ms & tetap aman.`
          : `TIMER KICKALL ${currTimer} ms sudah di batas tercepat paling aman (${
              measuredPostZeroMarginMs !== null ? `tiba +${measuredPostZeroMarginMs} ms stlh 0ms · ` : ''
            }${netDiagText}).`
      );
    } else {
      // Sesi idle / countdown tanpa hasil win/loss penuh
      let advanceMs = 0;
      if (measuredPostZeroMarginMs !== null) {
        const headroom = Math.max(0, measuredPostZeroMarginMs - minSafePostZeroFloorMs);
        advanceMs = headroom >= 1.2 ? Math.max(1, Math.round(headroom * 0.45)) : 0;
      } else if (totalVotesSent > 0) {
        advanceMs = Math.max(2, Math.round(2 + Math.min(3, liveTemporalJitter * 0.4)));
      } else if (currTimer < maxSafePreZeroCap) {
        advanceMs = Math.max(1, Math.round((maxSafePreZeroCap - currTimer) * 0.4));
      }
      advanceMs = Math.min(maxAdvanceStepMs, advanceMs);
      recTimer = Math.min(effectiveMaxSafeCap, currTimer + advanceMs);
      reasons.push(
        recTimer > currTimer
          ? `Kalibrasi aman dari set ${currTimer}→${recTimer} ms (${netDiagText}) agar kick tiba lebih cepat sesudah 0ms dan bebas reject.`
          : `TIMER KICKALL ${currTimer} ms dipertahankan (${netDiagText}); jalankan 1 duel lagi untuk kalibrasi tembakan lanjutan.`
      );
    }

    recTimer = Math.max(MIN_RECOMMENDED_TIMER_KICKALL_MS, Math.round(recTimer));

    const usesPhysicalRttAnchor =
      measuredPostZeroMarginMs === null &&
      (currTimer === 0 ||
        currTimer <= safeMinOneWayMs + localDispatchOverheadMs - minSafePostZeroFloorMs);

    const baselineArrivalAtCurrMs =
      measuredPostZeroMarginMs !== null
        ? measuredPostZeroMarginMs
        : usesPhysicalRttAnchor
          ? safeMinOneWayMs - currTimer + localDispatchOverheadMs
          : usableSquadMarginMs !== null
            ? usableSquadMarginMs
            : Math.max(
                desiredPostZeroBufferMs + 2,
                minSafePostZeroFloorMs +
                  (recTimer > currTimer ? recTimer - currTimer : 0) +
                  3
              );

    const calcExpectedArrival = (timerMs: number): number => {
      if (measuredPostZeroMarginMs !== null || usesPhysicalRttAnchor) {
        return this.roundTenths(Math.max(0.5, baselineArrivalAtCurrMs + (currTimer - timerMs)));
      }
      return this.roundTenths(
        Math.max(minSafePostZeroFloorMs, baselineArrivalAtCurrMs + (currTimer - timerMs))
      );
    };

    const usedExpectedPostZeroArrivalMs =
      session.kickAllTriggeredAtMs !== null
        ? measuredPostZeroMarginMs !== null
          ? this.roundTenths(measuredPostZeroMarginMs)
          : this.roundTenths(Math.max(0.5, baselineArrivalAtCurrMs))
        : null;
    const expectedPostZeroArrivalMs = calcExpectedArrival(recTimer);

    if (totalVotesSent === 0 && session.kickAllTriggeredAtMs !== null) {
      reasons.push('Belum ada vote terkirim pada duel terakhir, pastikan socket dalam status READY.');
    }

    let headline = 'Belum ada duel selesai';
    if (outcome === 'win') {
      headline = `MENANG (${enemyCount} musuh kicked · ${squadCount} skuad kicked)`;
    } else if (outcome === 'loss') {
      headline = `KALAH (${squadCount} skuad kicked · ${enemyCount} musuh kicked)`;
    } else if (outcome === 'draw') {
      headline = `IMBANG (${enemyCount} musuh · ${squadCount} skuad kicked)`;
    } else if (session.kickAllTriggeredAtMs !== null || session.countdownStartedAtMs !== null) {
      headline = `SESI TERCATAT (${enemyCount} musuh · ${squadCount} skuad kicked)`;
    }

    return {
      delaySocketMs: isRotary ? recSock : currSockRotary,
      delaySocketWingchunMs: isRotary ? currSockWingchun : recSock,
      delayTargetMs: isRotary ? recTarget : currTarget,
      delayWingchunMs: currWingchun,
      timerKickAllMs: recTimer,
      expectedPostZeroArrivalMs,
      usedExpectedPostZeroArrivalMs,
      temporalOneWayJitterMs: liveTemporalJitter,
      wakeupLagMs,
      serverClockSynced,
      outcome,
      headline,
      reasons,
      avgRttMs,
      maxRttMs,
      minRttMs,
      rttJitterMs,
      countdownDriftMs,
      firstSquadKickedOffsetMs: firstSquadOffset,
      firstEnemyKickedOffsetMs: firstEnemyOffset,
      firstKickGapMs,
      avgEnemyKickIntervalMs,
      avgSquadKickIntervalMs,
      avgEnemyVsSquadLeadMs,
      loopsExecuted,
      totalLoopsConfigured,
      kickLimitUsed,
      effectiveWindowMs,
      firstBurstVotes,
      firstBurstLoops,
      estimatedLoop1Ms,
      usedEstimatedLoop1Ms,
      sustainableDelaySocketMs,
      estKicksPerSec,
      estKicksPer500ms: estKicksPerSec,
      rateLimitWaitsCount,
      rateLimitTotalWaitMs,
      rateLimitRejections,
      kickMethod,
      socketDelayApply: socketApplyEvery,
      targetDelayApply: targetApplyEvery,
    };
  }

  private buildLastDuelAnalysisSnapshot(): DuelAnalysisReport | null {
    const s = this.activeDuelSession;
    if (!s) {
      this.cachedDuelAnalysisKey = '';
      this.cachedDuelAnalysisReport = null;
      return null;
    }

    const totalVotesSent =
      s.totalVotesSentSnapshot !== null
        ? s.totalVotesSentSnapshot
        : Math.max(0, this.duelStats.totalVotesSent - s.baseVotesSent);
    const jobsSucceeded =
      s.jobsSucceededSnapshot !== null
        ? s.jobsSucceededSnapshot
        : Math.max(0, this.duelStats.jobsSucceeded - s.baseJobsSucceeded);
    const jobsFailed =
      s.jobsFailedSnapshot !== null
        ? s.jobsFailedSnapshot
        : Math.max(0, this.duelStats.jobsFailed - s.baseJobsFailed);

    let botRttSig = '';
    for (const b of this.bots.values()) {
      botRttSig += `${b.id}:${b.status}:${b.latencyMs ?? '-'}:${b.joinedRooms.size}:${b.kickedFromRooms.size}|`;
    }
    const squadSig = s.squadKicked
      .map((e) => `${e.username.toLowerCase()}@${e.kickedAtMs}`)
      .sort()
      .join(',');
    const enemySig = s.enemyKicked
      .map((e) => `${e.username.toLowerCase()}@${e.kickedAtMs}`)
      .sort()
      .join(',');

    const cacheKey = [
      s.sessionId,
      s.room,
      s.endedAtMs ?? '',
      s.countdownStartedAtMs ?? '',
      s.countdownEndsAtMs ?? '',
      s.kickAllTriggeredAtMs ?? '',
      s.countdownTriggeredAtRemainingMs ?? '',
      s.countdownAccumulatedDelayMs,
      s.loopsExecuted,
      s.squadTotal,
      s.enemyTotal,
      squadSig,
      enemySig,
      s.rateLimitWaitsCount,
      s.rateLimitTotalWaitMs,
      s.rateLimitRejections,
      s.rttSamplesMs.length,
      totalVotesSent,
      jobsSucceeded,
      jobsFailed,
      this.serverClockOffsetMs ?? '',
      this.lastObservedWakeupLagMs ?? '',
      this.duelConfig.kickMethod ?? '',
      this.duelConfig.delaySocketMs,
      this.duelConfig.delaySocketWingchunMs ?? 10,
      this.duelConfig.delayTargetMs,
      this.duelConfig.delayWingchunMs ?? 2000,
      this.duelConfig.timerKickAllMs,
      this.duelConfig.kickLimit,
      this.duelConfig.socketDelayApply,
      this.duelConfig.targetDelayApply,
      botRttSig,
    ].join('#');

    if (cacheKey === this.cachedDuelAnalysisKey && this.cachedDuelAnalysisReport) {
      return this.cachedDuelAnalysisReport;
    }

    const dedupeByUser = (
      events: Array<DuelKickTimelineEvent & { perfMs?: number }>
    ): Array<DuelKickTimelineEvent & { perfMs?: number }> => {
      const byUser = new Map<string, DuelKickTimelineEvent & { perfMs?: number }>();
      for (const ev of events) {
        const key = ev.username.trim().toLowerCase();
        if (!key) continue;
        const prev = byUser.get(key);
        if (
          !prev ||
          ev.kickedAtMs < prev.kickedAtMs ||
          (ev.kickedAtMs === prev.kickedAtMs &&
            (ev.perfMs ?? Infinity) < (prev.perfMs ?? Infinity))
        ) {
          byUser.set(key, ev);
        }
      }
      return Array.from(byUser.values());
    };

    const uniqueSquadRaw = dedupeByUser(s.squadKicked);
    const uniqueEnemyRaw = dedupeByUser(s.enemyKicked);

    const { zeroPerfMs, zeroWallMs } = this.resolveDuelZeroAnchor(s, [
      ...uniqueSquadRaw,
      ...uniqueEnemyRaw,
    ]);

    const normalizeEvents = (events: Array<DuelKickTimelineEvent & { perfMs?: number }>): DuelKickTimelineEvent[] =>
      events
        .map(({ perfMs, ...ev }) => ({
          ...ev,
          deltaFromCountdownStartMs:
            perfMs !== undefined && s.countdownStartedAtPerfMs !== null
              ? this.roundTenths(perfMs - s.countdownStartedAtPerfMs)
              : s.countdownStartedAtMs !== null
                ? ev.kickedAtMs - s.countdownStartedAtMs
                : ev.deltaFromCountdownStartMs,
          deltaFromCountdownEndMs:
            perfMs !== undefined && s.countdownEndsAtPerfMs !== null
              ? this.roundTenths(perfMs - s.countdownEndsAtPerfMs)
              : s.countdownEndsAtMs !== null
                ? ev.kickedAtMs - s.countdownEndsAtMs
                : ev.deltaFromCountdownEndMs,
          deltaFromKickAllStartMs:
            perfMs !== undefined && s.kickAllTriggeredAtPerfMs !== null
              ? this.roundTenths(perfMs - s.kickAllTriggeredAtPerfMs)
              : s.kickAllTriggeredAtMs !== null
                ? ev.kickedAtMs - s.kickAllTriggeredAtMs
                : ev.deltaFromKickAllStartMs,
          deltaFromDuelZeroMs:
            perfMs !== undefined && zeroPerfMs !== null
              ? this.roundTenths(perfMs - zeroPerfMs)
              : zeroWallMs !== null
                ? ev.kickedAtMs - zeroWallMs
                : 0,
        }))
        .sort((a, b) => a.kickedAtMs - b.kickedAtMs);

    const squadKicked = normalizeEvents(uniqueSquadRaw);
    const enemyKicked = normalizeEvents(uniqueEnemyRaw);
    const squadTotal = Math.max(s.squadTotal, squadKicked.length);
    const enemyTotal = Math.max(s.enemyTotal, enemyKicked.length);

    const recommendation = this.buildDuelRecommendation(
      { ...s, squadTotal, enemyTotal, squadKicked, enemyKicked },
      totalVotesSent,
      jobsSucceeded,
      jobsFailed
    );

    const report: DuelAnalysisReport = {
      sessionId: s.sessionId,
      room: s.room,
      startedAtMs: s.startedAtMs,
      startedAtIso: new Date(s.startedAtMs).toISOString(),
      endedAtMs: s.endedAtMs,
      countdownStartedAtMs: s.countdownStartedAtMs,
      countdownEndsAtMs: s.countdownEndsAtMs,
      kickAllTriggeredAtMs: s.kickAllTriggeredAtMs,
      duelZeroAtMs: zeroWallMs,
      countdownTriggeredAtRemainingMs: s.countdownTriggeredAtRemainingMs,
      countdownAccumulatedDelayMs: s.countdownAccumulatedDelayMs,
      usedConfig: { ...s.usedConfig },
      loopsExecuted: recommendation.loopsExecuted,
      squadTotal,
      enemyTotal,
      totalVotesSent,
      jobsSucceeded,
      jobsFailed,
      squadKicked,
      enemyKicked,
      recommendation,
    };

    this.cachedDuelAnalysisKey = cacheKey;
    this.cachedDuelAnalysisReport = report;
    return report;
  }

  private createInternalBot(
    username: string,
    password: string,
    role: BotRole,
    slotIndex: number | null
  ): InternalBotSession {
    return {
      id: crypto.randomUUID(),
      slotIndex,
      role,
      username: username.trim(),
      password,
      status: 'disconnected',
      developerId: null,
      permissions: [],
      wallet: null,
      expiresAt: null,
      joinedRooms: new Set<string>(),
      kickedFromRooms: new Set<string>(),
      manualLeaveRooms: new Set<string>(),
      lastError: null,
      lastPingAt: null,
      lastPongAt: null,
      lastPingSentMs: null,
      lastPingSentPerfMs: null,
      latencyMs: null,
      latencyExactMs: null,
      recentRttSamplesMs: [],
      autoRejoin: false,
      votesSent: 0,
      jobsCompleted: 0,
      jobsFailed: 0,
      connectedAt: null,
      socket: null,
      pingTimer: null,
      walletRequestTimestamps: [],
      kickTimestamps: [],
      kickCooldownUntilPerfMs: 0,
      kickRejectStreak: 0,
      lastKickRejectAtPerfMs: 0,
      adaptiveKickLimitCap: null,
      adaptiveExtraWindowMs: 0,
      lastRateLimitPenaltyAtPerfMs: 0,
      firstKickSentAtPerfMs: 0,
      rateLimitHoldUntilPerfMs: 0,
      kickSuspendedUntilPerfMs: 0,
      lastLiveJobPollAtPerfMs: 0,
      manualDisconnect: false,
    };
  }

  public syncTroopSlotsAndLogin(
    slots: Array<{ slotIndex: number; username: string; password: string }>,
    connectNow = true
  ): BotPublicState[] {
    const incomingSlotSet = new Set<number>();
    const activeResults: BotPublicState[] = [];

    for (const s of slots.slice(0, 10)) {
      const u = s.username.trim();
      const p = s.password;
      if (!u || !p) continue;
      incomingSlotSet.add(s.slotIndex);

      let existing = Array.from(this.bots.values()).find((b) => b.slotIndex === s.slotIndex);
      if (!existing) {
        existing = Array.from(this.bots.values()).find(
          (b) => b.username.toLowerCase() === u.toLowerCase()
        );
      }

      if (existing) {
        const userChanged = existing.username.toLowerCase() !== u.toLowerCase();
        existing.slotIndex = s.slotIndex;
        existing.username = u;
        existing.password = p;
        if (userChanged && existing.socket) {
          this.cleanupSocket(existing, true);
          existing.status = 'disconnected';
        }
        if (connectNow && existing.status !== 'ready' && existing.status !== 'connecting' && existing.status !== 'authenticating') {
          this.connectSession(existing);
        } else if (connectNow && userChanged) {
          this.connectSession(existing);
        }
        activeResults.push(this.toPublicBot(existing));
      } else {
        const created = this.createInternalBot(u, p, 'troop', s.slotIndex);
        this.bots.set(created.id, created);
        this.addLog('system', created, 'bot.added', {
          slot: s.slotIndex,
          message: `Akun slot #${s.slotIndex} (${u}) ditambahkan`,
        });
        if (connectNow) {
          this.connectSession(created);
        }
        activeResults.push(this.toPublicBot(created));
      }
    }

    // Remove bots whose slots were cleared
    for (const [id, bot] of Array.from(this.bots.entries())) {
      if (bot.slotIndex !== null && !incomingSlotSet.has(bot.slotIndex)) {
        this.disconnectSession(bot);
        this.bots.delete(id);
      }
    }

    this.scheduleBroadcast();
    return activeResults;
  }

  public addBot(
    username: string,
    password: string,
    connectNow = true,
    slotIndex: number | null = null
  ): BotPublicState {
    const cleanUser = username.trim();
    if (!cleanUser || !password) {
      throw new Error('Username dan password wajib diisi.');
    }
    for (const existing of this.bots.values()) {
      if (existing.username.toLowerCase() === cleanUser.toLowerCase()) {
        existing.password = password;
        if (slotIndex !== null) existing.slotIndex = slotIndex;
        if (connectNow) {
          this.connectSession(existing);
        }
        this.scheduleBroadcast();
        return this.toPublicBot(existing);
      }
    }

    const nextSlot =
      slotIndex ??
      Math.max(0, ...Array.from(this.bots.values()).map((b) => b.slotIndex ?? 0)) + 1;
    const bot = this.createInternalBot(cleanUser, password, 'troop', nextSlot);
    this.bots.set(bot.id, bot);
    this.addLog('system', bot, 'bot.added', { message: `Akun ${cleanUser} ditambahkan ke skuad` });

    if (connectNow) {
      this.connectSession(bot);
    }
    this.scheduleBroadcast();
    return this.toPublicBot(bot);
  }

  public removeBot(botId: string): void {
    const bot = this.bots.get(botId);
    if (!bot) return;
    this.disconnectSession(bot);
    this.bots.delete(botId);
    this.addLog('system', bot, 'bot.removed', { message: `Akun ${bot.username} dihapus dari skuad` });
    this.scheduleBroadcast();
  }

  private clearBankTimers(): void {
    if (this.bankReconnectTimer) {
      clearTimeout(this.bankReconnectTimer);
      this.bankReconnectTimer = null;
    }
    if (this.bankRetryTimer) {
      clearTimeout(this.bankRetryTimer);
      this.bankRetryTimer = null;
    }
  }

  public loginBank(username: string, password: string): BotPublicState {
    const cleanUser = username.trim();
    if (!cleanUser || !password) {
      throw new Error('Username dan password bank wajib diisi.');
    }

    const activeTroopConflict = Array.from(this.bots.values()).find(
      (b) =>
        b.username.toLowerCase() === cleanUser.toLowerCase() &&
        (b.status === 'ready' || b.status === 'connecting' || b.status === 'authenticating')
    );
    if (activeTroopConflict) {
      throw new Error(
        `Akun ${cleanUser} sedang aktif di SKUAD (tab SETTING). Gunakan akun bank lain atau disconnect dulu dari SKUAD.`
      );
    }

    this.clearBankTimers();
    this.bankSessionActiveRetries = 0;

    // If bank is already ready/connecting with same account, reuse cleanly instead of colliding sockets
    if (
      this.bankBot &&
      this.bankBot.username.toLowerCase() === cleanUser.toLowerCase() &&
      this.bankBot.password === password &&
      (this.bankBot.status === 'ready' ||
        this.bankBot.status === 'connecting' ||
        this.bankBot.status === 'authenticating')
    ) {
      this.scheduleBroadcast();
      return this.toPublicBot(this.bankBot);
    }

    const hadActivePrev =
      this.bankBot !== null &&
      this.bankBot.socket !== null &&
      this.bankBot.socket.readyState !== SOCKET_CLOSED;

    if (this.bankBot) {
      this.disconnectSession(this.bankBot, true);
    }

    const bank = this.createInternalBot(cleanUser, password, 'bank', null);
    this.bankBot = bank;
    this.addLog('system', bank, 'bank.added', { message: `Akun bank ${cleanUser} disiapkan` });

    if (hadActivePrev) {
      // Wait briefly so Mig33 server finishes releasing previous WebSocket session
      bank.status = 'connecting';
      bank.lastError = null;
      this.bankReconnectTimer = setTimeout(() => {
        this.bankReconnectTimer = null;
        if (this.bankBot?.id === bank.id && !bank.manualDisconnect) {
          this.connectSession(bank);
        }
      }, 450);
    } else {
      this.connectSession(bank);
    }

    this.scheduleBroadcast();
    return this.toPublicBot(bank);
  }

  public logoutBank(): void {
    this.clearBankTimers();
    this.bankSessionActiveRetries = 0;
    if (!this.bankBot) return;
    this.disconnectSession(this.bankBot);
    this.bankBot = null;
    this.scheduleBroadcast();
  }

  public connectBot(botId: string): void {
    const bot = this.bots.get(botId) ?? (this.bankBot?.id === botId ? this.bankBot : undefined);
    if (!bot) throw new Error('Bot tidak ditemukan.');
    this.connectSession(bot);
  }

  public disconnectBot(botId: string): void {
    const bot = this.bots.get(botId) ?? (this.bankBot?.id === botId ? this.bankBot : undefined);
    if (!bot) return;
    this.disconnectSession(bot);
    if (bot.role === 'troop') {
      bot.votesSent = 0;
      bot.jobsCompleted = 0;
      bot.jobsFailed = 0;
      const anyTroopOnline = Array.from(this.bots.values()).some(
        (b) => b.status === 'ready' || b.status === 'connecting' || b.status === 'authenticating'
      );
      if (!anyTroopOnline) {
        this.stopKickAll(false);
        this.duelRun.sent = 0;
        this.duelRun.currentLoop = 0;
        this.duelRun.totalLoops = 0;
        this.duelRun.startedAt = null;
        this.duelConfig.targets = [];
        this.kickedTargets.clear();
        this.participantsByRoom.clear();
        this.pendingAutoTargetRooms.clear();
        this.clearPreviousDuelArtifacts(true);
        this.resetStats();
        this.broadcastNow();
      }
    }
  }

  private connectSession(bot: InternalBotSession): void {
    this.cleanupSocket(bot, true);
    bot.manualDisconnect = false;
    bot.status = 'connecting';
    bot.lastError = null;
    this.scheduleBroadcast();

    const ws = this.socketFactory(MIG33_WS_URL);
    bot.socket = ws;

    ws.on('open', () => {
      if (bot.socket !== ws) return;
      bot.status = 'authenticating';
      this.addLog('system', bot, 'ws.open', { url: MIG33_WS_URL, role: bot.role });
      this.scheduleBroadcast();
    });

    ws.on('message', (rawData) => {
      if (bot.socket !== ws) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(rawData.toString()) as Record<string, unknown>;
      } catch {
        this.addLog('recv', bot, 'raw.text', { text: rawData.toString() });
        return;
      }
      this.handleInboundFrame(bot, msg);
    });

    ws.on('error', (err) => {
      if (bot.socket !== ws) return;
      bot.status = 'error';
      bot.lastError = err.message || 'Koneksi WebSocket gagal';
      if (
        this.activeDuelSession &&
        (this.duelRun.running ||
          (this.activeDuelSession.kickAllTriggeredAtMs !== null &&
            Date.now() - this.activeDuelSession.kickAllTriggeredAtMs < 20_000))
      ) {
        this.activeDuelSession.rateLimitRejections += 1;
      }
      this.addLog('system', bot, 'ws.error', { message: bot.lastError });
      this.failPendingFlatForSender(bot.id, bot.lastError);
      this.scheduleBroadcast();
    });

    ws.on('close', (code, reasonBuf) => {
      if (bot.socket !== ws) return;
      const reason = reasonBuf?.toString() || '';
      if (
        !bot.manualDisconnect &&
        this.activeDuelSession &&
        (this.duelRun.running ||
          (this.activeDuelSession.kickAllTriggeredAtMs !== null &&
            Date.now() - this.activeDuelSession.kickAllTriggeredAtMs < 20_000))
      ) {
        this.activeDuelSession.rateLimitRejections += 1;
      }
      if (reason && /(?:suspend|banned|flood|rate|limit|too.?many)/i.test(reason)) {
        this.handleKickRateOrSuspendFeedback(bot, reason);
      }
      if (bot.pingTimer) {
        clearInterval(bot.pingTimer);
        bot.pingTimer = null;
      }
      bot.socket = null;
      bot.latencyMs = null;
      bot.latencyExactMs = null;
      bot.recentRttSamplesMs = [];
      bot.lastPingSentMs = null;
      bot.lastPingSentPerfMs = null;
      bot.joinedRooms.clear();
      bot.kickedFromRooms.clear();
      this.clearBotRejectCooldown(bot.id);

      if (bot.status !== 'replaced' && bot.status !== 'error') {
        bot.status = 'disconnected';
      }
      this.addLog('system', bot, 'ws.close', {
        code,
        reason: reason || (bot.manualDisconnect ? 'manual_disconnect' : 'closed'),
      });
      this.failPendingFlatForSender(bot.id, reason || 'Koneksi terputus saat transfer');
      this.scheduleBroadcast();
    });
  }

  private clearAllJobPollTimers(): void {
    for (const timer of this.jobPollTimers) {
      clearTimeout(timer);
    }
    this.jobPollTimers.clear();
  }

  private clearPreviousDuelArtifacts(clearLogs = false): void {
    this.clearAllJobPollTimers();
    this.jobs.clear();
    this.jobOrder = [];
    this.pendingKickMeta.clear();
    this.pendingMsgMeta.clear();
    this.recentTargetsKickedCheck.clear();
    const bankRoomsLower = new Set(
      this.bankBot
        ? Array.from(this.bankBot.joinedRooms).map((r) => r.trim().toLowerCase())
        : []
    );
    if (bankRoomsLower.size > 0) {
      this.roomEvents = this.roomEvents.filter((ev) =>
        bankRoomsLower.has(ev.room.trim().toLowerCase())
      );
      const keptIds = new Set(this.roomEvents.map((ev) => ev.id));
      for (const id of Array.from(this.pendingChatEchoIds)) {
        if (!keptIds.has(id)) this.pendingChatEchoIds.delete(id);
      }
    } else {
      this.roomEvents = [];
      this.pendingChatEchoIds.clear();
    }
    this.resetSuicideState(this.duelConfig.arenaRoom);
    if (clearLogs) {
      this.logs = [];
    }
  }

  private disconnectSession(bot: InternalBotSession, silent = false): void {
    bot.manualDisconnect = true;
    this.cleanupSocket(bot, silent);
    bot.status = 'disconnected';
    bot.joinedRooms.clear();
    this.failPendingFlatForSender(bot.id, 'Koneksi diputus');
    if (!silent) {
      this.scheduleBroadcast();
    }
  }

  public connectAll(): void {
    for (const bot of this.bots.values()) {
      if (bot.status === 'disconnected' || bot.status === 'error' || bot.status === 'replaced') {
        this.connectSession(bot);
      }
    }
  }

  private clearParticipantsFetchState(roomLower?: string): void {
    if (roomLower !== undefined) {
      const state = this.participantsFetchState.get(roomLower);
      if (state) {
        if (state.timer) clearTimeout(state.timer);
        if (state.secondaryTimer) clearTimeout(state.secondaryTimer);
        this.participantsFetchState.delete(roomLower);
      }
      return;
    }
    for (const state of this.participantsFetchState.values()) {
      if (state.timer) clearTimeout(state.timer);
      if (state.secondaryTimer) clearTimeout(state.secondaryTimer);
    }
    this.participantsFetchState.clear();
  }

  public getSquadSocketSummary(): {
    readyCount: number;
    connectingCount: number;
    totalBots: number;
    readyUsernames: string[];
    bankBotActive: boolean;
    bankUsername: string | null;
  } {
    let readyCount = 0;
    let connectingCount = 0;
    const readyUsernames: string[] = [];
    for (const bot of this.bots.values()) {
      if (bot.status === 'ready') {
        readyCount += 1;
        readyUsernames.push(bot.username);
      } else if (bot.status === 'connecting' || bot.status === 'authenticating') {
        connectingCount += 1;
      }
    }
    return {
      readyCount,
      connectingCount,
      totalBots: this.bots.size,
      readyUsernames,
      bankBotActive: Boolean(this.bankBot),
      bankUsername: this.bankBot ? this.bankBot.username : null,
    };
  }

  public clearSquadWebSockets(reason = 'Seluruh WebSocket squad & bank di-logout oleh admin.'): number {
    const clearedBots = this.bots.size + (this.bankBot ? 1 : 0);
    this.finalizeActiveDuelSession();
    this.stopKickAll(false);
    this.clearKickCountdownTimers();
    this.clearParticipantsFetchState();
    this.countdownEndsAtPerfMs = 0;
    this.countdownAnchorPerfMs = 0;
    this.countdownAnchorWallMs = 0;
    this.countdownAccumulatedDelayMs = 0;
    this.lastTriggeredCountdownEndsAtMs = 0;
    this.kickCountdownHasExplicitMs = false;
    this.kickCountdown = {
      active: false,
      room: '',
      durationMs: 0,
      startedAtMs: 0,
      endsAtMs: 0,
      remainingMs: null,
      statusMessage: '',
      kickTriggered: false,
      serverSynced: this.serverClockOffsetMs !== null,
      serverClockOffsetMs: this.serverClockOffsetMs ?? 0,
      accumulatedDelayMs: 0,
      snapshotSentAtMs: Date.now(),
    };
    for (const bot of this.bots.values()) {
      try {
        this.disconnectSession(bot, true);
      } catch {
        bot.socket = null;
        bot.status = 'disconnected';
        bot.joinedRooms.clear();
        bot.kickedFromRooms.clear();
      }
      bot.votesSent = 0;
      bot.jobsCompleted = 0;
      bot.jobsFailed = 0;
    }
    this.bots.clear();
    if (this.bankBot) {
      try {
        this.disconnectSession(this.bankBot, true);
      } catch {
        // ignore
      }
      this.bankBot = null;
    }
    this.duelRun.sent = 0;
    this.duelRun.currentLoop = 0;
    this.duelRun.totalLoops = 0;
    this.duelRun.startedAt = null;
    this.kickedTargets.clear();
    this.participantsByRoom.clear();
    this.pendingAutoTargetRooms.clear();
    this.clearPreviousDuelArtifacts(true);
    if (clearedBots > 0) {
      this.addLog('system', { id: 'admin-clear', username: 'admin' }, 'squad.cleared', {
        message: reason,
      });
    }
    this.broadcastNow();
    return clearedBots;
  }

  public disconnectAll(): void {
    this.finalizeActiveDuelSession();
    this.stopKickAll(false);
    this.clearKickCountdownTimers();
    this.clearParticipantsFetchState();
    this.countdownEndsAtPerfMs = 0;
    this.countdownAnchorPerfMs = 0;
    this.countdownAnchorWallMs = 0;
    this.countdownAccumulatedDelayMs = 0;
    this.lastTriggeredCountdownEndsAtMs = 0;
    this.kickCountdownHasExplicitMs = false;
    this.kickCountdown = {
      active: false,
      room: '',
      durationMs: 0,
      startedAtMs: 0,
      endsAtMs: 0,
      remainingMs: null,
      statusMessage: '',
      kickTriggered: false,
      serverSynced: this.serverClockOffsetMs !== null,
      serverClockOffsetMs: this.serverClockOffsetMs ?? 0,
      accumulatedDelayMs: 0,
      snapshotSentAtMs: Date.now(),
    };
    for (const bot of this.bots.values()) {
      try {
        this.disconnectSession(bot, true);
      } catch {
        bot.socket = null;
        bot.status = 'disconnected';
        bot.joinedRooms.clear();
        bot.kickedFromRooms.clear();
      }
      bot.votesSent = 0;
      bot.jobsCompleted = 0;
      bot.jobsFailed = 0;
    }
    this.bots.clear();
    if (this.bankBot) {
      try {
        this.disconnectSession(this.bankBot, true);
      } catch {
        // ignore
      }
      this.bankBot = null;
    }
    this.duelRun.sent = 0;
    this.duelRun.currentLoop = 0;
    this.duelRun.totalLoops = 0;
    this.duelRun.startedAt = null;
    this.duelConfig.targets = [];
    this.kickedTargets.clear();
    this.participantsByRoom.clear();
    this.pendingAutoTargetRooms.clear();
    this.clearPreviousDuelArtifacts(true);
    this.duelStats = {
      totalVotesSent: 0,
      jobsSucceeded: 0,
      jobsFailed: 0,
      targetsKickedObserved: 0,
      squadRejoins: 0,
    };
    this.broadcastNow();
  }

  private cleanupSocket(bot: InternalBotSession, silent: boolean): void {
    if (bot.pingTimer) {
      clearInterval(bot.pingTimer);
      bot.pingTimer = null;
    }
    bot.latencyMs = null;
    bot.latencyExactMs = null;
    bot.recentRttSamplesMs = [];
    bot.lastPingSentMs = null;
    bot.lastPingSentPerfMs = null;
    bot.joinedRooms.clear();
    bot.kickedFromRooms.clear();
    bot.kickTimestamps = [];
    bot.walletRequestTimestamps = [];
    bot.adaptiveKickLimitCap = null;
    bot.adaptiveExtraWindowMs = 0;
    bot.rateLimitHoldUntilPerfMs = 0;
    bot.kickSuspendedUntilPerfMs = 0;
    bot.lastLiveJobPollAtPerfMs = 0;
    this.clearBotRejectCooldown(bot.id);
    if (bot.socket) {
      const oldWs = bot.socket;
      bot.socket = null;
      try {
        oldWs.removeAllListeners?.();
        if (oldWs.readyState === SOCKET_OPEN) {
          oldWs.close();
          setTimeout(() => {
            try {
              if (oldWs.readyState !== SOCKET_CLOSED) (oldWs.terminate ? oldWs.terminate() : oldWs.close());
            } catch {
              // ignore
            }
          }, 150);
        } else {
          (oldWs.terminate ? oldWs.terminate() : oldWs.close());
        }
      } catch {
        try {
          (oldWs.terminate ? oldWs.terminate() : oldWs.close());
        } catch {
          // ignore close errors
        }
      }
      if (!silent) {
        this.addLog('system', bot, 'ws.disconnected', { message: 'Koneksi diputus oleh operator' });
      }
    }
  }

  private sendPing(bot: InternalBotSession, logFrame = false): boolean {
    if (!bot.socket || bot.socket.readyState !== SOCKET_OPEN || bot.status !== 'ready') {
      return false;
    }
    bot.lastPingAt = nowIso();
    bot.lastPingSentMs = Date.now();
    bot.lastPingSentPerfMs = getPerfNow();
    bot.socket.send(JSON.stringify({ type: 'ping' }));
    if (logFrame) {
      this.addLog('send', bot, 'ping', { type: 'ping' });
    }
    return true;
  }

  public pingBot(botId: string): void {
    const bot = this.bots.get(botId) ?? (this.bankBot?.id === botId ? this.bankBot : undefined);
    if (!bot || bot.status !== 'ready') {
      throw new Error('Socket belum berstatus session.ready.');
    }
    this.sendPing(bot, true);
    this.scheduleBroadcast();
  }

  public pingAll(): number {
    let count = 0;
    for (const bot of this.bots.values()) {
      if (bot.status === 'ready' && this.sendPing(bot, true)) {
        count += 1;
      }
    }
    if (this.bankBot && this.bankBot.status === 'ready' && this.sendPing(this.bankBot, true)) {
      count += 1;
    }
    this.scheduleBroadcast();
    return count;
  }

  private sendFrame(bot: InternalBotSession, payload: Record<string, unknown>): boolean {
    if (!bot.socket || bot.socket.readyState !== SOCKET_OPEN) {
      return false;
    }
    const frameType = typeof payload.type === 'string' ? payload.type : 'unknown';
    bot.socket.send(JSON.stringify(payload));
    if (frameType !== 'ping' && frameType !== 'job.get') {
      this.addLog('send', bot, frameType, payload);
    }
    return true;
  }

  private getReliableOneWayNetMs(bot: InternalBotSession): number {
    const rawRtt = bot.latencyExactMs ?? bot.latencyMs;
    if (rawRtt === null || !Number.isFinite(rawRtt) || rawRtt <= 0) {
      return 0;
    }
    const rawOneWay = Math.round(rawRtt / 2);
    if (this.minObservedRttMs !== null && this.minObservedRttMs > 0) {
      const reasonableCeilingOneWay = Math.round(
        Math.max(this.minObservedRttMs * 1.5, this.minObservedRttMs + 120) / 2
      );
      return Math.max(0, Math.min(600, rawOneWay, Math.max(80, reasonableCeilingOneWay)));
    }
    return Math.max(0, Math.min(600, rawOneWay));
  }

  private recordServerTimeSample(
    serverTimeMs: number,
    oneWayLatencyMs = 0,
    rttMs?: number
  ): void {
    if (!Number.isFinite(serverTimeMs) || serverTimeMs < 1_577_836_800_000) return;
    const recvWallMs = Date.now();
    const boundedOneWay = Math.max(0, Math.min(600, oneWayLatencyMs));
    const estimatedServerNow = serverTimeMs + boundedOneWay;
    const sampleOffset = estimatedServerNow - recvWallMs;

    if (this.serverClockOffsetMs === null) {
      this.serverClockOffsetMs = Math.round(sampleOffset);
    } else {
      const isLowRtt =
        rttMs !== undefined &&
        (this.minObservedRttMs === null || rttMs <= this.minObservedRttMs * 1.25 + 15);
      const isHealthyRtt =
        rttMs === undefined ||
        this.minObservedRttMs === null ||
        rttMs <= Math.max(400, this.minObservedRttMs * 1.8 + 40);
      if (!isHealthyRtt) {
        return;
      }
      const weight = rttMs !== undefined ? (isLowRtt ? 0.55 : 0.2) : 0.15;
      if (Math.abs(sampleOffset - this.serverClockOffsetMs) > 2000 && isLowRtt) {
        this.serverClockOffsetMs = Math.round(sampleOffset);
      } else if (Math.abs(sampleOffset - this.serverClockOffsetMs) <= 2000) {
        this.serverClockOffsetMs = Math.round(
          this.serverClockOffsetMs * (1 - weight) + sampleOffset * weight
        );
      }
    }
  }

  private getEstimatedServerNowMs(wallNow = Date.now()): number {
    return wallNow + (this.serverClockOffsetMs ?? 0);
  }

  private getEffectiveCountdownRemainingMs(): number {
    if (!this.kickCountdown.active) return 0;
    const perfNow = getPerfNow();
    const wallNow = Date.now();
    let shiftedByWallDrift = false;
    if (this.countdownAnchorWallMs > 0 && this.countdownAnchorPerfMs > 0) {
      const expectedWall = this.countdownAnchorWallMs + (perfNow - this.countdownAnchorPerfMs);
      const wallDriftMs = wallNow - expectedWall;
      if (wallDriftMs > 200 && wallDriftMs < 600_000) {
        const fullDriftMs = Math.round(wallDriftMs);
        this.countdownEndsAtPerfMs -= fullDriftMs;
        this.countdownAnchorPerfMs = perfNow;
        this.countdownAnchorWallMs = wallNow;
        this.kickCountdown.endsAtMs = Math.max(
          wallNow,
          Math.round(wallNow + (this.countdownEndsAtPerfMs - perfNow))
        );
        if (fullDriftMs <= 2000) {
          this.countdownAccumulatedDelayMs += fullDriftMs;
        }
        shiftedByWallDrift = true;
      } else if (wallDriftMs < -200) {
        this.countdownAnchorPerfMs = perfNow;
        this.countdownAnchorWallMs = wallNow;
      }
    }
    if (shiftedByWallDrift && !this.reschedulingFromWallDrift) {
      this.reschedulingFromWallDrift = true;
      queueMicrotask(() => {
        try {
          if (this.kickCountdown.active) {
            this.rescheduleCountdownTimers();
          }
        } finally {
          this.reschedulingFromWallDrift = false;
        }
      });
    }
    return Math.max(0, Math.round(this.countdownEndsAtPerfMs - perfNow));
  }

  private getDesignatedCountdownDetectorBot(roomLower: string): InternalBotSession | null {
    const readyTroops = Array.from(this.bots.values())
      .filter((b) => b.role === 'troop' && b.status === 'ready')
      .sort((a, b) => (a.slotIndex ?? 999) - (b.slotIndex ?? 999) || a.id.localeCompare(b.id));
    if (readyTroops.length === 0) return null;

    if (roomLower) {
      const joinedInRoom = readyTroops.find((b) =>
        Array.from(b.joinedRooms).some((r) => r.trim().toLowerCase() === roomLower)
      );
      if (joinedInRoom) return joinedInRoom;

      const notKickedFromRoom = readyTroops.find((b) => !b.kickedFromRooms.has(roomLower));
      if (notKickedFromRoom) return notKickedFromRoom;
    }

    return readyTroops[0];
  }

  private isDesignatedCountdownDetector(bot: InternalBotSession, roomLower: string): boolean {
    if (bot.role !== 'troop' || bot.status !== 'ready') return false;
    const designated = this.getDesignatedCountdownDetectorBot(roomLower);
    return designated?.id === bot.id;
  }

  private handleInboundFrame(bot: InternalBotSession, msg: Record<string, unknown>): void {
    const recvPerfMs = getPerfNow();
    const recvWallMs = Date.now();
    const type = typeof msg.type === 'string' ? msg.type : 'unknown';
    const data = (msg.data && typeof msg.data === 'object' ? msg.data : {}) as Record<string, unknown>;

    if (type !== 'pong' && type !== 'job.get.result') {
      this.addLog('recv', bot, type, msg);
    }

    if (type === 'auth.required') {
      this.sendFrame(bot, {
        type: 'developer.login',
        username: bot.username,
        password: bot.password,
      });
      return;
    }

    if (type === 'session.ready') {
      const dev = (data.developer && typeof data.developer === 'object' ? data.developer : {}) as Record<
        string,
        unknown
      >;
      bot.status = 'ready';
      bot.lastError = null;
      if (bot.role === 'bank') {
        this.bankSessionActiveRetries = 0;
        this.clearBankTimers();
      }
      bot.developerId = typeof dev.developer_id === 'string' ? dev.developer_id : null;
      bot.username = typeof dev.username === 'string' ? dev.username : bot.username;
      bot.permissions = Array.isArray(dev.permissions)
        ? dev.permissions.filter((p): p is string => typeof p === 'string')
        : [];
      bot.wallet = extractWallet(data) || extractWallet(dev);
      bot.expiresAt = typeof data.expires_at === 'string' ? data.expires_at : null;
      bot.connectedAt = nowIso();

      const readyServerMs = extractFrameServerTimeMs(data, dev, msg);
      if (readyServerMs !== null) {
        this.recordServerTimeSample(readyServerMs, (bot.latencyMs ?? 0) / 2);
      }

      if (bot.pingTimer) clearInterval(bot.pingTimer);
      this.sendPing(bot);
      bot.pingTimer = setInterval(() => {
        this.sendPing(bot);
      }, PING_INTERVAL_MS);

      this.scheduleBroadcast();
      return;
    }

    if (type === 'pong') {
      const prevLatencyMs = bot.latencyMs;
      bot.lastPongAt = typeof data.time === 'string' ? data.time : nowIso();
      let rttMs: number | undefined;
      if (bot.lastPingSentPerfMs !== null) {
        rttMs = Math.max(0.2, recvPerfMs - bot.lastPingSentPerfMs);
        bot.latencyExactMs = rttMs;
        bot.latencyMs = Math.round(rttMs);
      } else if (bot.lastPingSentMs !== null) {
        rttMs = Math.max(1, recvWallMs - bot.lastPingSentMs);
        bot.latencyExactMs = rttMs;
        bot.latencyMs = Math.round(rttMs);
      }
      if (rttMs !== undefined && Number.isFinite(rttMs) && rttMs > 0) {
        const roundedRtt = Math.round(rttMs);
        const exactTenths = this.roundTenths(rttMs);
        bot.recentRttSamplesMs.push(exactTenths);
        if (bot.recentRttSamplesMs.length > 10) {
          bot.recentRttSamplesMs.shift();
        }
        this.recentRttSamples.push(roundedRtt);
        if (this.recentRttSamples.length > 24) {
          this.recentRttSamples.shift();
        }
        if (this.minObservedRttMs === null || rttMs < this.minObservedRttMs) {
          this.minObservedRttMs = roundedRtt;
        }
        if (this.maxObservedRttMs === null || rttMs > this.maxObservedRttMs) {
          this.maxObservedRttMs = roundedRtt;
        }
      }
      const pongServerMs = extractFrameServerTimeMs(data, msg);
      if (pongServerMs !== null) {
        this.recordServerTimeSample(pongServerMs, (rttMs ?? 0) / 2, rttMs);
      }
      this.handleCheckpointPong(bot, rttMs, pongServerMs);
      if (
        prevLatencyMs === null ||
        Math.abs((bot.latencyMs ?? 0) - prevLatencyMs) >= 2
      ) {
        this.scheduleBroadcast();
      }
      return;
    }

    if (type === 'session.replaced') {
      bot.status = 'replaced';
      bot.lastError =
        typeof data.message === 'string' ? `session.replaced: ${data.message}` : 'logged_in_elsewhere';
      if (bot.pingTimer) {
        clearInterval(bot.pingTimer);
        bot.pingTimer = null;
      }
      this.scheduleBroadcast();
      return;
    }

    if (type === 'error') {
      const errCode = typeof data.error === 'string' ? data.error : 'error';
      const errMsg = typeof data.message === 'string' ? data.message : errCode;
      bot.lastError = `${errCode}: ${errMsg}`;
      const combinedErr = `${errCode} ${errMsg}`;
      const isRateLimitErr =
        !/wallet/i.test(combinedErr) &&
        /(?:rate|limit|too.?many|throttle|cooldown|suspend|flood|slow.?down|429)/i.test(
          combinedErr
        );
      if (
        this.activeDuelSession &&
        (this.duelRun.running ||
          (this.activeDuelSession.kickAllTriggeredAtMs !== null &&
            Date.now() - this.activeDuelSession.kickAllTriggeredAtMs < 20_000)) &&
        (isRateLimitErr || /\bban\b/i.test(combinedErr))
      ) {
        this.activeDuelSession.rateLimitRejections += 1;
      }
      if (isRateLimitErr) {
        this.handleKickRateOrSuspendFeedback(bot, combinedErr);
      }
      const isSessionActiveErr =
        errCode === 'session_active' ||
        /already has an active websocket|session_active/i.test(combinedErr);
      if (isSessionActiveErr) {
        if (bot.role === 'bank' && this.bankBot?.id === bot.id && !bot.manualDisconnect) {
          if (this.bankSessionActiveRetries < 2) {
            this.bankSessionActiveRetries += 1;
            const retryDelayMs = this.bankSessionActiveRetries === 1 ? 2000 : 4000;
            bot.status = 'connecting';
            bot.lastError = `Sesi lama masih menutup di server, mencoba ulang otomatis (${this.bankSessionActiveRetries}/2)...`;
            this.cleanupSocket(bot, true);
            if (this.bankRetryTimer) clearTimeout(this.bankRetryTimer);
            this.bankRetryTimer = setTimeout(() => {
              this.bankRetryTimer = null;
              if (this.bankBot?.id === bot.id && !bot.manualDisconnect) {
                this.connectSession(bot);
              }
            }, retryDelayMs);
            this.scheduleBroadcast();
            return;
          }
          bot.status = 'error';
          bot.lastError =
            'Akun Bank masih aktif di koneksi WebSocket lain (tab/APK/perangkat lain atau sesi lama belum tertutup). Tutup sesi lain atau tunggu beberapa detik lalu Login Bank lagi.';
          this.cleanupSocket(bot, true);
          this.scheduleBroadcast();
          return;
        }
        bot.status = 'error';
        bot.lastError =
          'Akun ini masih aktif di koneksi WebSocket lain (tab/APK/perangkat lain). Tutup sesi lain lalu coba lagi.';
      } else if (errCode === 'developer_login_failed' || bot.status === 'authenticating') {
        bot.status = 'error';
      }
      const errRoom =
        (typeof data.room === 'string' && data.room.trim()) ||
        (typeof msg.room === 'string' && msg.room.trim()) ||
        this.duelConfig.arenaRoom.trim();
      const errRoomLower = errRoom.toLowerCase();
      const errTargetUname =
        (typeof data.target_username === 'string' && data.target_username.trim()) ||
        (typeof msg.target_username === 'string' && msg.target_username.trim()) ||
        '';
      const arenaLowerForErr = this.duelConfig.arenaRoom.trim().toLowerCase();
      const errIsEnemyTargetGone =
        Boolean(errTargetUname) &&
        errTargetUname.toLowerCase() !== bot.username.toLowerCase() &&
        !this.isWhitelisted(errTargetUname) &&
        (!errRoomLower || !arenaLowerForErr || errRoomLower === arenaLowerForErr) &&
        /(?:not_in_room|not_a_member|not_member|user_not_found|target_not_found|not in.*room|no such user|already.?kicked|target.?is.?not.?in|user.?left|invalid.?target|tidak (?:ada )?di(?: dalam)? room|bukan anggota)/i.test(
          `${errCode} ${errMsg}`
        );

      if (errIsEnemyTargetGone) {
        this.markTargetKicked(
          errTargetUname,
          errRoom || this.duelConfig.arenaRoom,
          bot,
          'error.target_gone',
          Date.now(),
          getPerfNow()
        );
      } else if (errCode === 'room_snapshot_unavailable' || errCode.includes('room')) {
        if (errRoomLower) {
          for (const r of Array.from(bot.joinedRooms)) {
            if (r.toLowerCase() === errRoomLower) {
              bot.joinedRooms.delete(r);
            }
          }
          if (/(?:not_in_room|not_a_member|not_member|not_joined|not in.*room|kicked|banned)/i.test(`${errCode} ${errMsg}`)) {
            bot.kickedFromRooms.add(errRoomLower);
          }
        }
        for (const [fetchKey, fetchState] of Array.from(this.participantsFetchState.entries())) {
          if (errRoomLower && fetchKey !== errRoomLower) continue;
          if (fetchState.triedBotIds.has(bot.id)) {
            this.tryNextParticipantsBot(fetchKey, `${errCode}: ${errMsg}`);
          }
        }
      }
      this.resolvePendingFlatResult(bot.id, false, bot.lastError);
      this.scheduleBroadcast();
      return;
    }

    if (
      type === 'room.kick.state' ||
      type === 'room.kick.started' ||
      type === 'room.kick.start' ||
      type === 'room.kick.vote' ||
      type === 'room.kick.update'
    ) {
      const inner = (data.data && typeof data.data === 'object' ? data.data : {}) as Record<
        string,
        unknown
      >;
      const kickObj = (data.kick && typeof data.kick === 'object' ? data.kick : {}) as Record<
        string,
        unknown
      >;
      const stateObj = (data.state && typeof data.state === 'object' ? data.state : {}) as Record<
        string,
        unknown
      >;
      const rawRoomStr =
        (typeof data.room === 'string' && data.room) ||
        (typeof inner.room === 'string' && inner.room) ||
        (typeof kickObj.room === 'string' && kickObj.room) ||
        (typeof stateObj.room === 'string' && stateObj.room) ||
        (typeof msg.room === 'string' && msg.room) ||
        (typeof data.chatroom === 'string' && data.chatroom) ||
        (typeof inner.chatroom === 'string' && inner.chatroom) ||
        (typeof data.room_name === 'string' && data.room_name) ||
        (typeof inner.room_name === 'string' && inner.room_name) ||
        (typeof data.roomName === 'string' && data.roomName) ||
        (typeof inner.roomName === 'string' && inner.roomName) ||
        (typeof data.channel === 'string' && data.channel) ||
        (typeof inner.channel === 'string' && inner.channel) ||
        '';

      const configuredRoom = this.duelConfig.arenaRoom.trim();
      const firstJoinedRoom = Array.from(bot.joinedRooms)[0]?.trim() || '';
      const room = rawRoomStr.trim() || configuredRoom || firstJoinedRoom;
      if (!room) {
        return;
      }
      const roomLower = room.toLowerCase();
      const configuredLower = configuredRoom.toLowerCase();
      const botInRoom = Array.from(bot.joinedRooms).some((r) => r.trim().toLowerCase() === roomLower);
      if (configuredRoom && roomLower !== configuredLower && !botInRoom) {
        return;
      }

      const statusRaw =
        (typeof data.status === 'string' && data.status) ||
        (typeof inner.status === 'string' && inner.status) ||
        (typeof kickObj.status === 'string' && kickObj.status) ||
        (typeof stateObj.status === 'string' && stateObj.status) ||
        (typeof data.state === 'string' && data.state) ||
        (typeof inner.state === 'string' && inner.state) ||
        (typeof msg.status === 'string' && msg.status) ||
        '';
      const statusMessage =
        (typeof data.status_message === 'string' && data.status_message) ||
        (typeof inner.status_message === 'string' && inner.status_message) ||
        (typeof kickObj.status_message === 'string' && kickObj.status_message) ||
        (typeof stateObj.status_message === 'string' && stateObj.status_message) ||
        (typeof msg.status_message === 'string' && msg.status_message) ||
        '';
      const messageStr =
        (typeof data.message === 'string' && data.message) ||
        (typeof inner.message === 'string' && inner.message) ||
        (typeof kickObj.message === 'string' && kickObj.message) ||
        (typeof stateObj.message === 'string' && stateObj.message) ||
        (typeof msg.message === 'string' && msg.message) ||
        (typeof data.text === 'string' && data.text) ||
        '';

      const combinedStatus = `${statusRaw} ${statusMessage} ${messageStr}`.toLowerCase();
      const explicitInactive =
        data.active === false ||
        inner.active === false ||
        kickObj.active === false ||
        stateObj.active === false ||
        data.vote_active === false ||
        data.in_progress === false ||
        [
          'idle',
          'none',
          'inactive',
          'ended',
          'cancelled',
          'canceled',
          'expired',
          'passed',
          'failed',
          'completed',
          'kicked',
          'finished',
          'stopped',
          'closed',
          'disabled',
          'rejected',
        ].includes(statusRaw.trim().toLowerCase()) ||
        combinedStatus.includes('vote cancelled') ||
        combinedStatus.includes('vote canceled') ||
        combinedStatus.includes('vote failed') ||
        combinedStatus.includes('vote ended') ||
        combinedStatus.includes('vote passed') ||
        combinedStatus.includes('has been kicked') ||
        combinedStatus.includes('no active') ||
        combinedStatus.includes('no vote') ||
        combinedStatus.includes('not active') ||
        combinedStatus.includes('cannot vote') ||
        combinedStatus.includes('cannot start') ||
        combinedStatus.includes('must wait') ||
        combinedStatus.includes('cooldown');

      const isDetector = this.isDesignatedCountdownDetector(bot, roomLower);

      if (explicitInactive) {
        const kickedSubject =
          (typeof data.target_username === 'string' && data.target_username.trim()) ||
          this.extractKickedSubjectFromText(statusMessage || messageStr) ||
          '';
        const isConfirmedKickInState =
          statusRaw.trim().toLowerCase() === 'kicked' ||
          combinedStatus.includes('vote passed') ||
          combinedStatus.includes('has been kicked') ||
          combinedStatus.includes('was kicked') ||
          combinedStatus.includes('telah di-kick') ||
          combinedStatus.includes('telah dikick') ||
          combinedStatus.includes('ter-kick') ||
          combinedStatus.includes('terkick');
        const isArenaRoomState =
          !this.duelConfig.arenaRoom ||
          roomLower === this.duelConfig.arenaRoom.trim().toLowerCase();
        if (kickedSubject && isConfirmedKickInState && isArenaRoomState) {
          this.wingchunTriggeredKeys.delete(`${roomLower}:${kickedSubject.toLowerCase()}`);
          this.markTargetKicked(kickedSubject, room, bot, 'room.kick.state', recvWallMs, recvPerfMs);
          for (const ownBot of this.bots.values()) {
            if (
              ownBot.username.toLowerCase() === kickedSubject.toLowerCase() &&
              !ownBot.manualLeaveRooms.has(roomLower)
            ) {
              this.recordDuelKickEvent(
                'squad',
                ownBot.username,
                room,
                'room.kick.state',
                bot.username,
                recvWallMs,
                recvPerfMs
              );
              this.handleEnemyKickTargetsInRoom(
                room,
                [ownBot],
                `${type}:inactive`,
                ownBot.username.toLowerCase()
              );
            }
          }
        }
        if (
          isDetector &&
          this.kickCountdown.active &&
          this.kickCountdown.room.toLowerCase() === roomLower
        ) {
          if (!this.kickCountdown.kickTriggered) {
            const threshold = Math.max(0, this.duelConfig.timerKickAllMs || 0);
            const preFireLeadMs = this.getSquadRttPreFireLeadMs();
            const remAtRecvMs = this.countdownEndsAtPerfMs - recvPerfMs;
            if (remAtRecvMs <= threshold + preFireLeadMs + 150 && remAtRecvMs >= -2000) {
              this.triggerCountdownKickAll(this.countdownEndsAtPerfMs - threshold);
            }
          }
          this.clearKickCountdownTimers();
          this.resetCheckpointProbeState();
          this.countdownEndsAtPerfMs = 0;
          this.countdownAnchorPerfMs = 0;
          this.countdownAnchorWallMs = 0;
          this.countdownAccumulatedDelayMs = 0;
          this.countdownInitialRemainingMs = 0;
          if (!this.kickCountdown.kickTriggered) {
            this.lastTriggeredCountdownEndsAtMs = 0;
          }
          this.kickCountdown.active = false;
          this.kickCountdown.remainingMs = 0;
          this.kickCountdown.accumulatedDelayMs = 0;
          this.kickCountdown.checkedDelayCheckpoints = [];
          this.kickCountdownHasExplicitMs = false;
          this.broadcastNow();
        }
        return;
      }

      const detectedTargetBots = this.extractEnemyVoteTargetSquadBots(
        [data, inner, kickObj, stateObj, msg],
        [statusMessage, messageStr, statusRaw]
      );
      if (detectedTargetBots.length > 0) {
        this.handleEnemyKickTargetsInRoom(room, detectedTargetBots, type);
      } else if (type === 'room.kick.started' || type === 'room.kick.start') {
        this.handleUnnamedEnemyVoteStartInRoom(room, type);
      }

      // Reactive Wingchun trigger: when room.kick.state targets a username in our TARGET list,
      // wait Delay Wingchun (delayTargetMs) and fire all ready sockets at that target.
      if (bot.role === 'troop' && this.duelConfig.kickMethod === 'wingchun') {
        const matchedListTarget = this.extractListTargetFromKickState(
          [data, inner, kickObj, stateObj, msg],
          [statusMessage, messageStr, statusRaw]
        );
        if (matchedListTarget) {
          this.scheduleWingchunAllSocketKick(room, matchedListTarget, type);
        }
      }

      if (!isDetector) {
        return;
      }

      const rawRem =
        data.remaining_ms ??
        inner.remaining_ms ??
        kickObj.remaining_ms ??
        stateObj.remaining_ms ??
        msg.remaining_ms ??
        data.remainingMs ??
        inner.remainingMs ??
        kickObj.remainingMs ??
        stateObj.remainingMs ??
        msg.remainingMs ??
        data.time_left_ms ??
        inner.time_left_ms ??
        kickObj.time_left_ms ??
        stateObj.time_left_ms ??
        data.countdown_ms ??
        inner.countdown_ms ??
        kickObj.countdown_ms ??
        stateObj.countdown_ms ??
        data.countdownMs ??
        inner.countdownMs ??
        data.ttl_ms ??
        inner.ttl_ms ??
        kickObj.ttl_ms ??
        stateObj.ttl_ms;

      const rawSec =
        data.remaining_seconds ??
        inner.remaining_seconds ??
        kickObj.remaining_seconds ??
        stateObj.remaining_seconds ??
        msg.remaining_seconds ??
        data.remainingSeconds ??
        inner.remainingSeconds ??
        kickObj.remainingSeconds ??
        stateObj.remainingSeconds ??
        data.seconds_left ??
        inner.seconds_left ??
        kickObj.seconds_left ??
        stateObj.seconds_left ??
        data.seconds_remaining ??
        inner.seconds_remaining ??
        data.countdown_seconds ??
        inner.countdown_seconds ??
        kickObj.countdown_seconds ??
        stateObj.countdown_seconds ??
        data.expires_in ??
        inner.expires_in ??
        data.remaining ??
        inner.remaining ??
        data.time_left ??
        inner.time_left ??
        data.time_remaining ??
        inner.time_remaining ??
        data.remaining_time ??
        inner.remaining_time ??
        data.ttl_seconds ??
        inner.ttl_seconds;

      const rawEnd =
        data.ends_at ??
        inner.ends_at ??
        kickObj.ends_at ??
        stateObj.ends_at ??
        msg.ends_at ??
        data.endsAt ??
        inner.endsAt ??
        kickObj.endsAt ??
        stateObj.endsAt ??
        data.end_at ??
        inner.end_at ??
        data.expires_at ??
        inner.expires_at ??
        kickObj.expires_at ??
        stateObj.expires_at ??
        data.expiresAt ??
        inner.expiresAt ??
        kickObj.expiresAt ??
        stateObj.expiresAt ??
        data.vote_ends_at ??
        inner.vote_ends_at ??
        data.deadline ??
        inner.deadline;

      const rawStart =
        data.started_at ??
        inner.started_at ??
        kickObj.started_at ??
        stateObj.started_at ??
        data.startedAt ??
        inner.startedAt ??
        kickObj.startedAt ??
        stateObj.startedAt;

      const rawDurationMs =
        data.duration_ms ??
        inner.duration_ms ??
        kickObj.duration_ms ??
        stateObj.duration_ms ??
        data.durationMs ??
        inner.durationMs;

      const rawDurationSec =
        data.duration_seconds ??
        inner.duration_seconds ??
        kickObj.duration_seconds ??
        stateObj.duration_seconds ??
        data.durationSeconds ??
        inner.durationSeconds;

      const explicitActive =
        type === 'room.kick.started' ||
        type === 'room.kick.start' ||
        /(?:vote\s+to\s+kick|voting\s+to\s+kick|kick\s+vote)/.test(combinedStatus) ||
        data.active === true ||
        inner.active === true ||
        kickObj.active === true ||
        stateObj.active === true ||
        ['active', 'voting', 'in_progress', 'in-progress', 'running', 'open', 'started'].includes(
          statusRaw.trim().toLowerCase()
        ) ||
        rawRem !== undefined ||
        rawSec !== undefined ||
        rawEnd !== undefined ||
        rawDurationMs !== undefined ||
        rawDurationSec !== undefined;

      if (!explicitActive) {
        return;
      }

      const oneWayNetMs = this.getReliableOneWayNetMs(bot);
      const packetServerTimeMs = extractFrameServerTimeMs(data, inner, kickObj, stateObj, msg);
      let inFlightDelayMs = oneWayNetMs;

      if (packetServerTimeMs !== null) {
        if (this.serverClockOffsetMs !== null) {
          const serverAgeMs = this.getEstimatedServerNowMs(recvWallMs) - packetServerTimeMs;
          const maxTrustedQueueAgeMs = Math.min(800, oneWayNetMs + 250);
          if (serverAgeMs >= oneWayNetMs && serverAgeMs <= maxTrustedQueueAgeMs) {
            inFlightDelayMs = Math.max(oneWayNetMs, Math.round(serverAgeMs));
          }
        } else {
          this.recordServerTimeSample(packetServerTimeMs, oneWayNetMs);
        }
      }

      const parsedRem =
        typeof rawRem === 'number'
          ? rawRem
          : typeof rawRem === 'string' && rawRem.trim() !== ''
            ? Number(rawRem)
            : NaN;
      const hasExplicitRemainingMs = Number.isFinite(parsedRem) && parsedRem >= 0;
      let rawServerRemainingMs: number | null = hasExplicitRemainingMs ? Math.round(parsedRem) : null;
      let hasExplicitSource = hasExplicitRemainingMs;
      let packetDelayMs = inFlightDelayMs;
      let resolvedServerEndMs: number | null = null;

      if (rawServerRemainingMs === null && rawSec !== undefined) {
        const parsedSec =
          typeof rawSec === 'number'
            ? rawSec
            : typeof rawSec === 'string' && rawSec.trim() !== ''
              ? Number(rawSec)
              : NaN;
        if (Number.isFinite(parsedSec) && parsedSec >= 0) {
          rawServerRemainingMs =
            parsedSec > 1000 && parsedSec <= 600_000
              ? Math.round(parsedSec)
              : Math.round(parsedSec * 1000);
          hasExplicitSource = true;
        }
      }

      if (rawServerRemainingMs === null && rawEnd !== undefined) {
        const endMs = parseServerTimestampMs(rawEnd);
        if (endMs !== null) {
          resolvedServerEndMs = endMs;
          if (this.serverClockOffsetMs !== null) {
            const serverNowMs = this.getEstimatedServerNowMs(recvWallMs);
            const candidate = Math.round(endMs - serverNowMs);
            if (candidate >= 0 && candidate <= 600_000) {
              rawServerRemainingMs = candidate;
              packetDelayMs = 0;
              hasExplicitSource = true;
            }
          } else if (packetServerTimeMs !== null) {
            const candidate = Math.round(endMs - packetServerTimeMs);
            if (candidate >= 0 && candidate <= 600_000) {
              rawServerRemainingMs = candidate;
              packetDelayMs = oneWayNetMs;
              hasExplicitSource = true;
            }
          } else {
            const candidate = Math.round(endMs - recvWallMs);
            if (candidate >= 0 && candidate <= 600_000) {
              rawServerRemainingMs = candidate;
              packetDelayMs = oneWayNetMs;
              hasExplicitSource = true;
            }
          }
        }
      }

      if (rawServerRemainingMs === null && rawStart !== undefined) {
        const startMs = parseServerTimestampMs(rawStart);
        let durMs: number | null = null;
        if (rawDurationMs !== undefined) {
          const n = Number(rawDurationMs);
          if (Number.isFinite(n) && n > 0) durMs = Math.round(n);
        } else if (rawDurationSec !== undefined) {
          const n = Number(rawDurationSec);
          if (Number.isFinite(n) && n > 0) durMs = Math.round(n * 1000);
        }
        if (startMs !== null && durMs !== null) {
          const endMs = startMs + durMs;
          resolvedServerEndMs = endMs;
          if (this.serverClockOffsetMs !== null) {
            const serverNowMs = this.getEstimatedServerNowMs(recvWallMs);
            const candidate = Math.round(endMs - serverNowMs);
            if (candidate >= 0 && candidate <= 600_000) {
              rawServerRemainingMs = candidate;
              packetDelayMs = 0;
              hasExplicitSource = true;
            }
          } else if (packetServerTimeMs !== null) {
            const candidate = Math.round(endMs - packetServerTimeMs);
            if (candidate >= 0 && candidate <= 600_000) {
              rawServerRemainingMs = candidate;
              packetDelayMs = oneWayNetMs;
              hasExplicitSource = true;
            }
          } else {
            const candidate = Math.round(endMs - recvWallMs);
            if (candidate >= 0 && candidate <= 600_000) {
              rawServerRemainingMs = candidate;
              packetDelayMs = oneWayNetMs;
              hasExplicitSource = true;
            }
          }
        }
      }

      if (rawServerRemainingMs === null) {
        rawServerRemainingMs =
          parseKickStateDurationMs(statusMessage) ??
          parseKickStateDurationMs(messageStr) ??
          parseKickStateDurationMs(statusRaw);
      }

      const hasPositiveStatusSignal =
        type === 'room.kick.started' ||
        type === 'room.kick.start' ||
        data.active === true ||
        inner.active === true ||
        kickObj.active === true ||
        stateObj.active === true ||
        ['active', 'voting', 'in_progress', 'in-progress', 'running', 'open', 'started'].includes(
          statusRaw.trim().toLowerCase()
        );

      if (
        rawServerRemainingMs === null &&
        (!this.kickCountdown.active || !this.kickCountdownHasExplicitMs)
      ) {
        if (rawDurationMs !== undefined) {
          const n = Number(rawDurationMs);
          if (Number.isFinite(n) && n > 0) rawServerRemainingMs = Math.round(n);
        } else if (rawDurationSec !== undefined) {
          const n = Number(rawDurationSec);
          if (Number.isFinite(n) && n > 0) rawServerRemainingMs = Math.round(n * 1000);
        } else if (!this.kickCountdown.active && hasPositiveStatusSignal) {
          rawServerRemainingMs = 60_000;
        }
      }

      if (rawServerRemainingMs === null || rawServerRemainingMs < 0) {
        return;
      }

      const processingLagMs = Math.max(0, Math.round(getPerfNow() - recvPerfMs));
      const totalPacketJedaMs = Math.max(0, packetDelayMs + processingLagMs);
      const adjustedRemainingMs = Math.max(0, Math.round(rawServerRemainingMs - totalPacketJedaMs));

      this.startOrUpdateKickCountdown(
        bot,
        room.trim(),
        adjustedRemainingMs,
        statusMessage || messageStr || statusRaw,
        hasExplicitSource,
        totalPacketJedaMs,
        recvPerfMs,
        recvWallMs,
        packetServerTimeMs !== null || this.serverClockOffsetMs !== null,
        resolvedServerEndMs
      );
      return;
    }

    if (type === 'room.join.result' || type === 'room.subscribed') {
      const inner = (data.data && typeof data.data === 'object' ? data.data : {}) as Record<
        string,
        unknown
      >;
      const room =
        (typeof data.room === 'string' && data.room) ||
        (typeof inner.room === 'string' && inner.room) ||
        (typeof msg.room === 'string' && msg.room) ||
        this.duelConfig.arenaRoom;
      if (room) {
        const roomLower = room.trim().toLowerCase();
        bot.joinedRooms.add(room);
        bot.kickedFromRooms.delete(roomLower);
        bot.manualLeaveRooms.delete(roomLower);
      }
      bot.lastError = null;
      const w = extractWallet(data);
      if (w) bot.wallet = w;
      this.scheduleBroadcast();
      return;
    }

    if (type === 'room.leave.result') {
      const inner = (data.data && typeof data.data === 'object' ? data.data : {}) as Record<
        string,
        unknown
      >;
      const room =
        (typeof data.room === 'string' && data.room) ||
        (typeof inner.room === 'string' && inner.room) ||
        (typeof msg.room === 'string' && msg.room) ||
        '';
      if (room) {
        const roomLower = room.toLowerCase();
        for (const r of Array.from(bot.joinedRooms)) {
          if (r.toLowerCase() === roomLower) {
            bot.joinedRooms.delete(r);
          }
        }
        bot.kickedFromRooms.add(roomLower);
      }
      const w = extractWallet(data);
      if (w) bot.wallet = w;
      this.scheduleBroadcast();
      return;
    }

    if (type === 'room.participants' || type === 'room.participants.result') {
      bot.lastError = null;
      const inner = (data.data && typeof data.data === 'object' ? data.data : {}) as Record<
        string,
        unknown
      >;
      const rawRoom =
        (typeof data.room === 'string' && data.room) ||
        (typeof inner.room === 'string' && inner.room) ||
        (typeof msg.room === 'string' && msg.room) ||
        this.duelConfig.arenaRoom;
      const room = rawRoom.trim() || this.duelConfig.arenaRoom.trim();
      const roomLower = room.toLowerCase();
      if (room) {
        this.clearParticipantsFetchState(roomLower);
      }
      let participants = extractParticipants(data);
      if (participants.length === 0) {
        participants = extractParticipants(inner);
      }
      if (participants.length === 0) {
        participants = extractParticipants(msg);
      }

      let prev = this.participantsByRoom.get(room);
      if (!prev && room) {
        for (const [k, v] of this.participantsByRoom.entries()) {
          if (k.toLowerCase() === roomLower) {
            prev = v;
            break;
          }
        }
      }

      const currentSet = new Set(participants.map((p) => p.username.toLowerCase()));
      if (roomLower && currentSet.has(bot.username.toLowerCase())) {
        bot.kickedFromRooms.delete(roomLower);
      }
      if (prev && participants.length > 0) {
        for (const oldP of prev.participants) {
          const unameLower = oldP.username.toLowerCase();
          const kickedAt = this.recentTargetsKickedCheck.get(`${roomLower}:${unameLower}`);
          if (kickedAt && Date.now() - kickedAt < 25_000 && !currentSet.has(unameLower)) {
            this.duelStats.targetsKickedObserved += 1;
            this.recentTargetsKickedCheck.delete(`${roomLower}:${unameLower}`);
            this.markTargetKicked(oldP.username, room, bot, 'participants_diff', recvWallMs, recvPerfMs);
            this.addLog('system', bot, 'duel.target_kicked', {
              room,
              target_username: oldP.username,
              message: `${oldP.username} berhasil keluar/ter-kick dari room ${room}`,
            });
          } else if (!currentSet.has(unameLower)) {
            const ownBot = Array.from(this.bots.values()).find(
              (b) => b.username.toLowerCase() === unameLower
            );
            if (ownBot && !ownBot.manualLeaveRooms.has(roomLower)) {
              for (const r of Array.from(ownBot.joinedRooms)) {
                if (r.toLowerCase() === roomLower) {
                  ownBot.joinedRooms.delete(r);
                }
              }
              if (roomLower) {
                ownBot.kickedFromRooms.add(roomLower);
              }
              this.recordDuelKickEvent(
                'squad',
                oldP.username,
                room,
                'participants_diff',
                bot.username,
                recvWallMs,
                recvPerfMs
              );
            }
          }
        }
      }
      if (
        participants.length > 0 &&
        (!this.duelConfig.arenaRoom ||
          roomLower === this.duelConfig.arenaRoom.toLowerCase())
      ) {
        for (const target of this.duelConfig.targets) {
          const lower = target.toLowerCase();
          const kickedAt = this.recentTargetsKickedCheck.get(`${roomLower}:${lower}`);
          if (kickedAt && Date.now() - kickedAt < 25_000 && !currentSet.has(lower)) {
            this.recentTargetsKickedCheck.delete(`${roomLower}:${lower}`);
            this.markTargetKicked(target, room, bot, 'participants_diff', recvWallMs, recvPerfMs);
          }
        }
      }

      if (room) {
        for (const existingKey of Array.from(this.participantsByRoom.keys())) {
          if (existingKey !== room && existingKey.toLowerCase() === roomLower) {
            this.participantsByRoom.delete(existingKey);
          }
        }
      }
      this.participantsByRoom.set(room, {
        room,
        participants,
        updatedAt: nowIso(),
        queriedBy: bot.username,
      });
      if (this.participantsByRoom.size > 2) {
        const arenaLower = this.duelConfig.arenaRoom.trim().toLowerCase();
        for (const existingKey of Array.from(this.participantsByRoom.keys())) {
          if (this.participantsByRoom.size <= 2) break;
          const lower = existingKey.toLowerCase();
          if (lower !== roomLower && (!arenaLower || lower !== arenaLower)) {
            this.participantsByRoom.delete(existingKey);
          }
        }
      }

      if (this.pendingAutoTargetRooms.has(roomLower)) {
        this.pendingAutoTargetRooms.delete(roomLower);
        const detected = this.detectSquadTargets(participants);
        const availableSlots = Math.max(0, 10 - this.duelConfig.targets.length);
        if (detected.length > 0 && availableSlots > 0) {
          const existingLower = new Set(this.duelConfig.targets.map((t) => t.toLowerCase()));
          const newlyAdded = detected
            .filter((u) => !existingLower.has(u.toLowerCase()) && !this.isTargetKicked(u))
            .slice(0, availableSlots);
          if (newlyAdded.length > 0) {
            this.duelConfig.targets = [...this.duelConfig.targets, ...newlyAdded].slice(0, 10);
            this.addLog('system', bot, 'duel.auto_targets', {
              room,
              count: newlyAdded.length,
              targets: newlyAdded,
              message: `${newlyAdded.length} target berpola/berurutan otomatis dipindahkan ke TARGET`,
            });
          }
        }
      }

      this.broadcastNow();
      return;
    }

    if (
      type === 'room.text' ||
      type === 'room.notice' ||
      type === 'room.system' ||
      type === 'room.event'
    ) {
      const room =
        ((typeof data.room === 'string' && data.room) ||
          this.duelConfig.arenaRoom ||
          Array.from(bot.joinedRooms)[0] ||
          '').trim();
      const eventType = typeof data.event_type === 'string' ? data.event_type : type;
      const username = typeof data.username === 'string' ? data.username : '';
      const text = typeof data.text === 'string' ? data.text : '';
      const messageKind = typeof data.message_kind === 'string' ? data.message_kind : 'chat';
      const eventTime = typeof data.time === 'string' ? data.time : nowIso();
      const textServerMs = extractFrameServerTimeMs(data, msg);
      const oneWayNetMs = this.getReliableOneWayNetMs(bot);
      if (textServerMs !== null && this.serverClockOffsetMs === null) {
        this.recordServerTimeSample(textServerMs, oneWayNetMs);
      }

      const isChatEvType = (t: string): boolean => {
        const lt = t.trim().toLowerCase();
        return (
          lt === 'room.text' ||
          lt === 'room.message.received' ||
          lt === 'room.message' ||
          lt === 'room.chat'
        );
      };
      const roomNorm = room.toLowerCase();
      const userNorm = username.trim().toLowerCase();
      const nowWall = Date.now();
      const incomingIsChat = isChatEvType(eventType);

      let matchedEcho = false;
      if (incomingIsChat) {
        const echoIdx = this.roomEvents.slice(0, 20).findIndex(
          (ev) =>
            this.pendingChatEchoIds.has(ev.id) &&
            isChatEvType(ev.eventType) &&
            ev.room.trim().toLowerCase() === roomNorm &&
            ev.username.trim().toLowerCase() === userNorm &&
            ev.text === text &&
            Math.abs(nowWall - new Date(ev.timestamp).getTime()) < 10_000
        );
        if (echoIdx >= 0) {
          const ev = this.roomEvents[echoIdx];
          this.pendingChatEchoIds.delete(ev.id);
          ev.eventType = eventType;
          ev.timestamp = eventTime;
          ev.messageKind = messageKind;
          ev.receivedBy = bot.username;
          matchedEcho = true;
        }
      }

      const isDup =
        matchedEcho ||
        this.roomEvents.slice(0, 12).some(
          (ev) =>
            ev.room.trim().toLowerCase() === roomNorm &&
            (ev.eventType === eventType || (incomingIsChat && isChatEvType(ev.eventType))) &&
            ev.username.trim().toLowerCase() === userNorm &&
            ev.text === text &&
            Math.abs(nowWall - new Date(ev.timestamp).getTime()) < 2500
        );
      if (!isDup) {
        this.roomEvents.unshift({
          id: crypto.randomUUID(),
          timestamp: eventTime,
          room,
          eventType,
          username,
          text,
          messageKind,
          receivedBy: bot.username,
        });
        if (this.roomEvents.length > MAX_ROOM_EVENTS) {
          this.roomEvents.length = MAX_ROOM_EVENTS;
        }
      }

      const configuredRoomLower = this.duelConfig.arenaRoom.trim().toLowerCase();
      const roomLower = room.toLowerCase();
      const botInTextRoom =
        roomLower.length > 0 &&
        Array.from(bot.joinedRooms).some((r) => r.trim().toLowerCase() === roomLower);
      const isConfiguredRoom =
        !configuredRoomLower || roomLower === configuredRoomLower || botInTextRoom;
      if (isConfiguredRoom) {
        const lowerText = text.toLowerCase();
        const kindLower = messageKind.trim().toLowerCase();
        const userLower = username.trim().toLowerCase();
        const isSystemish =
          data.is_system === true ||
          data.system === true ||
          type !== 'room.text' ||
          !userLower ||
          ['system', 'server', 'notice', 'info', 'room', 'admin', 'kick', 'event', 'announcement'].includes(
            kindLower
          ) ||
          ['system', 'server', 'mig33', 'room', 'admin', 'notice', 'moderator', 'roombot'].includes(
            userLower
          ) ||
          eventType.startsWith('room.kick') ||
          eventType === 'system' ||
          eventType === 'notice';

        const isVoteEndNotice =
          lowerText.includes('vote cancelled') ||
          lowerText.includes('vote canceled') ||
          lowerText.includes('vote failed') ||
          lowerText.includes('vote ended') ||
          lowerText.includes('vote passed');

        const isVoteNonStartNotice =
          isVoteEndNotice ||
          lowerText.includes('has been kicked') ||
          lowerText.includes('was kicked') ||
          lowerText.includes('already in progress') ||
          lowerText.includes('already active') ||
          lowerText.includes('no active') ||
          lowerText.includes('no vote') ||
          lowerText.includes('cannot') ||
          lowerText.includes('must wait') ||
          lowerText.includes('cooldown');

        const isTextCountdownDetector = this.isDesignatedCountdownDetector(bot, roomLower);

        const isVoteStartSignal =
          isSystemish &&
          !isVoteNonStartNotice &&
          /(?:^|\b)(?:a\s+)?(?:vote\s+to\s+kick|voting\s+to\s+kick|kick\s+vote|voted\s+(?:to\s+)?kick)\b/i.test(
            lowerText
          );

        if (isVoteStartSignal && bot.role === 'troop') {
          const textTargetBots = this.extractEnemyVoteTargetSquadBots([data, msg], [text]);
          if (textTargetBots.length > 0) {
            this.handleEnemyKickTargetsInRoom(room, textTargetBots, 'room.text');
          } else if (/(?:started|initiated|began|starting|a\s+vote\s+to\s+kick)/i.test(lowerText)) {
            this.handleUnnamedEnemyVoteStartInRoom(room, 'room.text');
          }
        }

        if (isTextCountdownDetector && isVoteStartSignal) {
          const parsedDur = parseKickStateDurationMs(text);
          const hasExplicitStartVerb = /(?:started|initiated|began|starting)/i.test(lowerText);
          const effectiveDur =
            parsedDur !== null && parsedDur > 0
              ? parsedDur
              : !this.kickCountdown.active && hasExplicitStartVerb
                ? 60_000
                : null;
          if (effectiveDur !== null && effectiveDur > 0) {
            let textJeda = oneWayNetMs;
            if (textServerMs !== null && this.serverClockOffsetMs !== null) {
              const age = this.getEstimatedServerNowMs(recvWallMs) - textServerMs;
              const maxTrustedQueueAgeMs = Math.min(800, oneWayNetMs + 250);
              if (age >= oneWayNetMs && age <= maxTrustedQueueAgeMs) {
                textJeda = Math.max(oneWayNetMs, Math.round(age));
              }
            }
            const adj = Math.max(0, effectiveDur - textJeda);
            this.startOrUpdateKickCountdown(
              bot,
              room,
              adj,
              text,
              false,
              textJeda,
              recvPerfMs,
              recvWallMs,
              textServerMs !== null || this.serverClockOffsetMs !== null,
              null
            );
          }
        } else if (isTextCountdownDetector && isSystemish && isVoteEndNotice) {
          if (
            this.kickCountdown.active &&
            this.kickCountdown.room.toLowerCase() === roomLower
          ) {
            if (!this.kickCountdown.kickTriggered) {
              const threshold = Math.max(0, this.duelConfig.timerKickAllMs || 0);
              const preFireLeadMs = this.getSquadRttPreFireLeadMs();
              const remAtRecvMs = this.countdownEndsAtPerfMs - recvPerfMs;
              if (remAtRecvMs <= threshold + preFireLeadMs + 150 && remAtRecvMs >= -2000) {
                this.triggerCountdownKickAll(this.countdownEndsAtPerfMs - threshold);
              }
            }
            this.clearKickCountdownTimers();
            this.resetCheckpointProbeState();
            this.countdownEndsAtPerfMs = 0;
            this.countdownAnchorPerfMs = 0;
            this.countdownAnchorWallMs = 0;
            this.countdownAccumulatedDelayMs = 0;
            this.countdownInitialRemainingMs = 0;
            if (!this.kickCountdown.kickTriggered) {
              this.lastTriggeredCountdownEndsAtMs = 0;
            }
            this.kickCountdown.active = false;
            this.kickCountdown.remainingMs = 0;
            this.kickCountdown.accumulatedDelayMs = 0;
            this.kickCountdown.checkedDelayCheckpoints = [];
            this.kickCountdownHasExplicitMs = false;
            this.broadcastNow();
          }
        }

        const isArenaRoom =
          !configuredRoomLower || roomLower === configuredRoomLower;
        const isKickEvent =
          eventType === 'room.kicked' ||
          (isSystemish &&
            text &&
            /\b(?:has been kicked|was kicked|you have been kicked|you were kicked|telah di-?kick|ter-?kick|kicked from)\b/i.test(
              text
            ));

        if (isKickEvent) {
          const parsedSubject = this.extractKickedSubjectFromText(text);
          const explicitTarget =
            (typeof data.target_username === 'string' && data.target_username.trim()) ||
            (typeof data.kicked_username === 'string' && data.kicked_username.trim()) ||
            '';
          const isSelfKickMsg =
            /\b(?:you have been kicked|you were kicked|anda telah di-?kick|anda ter-?kick)\b/i.test(
              text
            );

          let matchedAny = false;

          if (parsedSubject) {
            if (isArenaRoom) {
              this.markTargetKicked(parsedSubject, room, bot, 'room.text', recvWallMs, recvPerfMs);
            }
            for (const ownBot of this.bots.values()) {
              if (
                ownBot.username.toLowerCase() === parsedSubject.toLowerCase() &&
                !ownBot.manualLeaveRooms.has(room.toLowerCase())
              ) {
                for (const r of Array.from(ownBot.joinedRooms)) {
                  if (r.toLowerCase() === room.toLowerCase()) ownBot.joinedRooms.delete(r);
                }
                ownBot.kickedFromRooms.add(room.toLowerCase());
                this.recordDuelKickEvent(
                  'squad',
                  ownBot.username,
                  room,
                  'room.text',
                  bot.username,
                  recvWallMs,
                  recvPerfMs
                );
                matchedAny = true;
              }
            }
          }

          if (explicitTarget) {
            if (isArenaRoom) {
              this.markTargetKicked(explicitTarget, room, bot, 'room.text', recvWallMs, recvPerfMs);
            }
            for (const ownBot of this.bots.values()) {
              if (
                ownBot.username.toLowerCase() === explicitTarget.toLowerCase() &&
                !ownBot.manualLeaveRooms.has(room.toLowerCase())
              ) {
                for (const r of Array.from(ownBot.joinedRooms)) {
                  if (r.toLowerCase() === room.toLowerCase()) ownBot.joinedRooms.delete(r);
                }
                ownBot.kickedFromRooms.add(room.toLowerCase());
                this.recordDuelKickEvent(
                  'squad',
                  ownBot.username,
                  room,
                  'room.text',
                  bot.username,
                  recvWallMs,
                  recvPerfMs
                );
                matchedAny = true;
              }
            }
          }

          if (text && !parsedSubject && !explicitTarget && !isSelfKickMsg) {
            if (isArenaRoom && !matchedAny) {
              const candidateTargets = new Set<string>(this.duelConfig.targets);
              for (const activeLower of this.activeKickTargetsLower) {
                candidateTargets.add(activeLower);
              }
              for (const target of candidateTargets) {
                if (this.matchesExactUsername(text, target)) {
                  this.markTargetKicked(target, room, bot, 'room.text', recvWallMs, recvPerfMs);
                  matchedAny = true;
                }
              }
            }
            for (const ownBot of this.bots.values()) {
              if (
                this.matchesExactUsername(text, ownBot.username) &&
                !ownBot.manualLeaveRooms.has(room.toLowerCase())
              ) {
                for (const r of Array.from(ownBot.joinedRooms)) {
                  if (r.toLowerCase() === room.toLowerCase()) ownBot.joinedRooms.delete(r);
                }
                ownBot.kickedFromRooms.add(room.toLowerCase());
                this.recordDuelKickEvent(
                  'squad',
                  ownBot.username,
                  room,
                  'room.text',
                  bot.username,
                  recvWallMs,
                  recvPerfMs
                );
                matchedAny = true;
              }
            }
          }

          if (
            (isSelfKickMsg || (eventType === 'room.kicked' && !matchedAny && !explicitTarget && !parsedSubject)) &&
            !bot.manualLeaveRooms.has(room.toLowerCase())
          ) {
            for (const r of Array.from(bot.joinedRooms)) {
              if (r.toLowerCase() === room.toLowerCase()) bot.joinedRooms.delete(r);
            }
            bot.kickedFromRooms.add(room.toLowerCase());
            this.recordDuelKickEvent(
              'squad',
              bot.username,
              room,
              'room.kicked',
              bot.username,
              recvWallMs,
              recvPerfMs
            );
          }
        } else if (
          isSystemish &&
          text &&
          /(?:rate.?limit|too many|suspend|cooldown|throttle|flood|slow.?down|429)/i.test(text)
        ) {
          if (
            this.activeDuelSession &&
            (this.duelRun.running ||
              (this.activeDuelSession.kickAllTriggeredAtMs !== null &&
                recvWallMs - this.activeDuelSession.kickAllTriggeredAtMs < 20_000))
          ) {
            this.activeDuelSession.rateLimitRejections += 1;
          }
          const isTargetedNotice =
            this.matchesExactUsername(text, bot.username) ||
            ((type !== 'room.text' ||
              ['error', 'warning', 'private', 'notice'].includes(kindLower)) &&
              /\b(?:you|your|anda|kamu)\b/i.test(text));
          if (isTargetedNotice) {
            this.handleKickRateOrSuspendFeedback(bot, text);
          }
        }
      }

      if (
        eventType === 'room.joined' &&
        username &&
        username.toLowerCase() === bot.username.toLowerCase()
      ) {
        bot.joinedRooms.add(room);
        bot.kickedFromRooms.delete(room.toLowerCase());
      } else if (eventType === 'room.joined' && username && isConfiguredRoom && bot.role === 'troop') {
        const joinedLower = username.trim().toLowerCase();
        if (this.kickedTargets.delete(joinedLower)) {
          this.scheduleBroadcast();
        }
      } else if (
        eventType === 'room.left' &&
        username &&
        bot.role === 'troop' &&
        (!configuredRoomLower || roomLower === configuredRoomLower) &&
        username.trim().toLowerCase() !== bot.username.toLowerCase()
      ) {
        const leftLower = username.trim().toLowerCase();
        const isEnemyTarget =
          !this.isWhitelisted(leftLower) &&
          (this.duelConfig.targets.some((t) => t.toLowerCase() === leftLower) ||
            this.activeKickTargetsLower.has(leftLower));
        if (isEnemyTarget) {
          this.markTargetKicked(username.trim(), room, bot, 'room.left', recvWallMs, recvPerfMs);
        }
      } else if (
        (eventType === 'room.left' || eventType === 'room.kicked') &&
        ((!username && eventType === 'room.kicked') ||
          (username && username.toLowerCase() === bot.username.toLowerCase()) ||
          (typeof data.target_username === 'string' &&
            data.target_username.toLowerCase() === bot.username.toLowerCase()))
      ) {
        const roomLower = room.toLowerCase();
        for (const r of Array.from(bot.joinedRooms)) {
          if (r.toLowerCase() === roomLower) {
            bot.joinedRooms.delete(r);
          }
        }
        bot.kickedFromRooms.add(roomLower);
        const wasManual = bot.manualLeaveRooms.has(roomLower);
        const inArena =
          !this.duelConfig.arenaRoom ||
          roomLower === this.duelConfig.arenaRoom.toLowerCase();
        if (bot.role === 'troop' && (eventType === 'room.kicked' || (!wasManual && inArena))) {
          this.recordDuelKickEvent(
            'squad',
            bot.username,
            room,
            eventType,
            bot.username,
            recvWallMs,
            recvPerfMs
          );
        }
      }

      if (!isDup) {
        this.scheduleBroadcast();
      }
      return;
    }

    if (type === 'room.kicked' || type === 'room.left') {
      const room =
        (typeof data.room === 'string' && data.room) ||
        (typeof msg.room === 'string' && msg.room) ||
        this.duelConfig.arenaRoom;
      const roomLower = room.toLowerCase();
      const rawUname =
        (typeof data.target_username === 'string' && data.target_username) ||
        (typeof data.username === 'string' && data.username) ||
        (typeof msg.username === 'string' && msg.username) ||
        '';
      const uname = rawUname.trim() || bot.username;
      const inArena =
        !this.duelConfig.arenaRoom || roomLower === this.duelConfig.arenaRoom.toLowerCase();
      if (inArena) {
        if (type === 'room.kicked') {
          this.markTargetKicked(uname, room, bot, 'room.kicked', recvWallMs, recvPerfMs);
        } else if (
          !this.isWhitelisted(uname) &&
          (this.duelConfig.targets.some((t) => t.toLowerCase() === uname.toLowerCase()) ||
            this.activeKickTargetsLower.has(uname.toLowerCase()))
        ) {
          this.markTargetKicked(uname, room, bot, 'room.left', recvWallMs, recvPerfMs);
        }
        const ownBot = Array.from(this.bots.values()).find(
          (b) => b.username.toLowerCase() === uname.toLowerCase()
        );
        if (ownBot && !ownBot.manualLeaveRooms.has(roomLower)) {
          for (const r of Array.from(ownBot.joinedRooms)) {
            if (r.toLowerCase() === roomLower) {
              ownBot.joinedRooms.delete(r);
            }
          }
          ownBot.kickedFromRooms.add(roomLower);
          this.recordDuelKickEvent(
            'squad',
            ownBot.username,
            room,
            type,
            bot.username,
            recvWallMs,
            recvPerfMs
          );
          if (type === 'room.kicked') {
            this.handleEnemyKickTargetsInRoom(
              room,
              [ownBot],
              'room.kicked',
              ownBot.username.toLowerCase()
            );
          }
        }
      }
      this.scheduleBroadcast();
      return;
    }

    if (type === 'room.kick.queued' || type === 'room.send_message.queued') {
      const jobObj = (data.job && typeof data.job === 'object' ? data.job : {}) as Record<string, unknown>;
      const jobId = typeof jobObj.job_id === 'string' ? jobObj.job_id : '';
      const isKick = type === 'room.kick.queued';

      if (jobId) {
        let metaRoom = this.duelConfig.arenaRoom;
        let metaTarget: string | undefined;
        let metaMsg: string | undefined;
        if (isKick) {
          const queue = this.pendingKickMeta.get(bot.id);
          const shifted = queue?.shift();
          if (shifted) {
            metaRoom = shifted.room;
            metaTarget = shifted.targetUsername;
          }
        } else {
          const queue = this.pendingMsgMeta.get(bot.id);
          const shifted = queue?.shift();
          if (shifted) {
            metaRoom = shifted.room;
            metaMsg = shifted.message;
          }
        }

        const tracked: TrackedJob = {
          jobId,
          botId: bot.id,
          botUsername: bot.username,
          commandType: isKick ? 'room.kick' : 'room.send_message',
          room: metaRoom,
          targetUsername: metaTarget,
          message: metaMsg,
          status: 'queued',
          createdAt: nowIso(),
          updatedAt: nowIso(),
        };
        this.jobs.set(jobId, tracked);
        this.jobOrder.unshift(jobId);
        if (this.jobOrder.length > MAX_JOBS) {
          const removedId = this.jobOrder.pop();
          if (removedId) this.jobs.delete(removedId);
        }

        if (this.duelRun.running) {
          if (isKick && recvPerfMs - bot.lastLiveJobPollAtPerfMs >= 700) {
            bot.lastLiveJobPollAtPerfMs = recvPerfMs;
            this.pollJobStatus(bot.id, jobId, 2);
          } else {
            if (this.deferredJobPolls.length >= MAX_JOBS) {
              this.deferredJobPolls.shift();
            }
            this.deferredJobPolls.push({ botId: bot.id, jobId });
          }
        } else {
          this.pollJobStatus(bot.id, jobId, 1);
        }
      }
      this.scheduleBroadcast();
      return;
    }

    if (type === 'job.status.result' || type === 'job.get.result') {
      const w = extractWallet(data);
      if (w) bot.wallet = w;

      const jobObj = (data.job && typeof data.job === 'object' ? data.job : data) as Record<string, unknown>;
      const jobId =
        (typeof jobObj.job_id === 'string' && jobObj.job_id) ||
        (typeof data.job_id === 'string' && data.job_id) ||
        '';

      const statusRaw =
        (typeof jobObj.status === 'string' && jobObj.status) ||
        (typeof data.status === 'string' && data.status) ||
        'unknown';
      const statusLower = statusRaw.toLowerCase();

      if (jobId && this.jobs.has(jobId)) {
        const tracked = this.jobs.get(jobId)!;
        tracked.updatedAt = nowIso();

        if (['completed', 'done', 'succeeded', 'success', 'finished'].includes(statusLower)) {
          if (tracked.status !== 'completed') {
            bot.jobsCompleted += 1;
            this.duelStats.jobsSucceeded += 1;
          }
          tracked.status = 'completed';
          if (tracked.commandType === 'room.kick' && !this.isBotKickIsolated(bot)) {
            bot.kickRejectStreak = 0;
          }
        } else if (['failed', 'error', 'rejected', 'denied'].includes(statusLower)) {
          if (tracked.status !== 'failed') {
            bot.jobsFailed += 1;
            this.duelStats.jobsFailed += 1;
          }
          tracked.status = 'failed';
          tracked.error =
            typeof jobObj.error === 'string'
              ? jobObj.error
              : typeof data.error === 'string'
                ? data.error
                : statusRaw;
          const isKickRateReject =
            /(?:rate|limit|too.?many|throttle|cooldown|suspend|flood|slow.?down|429)/i.test(
              tracked.error
            );
          if (this.activeDuelSession && isKickRateReject) {
            this.activeDuelSession.rateLimitRejections += 1;
          }
          if (isKickRateReject && tracked.commandType === 'room.kick') {
            this.handleKickRateOrSuspendFeedback(bot, tracked.error);
          } else if (
            tracked.commandType === 'room.kick' &&
            tracked.targetUsername &&
            (!tracked.room ||
              !this.duelConfig.arenaRoom ||
              tracked.room.trim().toLowerCase() === this.duelConfig.arenaRoom.trim().toLowerCase()) &&
            /(?:not_in_room|not_a_member|not_member|user_not_found|target_not_found|not in.*room|no such user|already.?kicked|target.?is.?not.?in|user.?left|invalid.?target|tidak (?:ada )?di(?: dalam)? room|bukan anggota)/i.test(
              tracked.error
            )
          ) {
            this.markTargetKicked(
              tracked.targetUsername,
              tracked.room || this.duelConfig.arenaRoom,
              bot,
              'job.target_gone',
              recvWallMs,
              recvPerfMs
            );
          }
        } else {
          tracked.status = 'pending';
        }
      }
      this.scheduleBroadcast();
      return;
    }

    if (type === 'wallet.balance.result') {
      const w = extractWallet(data);
      if (w) bot.wallet = w;
      bot.lastError = null;
      this.scheduleBroadcast();
      return;
    }

    if (type === 'wallet.transfer.result') {
      const w = extractWallet(data);
      if (w) bot.wallet = w;
      bot.lastError = null;
      this.resolvePendingFlatResult(bot.id, true);
      this.scheduleBroadcast();
      return;
    }
  }

  private resolvePendingFlatResult(senderBotId: string, success: boolean, errorMsg?: string): void {
    const idx = this.pendingFlatResults.findIndex((p) => p.senderBotId === senderBotId);
    if (idx === -1) return;
    const [item] = this.pendingFlatResults.splice(idx, 1);
    const row = this.flatRun.rows.find((r) => r.botId === item.botId);
    if (success) {
      this.flatRun.succeeded += 1;
      if (row) row.status = 'success';
    } else {
      this.flatRun.failed += 1;
      if (row) {
        row.status = 'failed';
        row.note = errorMsg;
      }
    }
    this.flatRun.progress = this.flatRun.succeeded + this.flatRun.failed;
    if (this.flatRun.progress >= this.flatRun.total && this.flatRun.total > 0) {
      this.flatRun.running = false;
    }
  }

  private failPendingFlatForSender(senderBotId: string, errorMsg: string): void {
    while (this.pendingFlatResults.some((p) => p.senderBotId === senderBotId)) {
      this.resolvePendingFlatResult(senderBotId, false, errorMsg);
    }
  }

  private pollJobStatus(botId: string, jobId: string, attempt: number): void {
    const delayMs = attempt === 1 ? 900 : 1800;
    const timer = setTimeout(() => {
      this.jobPollTimers.delete(timer);
      const bot = this.bots.get(botId);
      const job = this.jobs.get(jobId);
      if (!bot || !job || bot.status !== 'ready' || this.cancelKickRun) return;
      if (job.status === 'completed' || job.status === 'failed') return;
      if (attempt > 2) {
        job.status = 'timeout';
        job.updatedAt = nowIso();
        this.scheduleBroadcast();
        return;
      }
      this.sendFrame(bot, { type: 'job.get', job_id: jobId });
      this.pollJobStatus(botId, jobId, attempt + 1);
    }, delayMs);
    this.jobPollTimers.add(timer);
  }

  public joinRoom(botId: string, room: string): void {
    const bot = this.bots.get(botId) ?? (this.bankBot?.id === botId ? this.bankBot : undefined);
    if (!bot || bot.status !== 'ready') {
      throw new Error('Akun belum berstatus session.ready.');
    }
    const cleanRoom = room.trim();
    if (!cleanRoom) throw new Error('Nama room wajib diisi.');
    const roomLower = cleanRoom.toLowerCase();
    bot.manualLeaveRooms.delete(roomLower);
    bot.kickedFromRooms.delete(roomLower);
    this.sendFrame(bot, { type: 'room.join', room: cleanRoom });
  }

  public joinRoomAll(room: string): number {
    const cleanRoom = room.trim() || this.duelConfig.arenaRoom.trim();
    if (!cleanRoom) throw new Error('Nama room wajib diisi.');
    this.duelConfig.arenaRoom = cleanRoom;
    this.resetSuicideState(cleanRoom);
    const roomLower = cleanRoom.toLowerCase();
    let count = 0;
    for (const bot of this.bots.values()) {
      if (bot.status === 'ready') {
        bot.manualLeaveRooms.delete(roomLower);
        bot.kickedFromRooms.delete(roomLower);
        this.sendFrame(bot, { type: 'room.join', room: cleanRoom });
        count += 1;
      }
    }
    this.scheduleBroadcast();
    return count;
  }

  public leaveRoom(botId: string, room: string): void {
    const bot = this.bots.get(botId) ?? (this.bankBot?.id === botId ? this.bankBot : undefined);
    if (!bot || bot.status !== 'ready') throw new Error('Akun belum siap.');
    const cleanRoom = room.trim();
    const roomLower = cleanRoom.toLowerCase();
    bot.manualLeaveRooms.add(roomLower);
    bot.kickedFromRooms.add(roomLower);
    this.sendFrame(bot, { type: 'room.leave', room: cleanRoom });
  }

  public leaveRoomAll(room: string): number {
    const cleanRoom = room.trim() || this.duelConfig.arenaRoom.trim();
    this.stopKickAll(false);
    let count = 0;
    if (cleanRoom) {
      const roomLower = cleanRoom.toLowerCase();
      for (const bot of this.bots.values()) {
        if (bot.status === 'ready') {
          bot.manualLeaveRooms.add(roomLower);
          bot.kickedFromRooms.add(roomLower);
          this.sendFrame(bot, { type: 'room.leave', room: cleanRoom });
          count += 1;
        }
      }
    }
    this.duelConfig.targets = [];
    this.kickedTargets.clear();
    this.wingchunTriggeredKeys.clear();
    this.participantsByRoom.clear();
    this.pendingAutoTargetRooms.clear();
    this.clearPreviousDuelArtifacts(true);
    this.broadcastNow();
    return count;
  }

  private pickParticipantCandidates(roomLower: string, excludeIds?: Set<string>): InternalBotSession[] {
    const ready = Array.from(this.bots.values())
      .filter((b) => b.status === 'ready' && (!excludeIds || !excludeIds.has(b.id)))
      .sort((a, b) => (a.slotIndex ?? 999) - (b.slotIndex ?? 999));

    const inRoom = ready.filter(
      (b) =>
        !b.kickedFromRooms.has(roomLower) &&
        Array.from(b.joinedRooms).some((r) => r.toLowerCase() === roomLower)
    );
    const notJoinedYet = ready.filter((b) => {
      const isIn =
        !b.kickedFromRooms.has(roomLower) &&
        Array.from(b.joinedRooms).some((r) => r.toLowerCase() === roomLower);
      const kickedByEnemy = b.kickedFromRooms.has(roomLower) && !b.manualLeaveRooms.has(roomLower);
      return !isIn && !kickedByEnemy;
    });
    const bankCandidate =
      this.bankBot &&
      this.bankBot.status === 'ready' &&
      (!excludeIds || !excludeIds.has(this.bankBot.id))
        ? [this.bankBot]
        : [];
    const kickedTroops = ready.filter(
      (b) => b.kickedFromRooms.has(roomLower) && !b.manualLeaveRooms.has(roomLower)
    );

    return [...inRoom, ...notJoinedYet, ...bankCandidate, ...kickedTroops];
  }

  private tryNextParticipantsBot(roomLower: string, lastErr?: string): void {
    const state = this.participantsFetchState.get(roomLower);
    if (!state) return;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }

    const candidates = this.pickParticipantCandidates(roomLower, state.triedBotIds);
    if (candidates.length === 0 || state.attempts >= 11) {
      this.clearParticipantsFetchState(roomLower);
      const anyBot = Array.from(this.bots.values())[0] ?? this.bankBot;
      if (anyBot) {
        this.addLog('system', anyBot, 'duel.list_failed', {
          room: state.roomName,
          error: lastErr || 'room_snapshot_unavailable',
          message: `Gagal mengambil LIST USER di ${state.roomName}: server Mig33 menolak (${lastErr || 'room_snapshot_unavailable'}).`,
        });
      }
      return;
    }

    const nextBot = candidates[0];
    state.triedBotIds.add(nextBot.id);
    state.attempts += 1;
    this.sendFrame(nextBot, { type: 'room.participants', room: state.roomName });
    state.timer = setTimeout(() => {
      this.tryNextParticipantsBot(roomLower, lastErr);
    }, 350);
  }

  public fetchParticipants(room: string, botId?: string, autoDetectTargets = false): void {
    const cleanRoom = room.trim() || this.duelConfig.arenaRoom.trim();
    if (!cleanRoom) throw new Error('Nama room wajib diisi.');
    const roomLower = cleanRoom.toLowerCase();

    if (botId) {
      const chosen = this.bots.get(botId) ?? (this.bankBot?.id === botId ? this.bankBot : undefined);
      if (!chosen || chosen.status !== 'ready') {
        throw new Error('Tidak ada bot yang terhubung untuk memeriksa participant.');
      }
      if (autoDetectTargets) {
        this.duelConfig.arenaRoom = cleanRoom;
        this.duelConfig.targets = [];
        this.kickedTargets.clear();
        this.pendingAutoTargetRooms.add(roomLower);
        this.broadcastNow();
      }
      this.sendFrame(chosen, { type: 'room.participants', room: cleanRoom });
      return;
    }

    const candidates = this.pickParticipantCandidates(roomLower);
    if (candidates.length === 0) {
      throw new Error('Tidak ada bot yang terhubung untuk memeriksa participant.');
    }

    if (autoDetectTargets) {
      this.duelConfig.arenaRoom = cleanRoom;
      this.duelConfig.targets = [];
      this.kickedTargets.clear();
      for (const existingKey of Array.from(this.participantsByRoom.keys())) {
        if (existingKey.toLowerCase() !== roomLower) {
          this.participantsByRoom.delete(existingKey);
        }
      }
      this.pendingAutoTargetRooms.add(roomLower);
      this.broadcastNow();
    }

    this.clearParticipantsFetchState(roomLower);
    const primary = candidates[0];
    const triedBotIds = new Set<string>([primary.id]);

    const state = {
      roomName: cleanRoom,
      autoDetect: autoDetectTargets,
      triedBotIds,
      attempts: 1,
      timer: null as ReturnType<typeof setTimeout> | null,
      secondaryTimer: null as ReturnType<typeof setTimeout> | null,
    };
    this.participantsFetchState.set(roomLower, state);

    this.sendFrame(primary, { type: 'room.participants', room: cleanRoom });

    if (candidates.length > 1) {
      const noConfirmedInRoomYet = !Array.from(primary.joinedRooms).some(
        (r) => r.toLowerCase() === roomLower
      );
      if (noConfirmedInRoomYet) {
        const backup = candidates[1];
        state.secondaryTimer = setTimeout(() => {
          const active = this.participantsFetchState.get(roomLower);
          if (!active || active !== state) return;
          active.secondaryTimer = null;
          if (!active.triedBotIds.has(backup.id) && backup.status === 'ready') {
            active.triedBotIds.add(backup.id);
            active.attempts += 1;
            this.sendFrame(backup, { type: 'room.participants', room: cleanRoom });
          }
        }, 160);
      }

      state.timer = setTimeout(() => {
        this.tryNextParticipantsBot(roomLower);
      }, 350);
    }
  }

  private detectSquadTargets(participants: RoomParticipant[]): string[] {
    const uniqueCandidates: string[] = [];
    const seenCandidates = new Set<string>();
    for (const p of participants) {
      const uname = p.username.trim();
      if (!uname) continue;
      const lower = uname.toLowerCase();
      if (seenCandidates.has(lower) || this.isWhitelisted(uname)) continue;
      seenCandidates.add(lower);
      uniqueCandidates.push(uname);
    }

    if (uniqueCandidates.length < 10) return [];

    interface DigitCandidate {
      username: string;
      numValue: number;
      hasAffix: boolean;
    }

    const digitGroups = new Map<string, DigitCandidate[]>();
    for (const uname of uniqueCandidates) {
      const matches = Array.from(uname.matchAll(/\d+/g));
      if (matches.length === 0) continue;

      for (const m of matches) {
        const digits = m[0];
        const idx = m.index ?? 0;
        const prefix = uname.slice(0, idx).toLowerCase();
        const suffix = uname.slice(idx + digits.length).toLowerCase();
        const template = `${prefix}{N}${suffix}`;
        const list = digitGroups.get(template) ?? [];
        list.push({
          username: uname,
          numValue: Number.parseInt(digits, 10),
          hasAffix: prefix.length > 0 || suffix.length > 0,
        });
        digitGroups.set(template, list);
      }

      if (matches.length >= 2 && matches.every((m) => m[0] === matches[0][0])) {
        const repeatedTemplate = uname.toLowerCase().replace(/\d+/g, '{N}');
        const list = digitGroups.get(repeatedTemplate) ?? [];
        list.push({
          username: uname,
          numValue: Number.parseInt(matches[0][0], 10),
          hasAffix: /[a-z._-]/i.test(uname),
        });
        digitGroups.set(repeatedTemplate, list);
      }
    }

    const selected: string[] = [];
    const selectedLower = new Set<string>();
    const addSelected = (uname: string) => {
      const lower = uname.toLowerCase();
      if (!selectedLower.has(lower)) {
        selectedLower.add(lower);
        selected.push(uname);
      }
    };

    for (const rawList of digitGroups.values()) {
      const dedupMap = new Map<string, DigitCandidate>();
      for (const item of rawList) {
        const lower = item.username.toLowerCase();
        if (!dedupMap.has(lower)) dedupMap.set(lower, item);
      }
      const list = Array.from(dedupMap.values());
      if (list.length < 10) continue;

      list.sort((a, b) => a.numValue - b.numValue || a.username.localeCompare(b.username));

      const consecutiveRuns: DigitCandidate[][] = [];
      let currentRun: DigitCandidate[] = [list[0]];
      for (let i = 1; i < list.length; i++) {
        if (list[i].numValue === list[i - 1].numValue + 1) {
          currentRun.push(list[i]);
        } else {
          if (currentRun.length >= 10) consecutiveRuns.push(currentRun);
          currentRun = [list[i]];
        }
      }
      if (currentRun.length >= 10) consecutiveRuns.push(currentRun);

      if (consecutiveRuns.length > 0) {
        for (const run of consecutiveRuns) {
          for (const item of run) addSelected(item.username);
        }
      } else if (list[0].hasAffix) {
        for (const item of list) addSelected(item.username);
      }
    }

    // Fallback for 10+ non-numeric usernames sharing exact separator prefix (e.g., asu.a .. asu.j)
    const remaining = uniqueCandidates.filter((u) => !selectedLower.has(u.toLowerCase()));
    if (remaining.length >= 10) {
      const sepGroups = new Map<string, string[]>();
      for (const uname of remaining) {
        const match = /^([a-z0-9]{2,}[._-])(.+)$/i.exec(uname);
        if (match) {
          const key = `pre:${match[1].toLowerCase()}`;
          const list = sepGroups.get(key) ?? [];
          list.push(uname);
          sepGroups.set(key, list);
        }
      }
      for (const list of sepGroups.values()) {
        if (list.length >= 10) {
          const sorted = [...list].sort((a, b) => a.localeCompare(b));
          for (const u of sorted) addSelected(u);
        }
      }
    }

    return selected.slice(0, 10);
  }

  private isTargetKicked(targetUsername: string): boolean {
    const lower = targetUsername.trim().toLowerCase();
    return Boolean(lower) && this.kickedTargets.has(lower);
  }

  private isKickableTarget(targetUsername: string): boolean {
    const clean = targetUsername.trim();
    if (!clean) return false;
    if (this.isWhitelisted(clean)) return false;
    return !this.isTargetKicked(clean);
  }

  private markTargetKicked(
    targetUsername: string,
    room: string,
    bot: InternalBotSession,
    source = 'room.event',
    kickedAtMs = Date.now(),
    kickedPerfMs = getPerfNow()
  ): void {
    const clean = targetUsername.trim();
    if (!clean || this.isWhitelisted(clean)) return;
    const lower = clean.toLowerCase();
    const matchedTarget =
      this.duelConfig.targets.find((t) => t.toLowerCase() === lower) ??
      (this.activeKickTargetsLower.has(lower) ? clean : undefined);
    if (!matchedTarget) return;
    if (this.kickedTargets.has(lower)) return;

    this.kickedTargets.set(lower, matchedTarget);
    this.duelConfig.targets = this.duelConfig.targets.filter(
      (t) => t.toLowerCase() !== lower
    );

    const roomLower = room.trim().toLowerCase();
    const arenaLower = this.duelConfig.arenaRoom.trim().toLowerCase();
    for (const [key, roster] of this.participantsByRoom.entries()) {
      const keyLower = key.toLowerCase();
      if (
        (roomLower && keyLower === roomLower) ||
        (arenaLower && keyLower === arenaLower)
      ) {
        const filtered = roster.participants.filter(
          (p) => p.username.toLowerCase() !== lower
        );
        if (filtered.length !== roster.participants.length) {
          this.participantsByRoom.set(key, {
            ...roster,
            participants: filtered,
          });
        }
      }
    }

    this.recordDuelKickEvent(
      'enemy',
      matchedTarget,
      room,
      source,
      bot.username,
      kickedAtMs,
      kickedPerfMs
    );
    if (this.duelRun.running && !this.activeRunSwitchedToRotary && this.wingchunSwitchCheckHook) {
      this.wingchunSwitchCheckHook();
    }
    this.addLog('system', bot, 'duel.target_marked_kicked', {
      room,
      target_username: matchedTarget,
      message: `${matchedTarget} KICKED dan dihapus dari list USER & TARGET`,
    });
    this.scheduleBroadcast();
  }

  public unmarkTargetKicked(targetUsername: string): void {
    const lower = targetUsername.trim().toLowerCase();
    if (this.kickedTargets.delete(lower)) {
      this.scheduleBroadcast();
    }
  }

  private isWhitelisted(targetUsername: string): boolean {
    const lower = targetUsername.trim().toLowerCase();
    for (const bot of this.bots.values()) {
      if (bot.username.toLowerCase() === lower) return true;
    }
    if (this.bankBot && this.bankBot.username.toLowerCase() === lower) return true;
    return this.duelConfig.whitelist.some((w) => w.toLowerCase() === lower);
  }

  private getEffectiveSuicideMaxTargets(): number {
    const raw = Number(this.duelConfig.suicideMaxTargets);
    if (!Number.isFinite(raw) || raw < 1) return 2;
    return Math.max(1, Math.min(5, Math.floor(raw)));
  }

  private getSuicideState(): SuicideState {
    return {
      enabled: this.duelConfig.suicideEnabled === true,
      firstEnabled: this.duelConfig.suicideFirstEnabled !== false,
      secondEnabled: this.duelConfig.suicideSecondEnabled !== false,
      target1Username: this.duelConfig.suicideTarget1Username.trim(),
      target2Username: this.duelConfig.suicideTarget2Username.trim(),
      maxTargets: this.getEffectiveSuicideMaxTargets(),
      room: this.duelConfig.arenaRoom.trim() || this.suicideRoundRoomLower,
      detectedTargets: [...this.suicideDetectedTargets],
      suicidedTargets: [...this.suicideSuicidedTargets],
      blockedReason: this.suicideBlockedReason,
      updatedAtMs: this.suicideUpdatedAtMs,
    };
  }

  private resetSuicideState(nextRoom = ''): void {
    this.suicideRoundRoomLower = nextRoom.trim().toLowerCase();
    this.suicideDetectedTargets = [];
    this.suicideSuicidedTargets = [];
    this.suicideBlockedReason = null;
    this.suicideUpdatedAtMs = null;
    this.suicideLastUnnamedVoteAtMs = 0;
    this.suicideLastUnnamedVoteRoomLower = '';
  }

  public resetSuicideTracker(): SuicideState {
    this.resetSuicideState(this.duelConfig.arenaRoom);
    this.scheduleBroadcast();
    return this.getSuicideState();
  }

  private findTroopBotByUsername(username: string): InternalBotSession | undefined {
    const lower = username.trim().toLowerCase();
    if (!lower) return undefined;
    for (const bot of this.bots.values()) {
      if (bot.role === 'troop' && bot.username.toLowerCase() === lower) {
        return bot;
      }
    }
    return undefined;
  }

  private isSuicideSlotEnabled(slotIndex: number): boolean {
    if (slotIndex === 1) return this.duelConfig.suicideFirstEnabled !== false;
    if (slotIndex === 2) return this.duelConfig.suicideSecondEnabled !== false;
    return slotIndex >= 1 && slotIndex <= this.getEffectiveSuicideMaxTargets();
  }

  private resolveConfiguredSlotBot(
    slotIndex: number,
    fallbackBot?: InternalBotSession
  ): InternalBotSession | undefined {
    const configuredName =
      slotIndex === 1
        ? this.duelConfig.suicideTarget1Username.trim()
        : slotIndex === 2
          ? this.duelConfig.suicideTarget2Username.trim()
          : '';
    if (configuredName) {
      const configuredBot = this.findTroopBotByUsername(configuredName);
      if (configuredBot) return configuredBot;
    }
    return fallbackBot;
  }

  private executeSquadSelfKick(
    cleanRoom: string,
    targetBot: InternalBotSession,
    slotIndex: number,
    source: string
  ): number {
    const roomLower = cleanRoom.trim().toLowerCase();
    const targetLower = targetBot.username.trim().toLowerCase();

    if (
      !roomLower ||
      !targetLower ||
      targetBot.status !== 'ready' ||
      targetBot.kickedFromRooms.has(roomLower) ||
      targetBot.manualLeaveRooms.has(roomLower)
    ) {
      return 0;
    }

    const aliveTroopsInRoom = Array.from(this.bots.values()).filter(
      (b) =>
        b.role === 'troop' &&
        b.status === 'ready' &&
        !b.kickedFromRooms.has(roomLower) &&
        !b.manualLeaveRooms.has(roomLower)
    );
    if (aliveTroopsInRoom.length <= 2) {
      this.suicideBlockedReason = `Sisa skuad aktif tinggal ${aliveTroopsInRoom.length} (min aman > 2), self-kick dilewati.`;
      this.addLog('system', targetBot, 'duel.suicide_blocked', {
        room: cleanRoom,
        slot: slotIndex,
        target_username: targetBot.username,
        alive_count: aliveTroopsInRoom.length,
        reason: this.suicideBlockedReason,
      });
      return 0;
    }

    const helperBots = aliveTroopsInRoom
      .filter(
        (b) =>
          b.id !== targetBot.id &&
          b.username.toLowerCase() !== targetLower &&
          !this.isBotKickIsolated(b) &&
          Boolean(b.socket && b.socket.readyState === SOCKET_OPEN)
      )
      .sort((a, b) => (a.slotIndex ?? 999) - (b.slotIndex ?? 999));

    if (helperBots.length === 0) {
      this.suicideBlockedReason = `Tidak ada socket skuad sehat untuk self-kick ${targetBot.username}.`;
      this.addLog('system', targetBot, 'duel.suicide_blocked', {
        room: cleanRoom,
        slot: slotIndex,
        target_username: targetBot.username,
        reason: this.suicideBlockedReason,
      });
      return 0;
    }

    const nowPerf = getPerfNow();
    let dispatched = 0;

    for (const helper of helperBots) {
      if (this.isBotKickSuspended(helper, nowPerf)) continue;
      const safeLimit = this.getEffectiveKickLimit(helper);
      const effectiveWindowMs = this.getEffectiveKickWindowMs(helper);
      this.pruneExpiredKickTimestamps(helper.kickTimestamps, nowPerf, effectiveWindowMs);
      if (helper.kickTimestamps.length >= safeLimit) continue;
      if (helper.rateLimitHoldUntilPerfMs > nowPerf) continue;

      let q = this.pendingKickMeta.get(helper.id);
      if (!q) {
        q = [];
        this.pendingKickMeta.set(helper.id, q);
      }
      q.push({
        botId: helper.id,
        room: cleanRoom,
        targetUsername: targetBot.username,
        createdAt: Date.now(),
      });

      const sentOk = this.sendFrame(helper, {
        type: 'room.kick',
        room: cleanRoom,
        target_username: targetBot.username,
      });
      if (!sentOk) {
        q.pop();
        continue;
      }

      const selfSentPerf = getPerfNow();
      if (helper.firstKickSentAtPerfMs <= 0 || selfSentPerf - helper.firstKickSentAtPerfMs >= KICK_RATE_LIMIT_WINDOW_MS) {
        helper.firstKickSentAtPerfMs = selfSentPerf;
      }
      helper.kickTimestamps.push(selfSentPerf);
      helper.votesSent += 1;
      this.duelStats.totalVotesSent += 1;
      dispatched += 1;
    }

    if (dispatched > 0) {
      this.suicideBlockedReason = null;
      if (!this.suicideSuicidedTargets.some((u) => u.toLowerCase() === targetLower)) {
        this.suicideSuicidedTargets.push(targetBot.username);
      }
      this.suicideUpdatedAtMs = Date.now();
      this.addLog('system', targetBot, 'duel.suicide_selfkick', {
        room: cleanRoom,
        slot: slotIndex,
        target_username: targetBot.username,
        voters_dispatched: dispatched,
        source,
        message: `SELF-KICK #${slotIndex}: ${dispatched} socket vote kick ${targetBot.username} di ${cleanRoom}`,
      });
    }
    return dispatched;
  }

  public triggerManualSelfKickSlot(
    slot: 1 | 2,
    explicitUsername?: string
  ): { dispatched: number; targetUsername: string; suicideState: SuicideState } {
    const cleanRoom =
      this.duelConfig.arenaRoom.trim() ||
      Array.from(this.bots.values()).find((b) => b.joinedRooms.size > 0)?.joinedRooms.values().next()
        .value ||
      '';
    if (!cleanRoom) {
      throw new Error('Nama room belum diisi.');
    }
    const configuredForSlot =
      slot === 1
        ? this.duelConfig.suicideTarget1Username.trim()
        : this.duelConfig.suicideTarget2Username.trim();
    const detectedForSlot = this.suicideDetectedTargets[slot - 1] ?? '';
    const rawTarget = (explicitUsername?.trim() || configuredForSlot || detectedForSlot).trim();
    if (!rawTarget) {
      throw new Error(`Target #${slot} belum disetel atau belum terdeteksi dari vote musuh.`);
    }

    const targetBot = this.findTroopBotByUsername(rawTarget);
    if (!targetBot) {
      throw new Error(`Akun squad "${rawTarget}" tidak ditemukan atau belum login.`);
    }

    const roomLower = cleanRoom.toLowerCase();
    if (this.suicideRoundRoomLower && this.suicideRoundRoomLower !== roomLower) {
      this.resetSuicideState(cleanRoom);
    }
    this.suicideRoundRoomLower = roomLower;

    if (!this.suicideDetectedTargets.some((u) => u.toLowerCase() === targetBot.username.toLowerCase())) {
      if (this.suicideDetectedTargets.length < 2) {
        this.suicideDetectedTargets.push(targetBot.username);
      }
    }

    const dispatched = this.executeSquadSelfKick(cleanRoom, targetBot, slot, 'manual');
    this.scheduleBroadcast();
    if (dispatched <= 0) {
      throw new Error(
        this.suicideBlockedReason || `Gagal menjalankan self-kick ke ${targetBot.username}.`
      );
    }
    return {
      dispatched,
      targetUsername: targetBot.username,
      suicideState: this.getSuicideState(),
    };
  }

  private extractVoteTargetsFromText(text: string): string[] {
    if (!text) return [];
    const results: string[] = [];
    const seen = new Set<string>();
    const pushCandidate = (raw: string | undefined) => {
      if (!raw) return;
      const clean = raw.replace(/^@+/, '').replace(/[.,;:!?)'"]+$/g, '').trim();
      if (!clean) return;
      const lower = clean.toLowerCase();
      if (
        ['a', 'an', 'the', 'to', 'kick', 'vote', 'for', 'on', 'against', 'user', 'someone', 'member'].includes(
          lower
        )
      ) {
        return;
      }
      if (!seen.has(lower)) {
        seen.add(lower);
        results.push(clean);
      }
    };

    const patterns = [
      /(?:vote\s+(?:to\s+)?kick|voting\s+to\s+kick|kick\s+vote(?:\s+(?:for|on|against))?|voted\s+(?:to\s+)?kick|vote\s+kick(?:\s+(?:for|on|against))?|has\s+started\s+a\s+vote\s+to\s+kick|started\s+(?:a\s+)?kick\s+vote(?:\s+(?:for|on|against))?|nominat(?:ed|ing)\s+for\s+kick)\s+@?([a-z0-9_.-]+)/gi,
      /^\s*@?([a-z0-9_.-]+)\s+(?:is\s+being\s+voted|has\s+been\s+nominated\s+(?:to\s+be\s+kicked|for\s+kick)|sedang\s+di-?vote)/i,
    ];
    for (const re of patterns) {
      let match: RegExpExecArray | null;
      while ((match = re.exec(text)) !== null) {
        pushCandidate(match[1]);
        if (!re.global) break;
      }
    }

    if (results.length === 0) {
      const kickTailMatch = /\bkick\b([\s\S]*)$/i.exec(text);
      const tailText = kickTailMatch ? kickTailMatch[1] : '';
      if (tailText) {
        for (const ownBot of this.bots.values()) {
          if (ownBot.role === 'troop' && this.matchesExactUsername(tailText, ownBot.username)) {
            pushCandidate(ownBot.username);
          }
        }
      }
    }
    return results;
  }

  private extractEnemyVoteTargetSquadBots(
    objects: Record<string, unknown>[],
    texts: string[]
  ): InternalBotSession[] {
    const candidateNames: string[] = [];
    const initiatorLowerSet = new Set<string>();
    const targetKeys = [
      'target_username',
      'targetUsername',
      'kicked_username',
      'kickedUsername',
      'target',
      'nominee',
      'victim',
      'voted_username',
      'votedUsername',
      'kick_target',
      'kickTarget',
      'subject',
    ];
    const initiatorKeys = [
      'initiator',
      'starter',
      'started_by',
      'startedBy',
      'voter',
      'from',
      'by',
    ];

    for (const obj of objects) {
      if (!obj || typeof obj !== 'object') continue;
      for (const k of initiatorKeys) {
        const val = obj[k];
        if (typeof val === 'string' && val.trim()) {
          initiatorLowerSet.add(val.trim().toLowerCase());
        }
      }
      for (const k of targetKeys) {
        const val = obj[k];
        if (typeof val === 'string' && val.trim()) {
          candidateNames.push(val.trim());
        } else if (val && typeof val === 'object') {
          const nested = val as Record<string, unknown>;
          if (typeof nested.username === 'string' && nested.username.trim()) {
            candidateNames.push(nested.username.trim());
          }
          if (typeof nested.target_username === 'string' && nested.target_username.trim()) {
            candidateNames.push(nested.target_username.trim());
          }
        }
      }
      if (Array.isArray(obj.targets)) {
        for (const item of obj.targets) {
          if (typeof item === 'string' && item.trim()) {
            candidateNames.push(item.trim());
          } else if (item && typeof item === 'object') {
            const rec = item as Record<string, unknown>;
            const uname =
              (typeof rec.target_username === 'string' && rec.target_username) ||
              (typeof rec.username === 'string' && rec.username) ||
              '';
            if (uname.trim()) candidateNames.push(uname.trim());
          }
        }
      }
    }

    for (const t of texts) {
      if (typeof t === 'string' && t.trim()) {
        for (const u of this.extractVoteTargetsFromText(t)) {
          candidateNames.push(u);
        }
      }
    }

    if (candidateNames.length === 0) return [];

    // Ignore if initiated explicitly by one of our own bots
    for (const initLower of initiatorLowerSet) {
      for (const ownBot of this.bots.values()) {
        if (ownBot.username.toLowerCase() === initLower) {
          return [];
        }
      }
    }

    const matched: InternalBotSession[] = [];
    const seenIds = new Set<string>();
    for (const rawName of candidateNames) {
      const lower = rawName.trim().toLowerCase();
      if (!lower) continue;
      for (const ownBot of this.bots.values()) {
        if (
          ownBot.role === 'troop' &&
          ownBot.username.toLowerCase() === lower &&
          !seenIds.has(ownBot.id)
        ) {
          seenIds.add(ownBot.id);
          matched.push(ownBot);
        }
      }
    }
    return matched;
  }

  private handleUnnamedEnemyVoteStartInRoom(room: string, source: string): void {
    if (this.duelConfig.suicideEnabled !== true) return;
    const cleanRoom = room.trim() || this.duelConfig.arenaRoom.trim();
    if (!cleanRoom) return;
    const roomLower = cleanRoom.toLowerCase();
    const configuredLower = this.duelConfig.arenaRoom.trim().toLowerCase();
    if (configuredLower && roomLower !== configuredLower) return;

    const nowMs = Date.now();
    if (
      this.suicideLastUnnamedVoteRoomLower === roomLower &&
      nowMs - this.suicideLastUnnamedVoteAtMs < 4000
    ) {
      return;
    }

    if (this.suicideRoundRoomLower && this.suicideRoundRoomLower !== roomLower) {
      this.resetSuicideState(cleanRoom);
    }
    this.suicideRoundRoomLower = roomLower;

    const maxCap = this.getEffectiveSuicideMaxTargets();
    const nextSlot = this.suicideDetectedTargets.length + 1;
    if (nextSlot > maxCap) return;

    const configuredTargetName =
      nextSlot === 1
        ? this.duelConfig.suicideTarget1Username.trim()
        : this.duelConfig.suicideTarget2Username.trim();
    if (!configuredTargetName) return;

    const targetBot = this.findTroopBotByUsername(configuredTargetName);
    if (!targetBot) return;

    if (
      this.suicideDetectedTargets.some(
        (u) => u.toLowerCase() === targetBot.username.toLowerCase()
      )
    ) {
      return;
    }

    this.suicideLastUnnamedVoteAtMs = nowMs;
    this.suicideLastUnnamedVoteRoomLower = roomLower;
    this.suicideDetectedTargets.push(targetBot.username);
    this.suicideUpdatedAtMs = nowMs;

    if (this.isSuicideSlotEnabled(nextSlot)) {
      this.executeSquadSelfKick(cleanRoom, targetBot, nextSlot, `${source}:preset`);
    }
    this.scheduleBroadcast();
  }

  private handleEnemyKickTargetsInRoom(
    room: string,
    candidateBots: InternalBotSession[],
    source: string,
    alreadyKickedTargetLower?: string
  ): void {
    const cleanRoom = room.trim() || this.duelConfig.arenaRoom.trim();
    if (!cleanRoom || candidateBots.length === 0) return;
    const roomLower = cleanRoom.toLowerCase();
    const configuredLower = this.duelConfig.arenaRoom.trim().toLowerCase();
    if (configuredLower && roomLower !== configuredLower) return;

    if (this.suicideRoundRoomLower && this.suicideRoundRoomLower !== roomLower) {
      this.resetSuicideState(cleanRoom);
    }
    this.suicideRoundRoomLower = roomLower;

    const maxCap = this.getEffectiveSuicideMaxTargets();
    let changed = false;

    for (const targetBot of candidateBots) {
      const targetLower = targetBot.username.toLowerCase();
      const alreadyDetected = this.suicideDetectedTargets.some(
        (u) => u.toLowerCase() === targetLower
      );
      if (alreadyDetected) continue;

      if (this.suicideDetectedTargets.length >= maxCap) {
        break;
      }

      const slotIndex = this.suicideDetectedTargets.length + 1;
      const effectiveBot = this.resolveConfiguredSlotBot(slotIndex, targetBot) ?? targetBot;
      const effectiveLower = effectiveBot.username.toLowerCase();
      if (this.suicideDetectedTargets.some((u) => u.toLowerCase() === effectiveLower)) {
        continue;
      }

      this.suicideDetectedTargets.push(effectiveBot.username);
      this.suicideUpdatedAtMs = Date.now();
      changed = true;

      if (this.duelConfig.suicideEnabled !== true || !this.isSuicideSlotEnabled(slotIndex)) {
        continue;
      }
      if (alreadyKickedTargetLower && alreadyKickedTargetLower === effectiveLower) {
        continue;
      }
      this.executeSquadSelfKick(cleanRoom, effectiveBot, slotIndex, source);
    }

    if (changed) {
      this.scheduleBroadcast();
    }
  }

  private isBotSocketOpen(bot: InternalBotSession): boolean {
    return bot.status === 'ready' && Boolean(bot.socket && bot.socket.readyState === SOCKET_OPEN);
  }

  private maybeRecoverAdaptiveLimits(bot: InternalBotSession, nowPerf = getPerfNow()): void {
    const hasPenalty =
      bot.adaptiveKickLimitCap !== null ||
      bot.adaptiveExtraWindowMs > 0 ||
      bot.rateLimitHoldUntilPerfMs > 0;
    const anchor =
      bot.firstKickSentAtPerfMs > 0
        ? bot.firstKickSentAtPerfMs
        : Math.max(bot.lastRateLimitPenaltyAtPerfMs || 0, bot.lastKickRejectAtPerfMs || 0);
    if (anchor <= 0) return;
    if (nowPerf - anchor < KICK_RATE_LIMIT_WINDOW_MS) return;

    // 500ms has elapsed since the socket's first sendKick: fully recover anti-limit penalties
    if (hasPenalty) {
      bot.adaptiveKickLimitCap = null;
      bot.adaptiveExtraWindowMs = 0;
      bot.rateLimitHoldUntilPerfMs = 0;
      bot.kickRejectStreak = 0;
    }
    bot.firstKickSentAtPerfMs = 0;
  }

  private getEffectiveKickLimit(bot?: InternalBotSession, nowPerf = getPerfNow()): number {
    if (bot) {
      this.maybeRecoverAdaptiveLimits(bot, nowPerf);
    }
    const raw = Number(this.duelConfig.kickLimit);
    const configured =
      !Number.isFinite(raw) || raw < 1
        ? KICK_RATE_LIMIT_DEFAULT
        : Math.max(1, Math.min(KICK_RATE_LIMIT_MAX, Math.floor(raw)));
    if (bot && bot.adaptiveKickLimitCap !== null) {
      return Math.max(1, Math.min(configured, bot.adaptiveKickLimitCap));
    }
    return configured;
  }

  private computeServerJitterPadMs(bot: InternalBotSession, nowPerf = getPerfNow()): number {
    const penaltyAnchor =
      bot.firstKickSentAtPerfMs > 0
        ? bot.firstKickSentAtPerfMs
        : Math.max(bot.lastRateLimitPenaltyAtPerfMs || 0, bot.lastKickRejectAtPerfMs || 0);
    const withinPenaltyWindow =
      penaltyAnchor > 0 && nowPerf - penaltyAnchor < KICK_RATE_LIMIT_WINDOW_MS;
    const hasActivePenalty =
      withinPenaltyWindow &&
      (bot.adaptiveExtraWindowMs > 0 ||
        bot.adaptiveKickLimitCap !== null ||
        bot.lastKickRejectAtPerfMs > 0);

    let rttSpread = 0;
    if (bot.recentRttSamplesMs.length >= 2) {
      let minRtt = Number.POSITIVE_INFINITY;
      let maxRtt = 0;
      for (const s of bot.recentRttSamplesMs) {
        if (s < minRtt) minRtt = s;
        if (s > maxRtt) maxRtt = s;
      }
      rttSpread = Math.max(0, maxRtt - minRtt);
    }

    if (!hasActivePenalty) {
      // Tight /500ms burst window when healthy; only add minimal pad under severe RTT spikes
      return rttSpread > 80 ? Math.min(20, Math.round((rttSpread - 80) * 0.2)) : 0;
    }

    const oneWayJitter = rttSpread * 0.6;
    return Math.min(90, Math.max(25, Math.round(oneWayJitter * 1.2 + 20)));
  }

  private getEffectiveKickWindowMs(bot: InternalBotSession, nowPerf = getPerfNow()): number {
    this.maybeRecoverAdaptiveLimits(bot, nowPerf);
    return (
      KICK_RATE_LIMIT_WINDOW_MS +
      this.computeServerJitterPadMs(bot, nowPerf) +
      Math.max(0, bot.adaptiveExtraWindowMs || 0)
    );
  }

  private isBotKickSuspended(bot: InternalBotSession, nowPerf = getPerfNow()): boolean {
    return bot.kickSuspendedUntilPerfMs > nowPerf;
  }

  private pruneExpiredKickTimestamps(
    timestamps: number[],
    nowPerf: number,
    windowMs: number
  ): void {
    let drop = 0;
    const len = timestamps.length;
    while (drop < len) {
      const age = nowPerf - timestamps[drop];
      if (age < 0 || age >= windowMs) {
        drop += 1;
      } else {
        break;
      }
    }
    if (drop > 0) {
      timestamps.splice(0, drop);
    }
  }

  public kickSingle(
    botId: string,
    room: string,
    targetUsername: string,
    prebuiltFrame?: string
  ): void {
    const bot = this.bots.get(botId);
    if (!bot || bot.status !== 'ready') {
      throw new Error('Bot belum siap.');
    }
    const cleanRoom = room.trim();
    const cleanTarget = targetUsername.trim();
    if (!cleanRoom || !cleanTarget) {
      throw new Error('Nama room dan target username wajib diisi.');
    }
    const roomLower = cleanRoom.toLowerCase();
    if (bot.kickedFromRooms.has(roomLower)) {
      throw new Error(`${bot.username} sudah keluar/ter-kick dari room ${cleanRoom}.`);
    }
    if (this.isWhitelisted(cleanTarget)) {
      throw new Error(`${cleanTarget} ada di daftar whitelist / skuad sendiri.`);
    }
    if (this.isTargetKicked(cleanTarget)) {
      throw new Error(`${cleanTarget} sudah ter-kick dari room ${cleanRoom}.`);
    }
    const preNowPerf = getPerfNow();
    if (this.isBotKickSuspended(bot, preNowPerf)) {
      throw new Error(`${bot.username} dihentikan sementara karena peringatan suspend server.`);
    }
    const rejectCooldownMs = this.getBotRejectCooldownMs(bot, preNowPerf);
    if (rejectCooldownMs > 0) {
      throw new Error(
        `${bot.username} sedang diisolasi sementara (${Math.ceil(rejectCooldownMs)}ms) karena reject server.`
      );
    }
    if (bot.rateLimitHoldUntilPerfMs > preNowPerf) {
      throw new Error(
        `Kick rate-limit guard ${bot.username} aktif (${Math.ceil(bot.rateLimitHoldUntilPerfMs - preNowPerf)}ms).`
      );
    }

    const safeLimit = this.getEffectiveKickLimit(bot);
    const effectiveWindowMs = this.getEffectiveKickWindowMs(bot);
    this.pruneExpiredKickTimestamps(bot.kickTimestamps, preNowPerf, effectiveWindowMs);
    if (bot.kickTimestamps.length >= safeLimit) {
      throw new Error(
        `Kick limit ${bot.username} (${safeLimit}/${effectiveWindowMs}ms) tercapai. Menunggu jeda agar socket tidak suspend.`
      );
    }

    if (!bot.socket || bot.socket.readyState !== SOCKET_OPEN) {
      throw new Error(`Socket ${bot.username} tidak terbuka.`);
    }

    const isBurstMode = prebuiltFrame !== undefined && this.duelRun.running;
    let q = this.pendingKickMeta.get(bot.id);
    if (!q) {
      q = [];
      this.pendingKickMeta.set(bot.id, q);
    }
    q.push({ botId: bot.id, room: cleanRoom, targetUsername: cleanTarget, createdAt: Date.now() });

    if (prebuiltFrame !== undefined) {
      bot.socket.send(prebuiltFrame);
      if (!isBurstMode) {
        this.addLog('send', bot, 'room.kick', {
          type: 'room.kick',
          room: cleanRoom,
          target_username: cleanTarget,
        });
      }
    } else {
      const sentOk = this.sendFrame(bot, {
        type: 'room.kick',
        room: cleanRoom,
        target_username: cleanTarget,
      });
      if (!sentOk) {
        q.pop();
        throw new Error(`Socket ${bot.username} tidak terbuka.`);
      }
    }

    const sentPerf = getPerfNow();
    if (bot.firstKickSentAtPerfMs <= 0 || sentPerf - bot.firstKickSentAtPerfMs >= KICK_RATE_LIMIT_WINDOW_MS) {
      bot.firstKickSentAtPerfMs = sentPerf;
    }
    bot.kickTimestamps.push(sentPerf);

    if (!isBurstMode) {
      this.recentTargetsKickedCheck.set(
        `${roomLower}:${cleanTarget.toLowerCase()}`,
        Date.now()
      );
    }
    bot.votesSent += 1;
    this.duelStats.totalVotesSent += 1;
    if (!isBurstMode) {
      this.scheduleBroadcast();
    }
  }

  private cancellableSleep(
    ms: number,
    runToken: number
  ): Promise<void> {
    if (this.cancelKickRun || runToken !== this.kickRunToken) {
      return Promise.resolve();
    }
    const targetMs = Math.max(0, ms);
    if (targetMs <= 0) {
      return Promise.resolve();
    }

    const deadline = getPerfNow() + targetMs;
    const isNodeRuntime =
      typeof process !== 'undefined' &&
      typeof process.versions === 'object' &&
      Boolean(process.versions?.node);

    // On Node.js: use coarse timeout only for > 3ms, then hybrid setImmediate/micro-slice for sub-ms precision.
    if (isNodeRuntime) {
      if (targetMs >= 6) {
        const coarseMs = Math.floor(targetMs - 3.5);
        return new Promise((resolve) => {
          let done = false;
          let cancelBgTimer: (() => void) | null = null;
          const finish = () => {
            if (done) return;
            done = true;
            if (cancelBgTimer) {
              cancelBgTimer();
              cancelBgTimer = null;
            }
            this.activeKickSleepCleanups.delete(finish);
            resolve();
          };
          this.activeKickSleepCleanups.add(finish);
          const settlePrecise = () => {
            if (done || this.cancelKickRun || runToken !== this.kickRunToken) {
              finish();
              return;
            }
            const rem = deadline - getPerfNow();
            if (rem <= 0.15) {
              finish();
              return;
            }
            if (rem <= 1.2) {
              while (
                !done &&
                !this.cancelKickRun &&
                runToken === this.kickRunToken &&
                getPerfNow() < deadline
              ) {
                // sub-ms spin slice for exact kick pacing
              }
              finish();
              return;
            }
            setImmediate(settlePrecise);
          };
          cancelBgTimer = scheduleBgSafeTimeout(() => {
            cancelBgTimer = null;
            settlePrecise();
          }, Math.max(1, coarseMs));
        });
      }

      return new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          this.activeKickSleepCleanups.delete(finish);
          resolve();
        };
        this.activeKickSleepCleanups.add(finish);
        const step = () => {
          if (done || this.cancelKickRun || runToken !== this.kickRunToken) {
            finish();
            return;
          }
          const rem = deadline - getPerfNow();
          if (rem <= 0.12) {
            finish();
            return;
          }
          if (rem <= 1.1) {
            while (
              !done &&
              !this.cancelKickRun &&
              runToken === this.kickRunToken &&
              getPerfNow() < deadline
            ) {
              // sub-ms spin slice for exact kick pacing
            }
            finish();
            return;
          }
          setImmediate(step);
        };
        if (targetMs <= 1.1) {
          step();
        } else {
          setImmediate(step);
        }
      });
    }

    // For short / fractional delays (< 15 ms) in browsers, sleep most of the wait via Worker timer
    // and only micro-hop the final <= 3 ms so we never pin the UI thread at 100% CPU.
    if (targetMs < 15) {
      return new Promise((resolve) => {
        let done = false;
        let cancelPreSleep: (() => void) | null = null;
        let ch: MessageChannel | null = null;
        const finish = () => {
          if (done) return;
          done = true;
          if (cancelPreSleep) {
            cancelPreSleep();
            cancelPreSleep = null;
          }
          if (ch) {
            try {
              ch.port1.close();
              ch.port2.close();
            } catch {
              // ignore
            }
            ch = null;
          }
          this.activeKickSleepCleanups.delete(finish);
          resolve();
        };
        this.activeKickSleepCleanups.add(finish);

        const startMicroHops = () => {
          if (done || this.cancelKickRun || runToken !== this.kickRunToken || getPerfNow() >= deadline) {
            finish();
            return;
          }
          const g = globalThis as unknown as {
            setImmediate?: (cb: () => void) => void;
            MessageChannel?: typeof MessageChannel;
          };

          if (typeof g.setImmediate === 'function') {
            let hops = 0;
            const step = () => {
              hops += 1;
              if (
                done ||
                this.cancelKickRun ||
                runToken !== this.kickRunToken ||
                getPerfNow() >= deadline ||
                hops >= 64
              ) {
                finish();
              } else {
                g.setImmediate!(step);
              }
            };
            g.setImmediate!(step);
            return;
          }

          if (typeof g.MessageChannel === 'function') {
            ch = new g.MessageChannel!();
            let hops = 0;
            ch.port1.onmessage = () => {
              hops += 1;
              const rem = deadline - getPerfNow();
              if (
                done ||
                this.cancelKickRun ||
                runToken !== this.kickRunToken ||
                rem <= 0 ||
                hops >= 128
              ) {
                finish();
              } else if (rem > 4) {
                cancelPreSleep = scheduleBgSafeTimeout(() => {
                  cancelPreSleep = null;
                  if (!done) ch?.port2.postMessage(null);
                }, Math.floor(rem - 2));
              } else {
                ch!.port2.postMessage(null);
              }
            };
            ch.port2.postMessage(null);
            return;
          }

          cancelPreSleep = scheduleBgSafeTimeout(finish, Math.max(1, Math.ceil(deadline - getPerfNow())));
        };

        if (targetMs >= 5) {
          cancelPreSleep = scheduleBgSafeTimeout(() => {
            cancelPreSleep = null;
            startMicroHops();
          }, Math.floor(targetMs - 3));
        } else {
          startMicroHops();
        }
      });
    }

    return new Promise((resolve) => {
      let done = false;
      let cancelBgTimer: (() => void) | null = null;
      const cleanup = () => {
        if (done) return;
        done = true;
        if (cancelBgTimer) {
          cancelBgTimer();
          cancelBgTimer = null;
        }
        this.activeKickSleepCleanups.delete(cleanup);
        resolve();
      };
      this.activeKickSleepCleanups.add(cleanup);
      cancelBgTimer = scheduleBgSafeTimeout(cleanup, targetMs);
    });
  }

  private getSocketRateLimitWaitMs(bot: InternalBotSession, nowPerf = getPerfNow()): number {
    this.maybeRecoverAdaptiveLimits(bot, nowPerf);
    const holdRem = bot.rateLimitHoldUntilPerfMs > nowPerf ? bot.rateLimitHoldUntilPerfMs - nowPerf : 0;
    const safeLimit = this.getEffectiveKickLimit(bot, nowPerf);
    const effectiveWindowMs = this.getEffectiveKickWindowMs(bot, nowPerf);
    this.pruneExpiredKickTimestamps(bot.kickTimestamps, nowPerf, effectiveWindowMs);
    if (bot.kickTimestamps.length < safeLimit) {
      return holdRem;
    }
    const excessCount = bot.kickTimestamps.length - safeLimit + 1;
    const releaseIdx = Math.min(excessCount - 1, bot.kickTimestamps.length - 1);
    const releaseAnchor = bot.kickTimestamps[releaseIdx];
    const windowWait = Math.max(0, effectiveWindowMs - (nowPerf - releaseAnchor));
    return Math.max(holdRem, windowWait);
  }

  private async waitForSocketKickRateLimit(
    bot: InternalBotSession,
    runToken: number
  ): Promise<void> {
    while (
      !this.cancelKickRun &&
      runToken === this.kickRunToken &&
      bot.status === 'ready' &&
      !this.isBotKickSuspended(bot)
    ) {
      const waitMs = this.getSocketRateLimitWaitMs(bot);
      if (waitMs <= 0) {
        return;
      }
      if (this.activeDuelSession) {
        this.activeDuelSession.rateLimitWaitsCount += 1;
        this.activeDuelSession.rateLimitTotalWaitMs += waitMs;
      }
      await this.cancellableSleep(waitMs, runToken);
    }
  }

  private getBotRejectCooldownMs(bot: InternalBotSession, nowPerf = getPerfNow()): number {
    if (this.duelConfig.rejectIsolationEnabled === false) {
      return 0;
    }
    if (bot.kickCooldownUntilPerfMs <= nowPerf) {
      return 0;
    }
    return bot.kickCooldownUntilPerfMs - nowPerf;
  }

  private isBotKickIsolated(bot: InternalBotSession, nowPerf = getPerfNow()): boolean {
    return this.isBotKickSuspended(bot, nowPerf) || this.getBotRejectCooldownMs(bot, nowPerf) > 0;
  }

  private getShortestRejectCooldownMs(
    bots: InternalBotSession[],
    roomLower: string,
    nowPerf = getPerfNow()
  ): number {
    let shortest = Number.POSITIVE_INFINITY;
    for (const b of bots) {
      if (b.status !== 'ready' || b.kickedFromRooms.has(roomLower) || this.isBotKickSuspended(b, nowPerf)) {
        continue;
      }
      const rem = this.getBotRejectCooldownMs(b, nowPerf);
      if (rem <= 0) return 0;
      if (rem < shortest) shortest = rem;
    }
    return Number.isFinite(shortest) ? shortest : 0;
  }

  private clearBotRejectCooldown(botId: string): void {
    const existingTimer = this.rejectCooldownTimers.get(botId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.rejectCooldownTimers.delete(botId);
    }
    const bot = this.bots.get(botId);
    if (bot) {
      bot.kickCooldownUntilPerfMs = 0;
      bot.kickRejectStreak = 0;
      bot.lastKickRejectAtPerfMs = 0;
    }
  }

  private handleKickRateOrSuspendFeedback(bot: InternalBotSession, reason: string): void {
    if (bot.role !== 'troop') return;
    const nowPerf = getPerfNow();
    if (/\b(?:suspend|suspended|banned)\b/i.test(reason)) {
      bot.kickSuspendedUntilPerfMs = Math.max(bot.kickSuspendedUntilPerfMs, nowPerf + 60_000);
      this.addLog('system', bot, 'duel.socket_suspended', {
        reason: reason.slice(0, 140),
        pause_ms: 60_000,
      });
      this.scheduleBroadcast();
      return;
    }

    if (bot.firstKickSentAtPerfMs <= 0) {
      bot.firstKickSentAtPerfMs = nowPerf;
    }
    const currSafe = this.getEffectiveKickLimit(bot, nowPerf);
    bot.adaptiveKickLimitCap = Math.max(4, Math.floor(currSafe * 0.7));
    bot.adaptiveExtraWindowMs = Math.min(750, (bot.adaptiveExtraWindowMs || 0) + 125);
    bot.lastRateLimitPenaltyAtPerfMs = nowPerf;
    const recoveryAtPerfMs = bot.firstKickSentAtPerfMs + KICK_RATE_LIMIT_WINDOW_MS;
    bot.rateLimitHoldUntilPerfMs = Math.max(
      bot.rateLimitHoldUntilPerfMs,
      recoveryAtPerfMs > nowPerf ? recoveryAtPerfMs : nowPerf + KICK_RATE_LIMIT_WINDOW_MS
    );

    this.isolateBotOnKickReject(bot, reason);
  }

  private isolateBotOnKickReject(bot: InternalBotSession, reason: string): void {
    if (bot.role !== 'troop' || this.duelConfig.rejectIsolationEnabled === false) {
      return;
    }
    const nowPerf = getPerfNow();
    if (bot.lastKickRejectAtPerfMs > 0 && nowPerf - bot.lastKickRejectAtPerfMs > 12_000) {
      bot.kickRejectStreak = 0;
    }
    const withinDedupWindow =
      bot.lastKickRejectAtPerfMs > 0 && nowPerf - bot.lastKickRejectAtPerfMs < 150;
    if (!withinDedupWindow) {
      bot.kickRejectStreak = Math.min(4, bot.kickRejectStreak + 1);
    }

    const baseMs = Math.max(
      50,
      Math.min(500, Math.round(this.duelConfig.rejectCooldownMs ?? 500))
    );
    const mult =
      bot.kickRejectStreak <= 1
        ? 1
        : bot.kickRejectStreak === 2
          ? 1.75
          : bot.kickRejectStreak === 3
            ? 2.5
            : 3.5;
    const durationMs = Math.min(500, Math.max(50, Math.round(baseMs * mult)));
    bot.kickCooldownUntilPerfMs = Math.max(bot.kickCooldownUntilPerfMs, nowPerf + durationMs);
    bot.lastKickRejectAtPerfMs = nowPerf;

    const totalCooldownMs = Math.max(1, Math.round(bot.kickCooldownUntilPerfMs - nowPerf));
    const prevTimer = this.rejectCooldownTimers.get(bot.id);
    if (prevTimer) {
      clearTimeout(prevTimer);
    }
    const releaseTimer = setTimeout(() => {
      if (this.rejectCooldownTimers.get(bot.id) === releaseTimer) {
        this.rejectCooldownTimers.delete(bot.id);
        this.scheduleBroadcast();
      }
    }, totalCooldownMs + 35);
    this.rejectCooldownTimers.set(bot.id, releaseTimer);

    if (!withinDedupWindow) {
      this.addLog('system', bot, 'duel.socket_isolated', {
        cooldown_ms: totalCooldownMs,
        streak: bot.kickRejectStreak,
        reason: reason.slice(0, 140),
      });
    }
    this.scheduleBroadcast();
  }

  private clearWingchunTimers(): void {
    for (const timer of this.wingchunStateTimers) {
      clearTimeout(timer);
    }
    this.wingchunStateTimers.clear();
    this.wingchunTriggeredKeys.clear();
  }

  private wakeActiveKickSleeps(): void {
    for (const cleanup of Array.from(this.activeKickSleepCleanups)) {
      cleanup();
    }
    this.activeKickSleepCleanups.clear();
  }

  private extractListTargetFromKickState(
    objects: Record<string, unknown>[],
    texts: string[]
  ): string | null {
    const targetList = this.duelConfig.targets;
    if (!targetList || targetList.length === 0) return null;

    const targetMap = new Map<string, string>();
    for (const t of targetList) {
      const clean = t.trim();
      if (!clean) continue;
      if (this.isWhitelisted(clean) || this.isTargetKicked(clean)) continue;
      targetMap.set(clean.toLowerCase(), clean);
    }
    if (targetMap.size === 0) return null;

    const candidateNames: string[] = [];
    const initiatorLowerSet = new Set<string>();
    const targetKeys = [
      'target_username',
      'targetUsername',
      'kicked_username',
      'kickedUsername',
      'target',
      'nominee',
      'victim',
      'voted_username',
      'votedUsername',
      'kick_target',
      'kickTarget',
      'subject',
    ];
    const initiatorKeys = [
      'initiator',
      'starter',
      'started_by',
      'startedBy',
      'voter',
      'from',
      'by',
    ];

    for (const obj of objects) {
      if (!obj || typeof obj !== 'object') continue;
      for (const k of initiatorKeys) {
        const val = obj[k];
        if (typeof val === 'string' && val.trim()) {
          initiatorLowerSet.add(val.trim().toLowerCase());
        }
      }
      for (const k of targetKeys) {
        const val = obj[k];
        if (typeof val === 'string' && val.trim()) {
          candidateNames.push(val.trim());
        } else if (val && typeof val === 'object') {
          const nested = val as Record<string, unknown>;
          if (typeof nested.username === 'string' && nested.username.trim()) {
            candidateNames.push(nested.username.trim());
          }
          if (typeof nested.target_username === 'string' && nested.target_username.trim()) {
            candidateNames.push(nested.target_username.trim());
          }
        }
      }
      if (Array.isArray(obj.targets)) {
        for (const item of obj.targets) {
          if (typeof item === 'string' && item.trim()) {
            candidateNames.push(item.trim());
          } else if (item && typeof item === 'object') {
            const rec = item as Record<string, unknown>;
            const uname =
              (typeof rec.target_username === 'string' && rec.target_username) ||
              (typeof rec.username === 'string' && rec.username) ||
              '';
            if (uname.trim()) candidateNames.push(uname.trim());
          }
        }
      }
    }

    for (const rawName of candidateNames) {
      const matched = targetMap.get(rawName.trim().toLowerCase());
      if (matched) return matched;
    }

    const combinedText = texts.filter(Boolean).join(' ');
    if (combinedText) {
      for (const [lowerName, canonical] of targetMap.entries()) {
        if (initiatorLowerSet.has(lowerName)) continue;
        const escaped = lowerName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(`(^|[^a-zA-Z0-9_])${escaped}([^a-zA-Z0-9_]|$)`, 'i');
        if (re.test(combinedText)) {
          return canonical;
        }
      }
    }
    return null;
  }

  private scheduleWingchunAllSocketKick(
    room: string,
    targetUsername: string,
    sourceType: string
  ): void {
    if (this.duelConfig.kickMethod !== 'wingchun' || this.activeRunSwitchedToRotary) return;
    const cleanRoom = room.trim();
    const cleanTarget = targetUsername.trim();
    if (!cleanRoom || !cleanTarget) return;
    const configuredRoomLower = this.duelConfig.arenaRoom.trim().toLowerCase();
    const roomLower = cleanRoom.toLowerCase();
    if (configuredRoomLower && roomLower !== configuredRoomLower) return;
    if (!this.isKickableTarget(cleanTarget)) return;

    const delayWingchunMs = Math.max(0, Number(this.duelConfig.delayWingchunMs ?? 2000) || 0);
    const dedupeWindowMs = Math.max(2500, delayWingchunMs + 500);
    const pruneAfterMs = Math.max(10_000, delayWingchunMs + 5_000);

    const nowWall = Date.now();
    for (const [k, ts] of this.wingchunTriggeredKeys.entries()) {
      if (nowWall - ts > pruneAfterMs) {
        this.wingchunTriggeredKeys.delete(k);
      }
    }
    const dedupeKey = `${roomLower}:${cleanTarget.toLowerCase()}`;
    const lastFired = this.wingchunTriggeredKeys.get(dedupeKey);
    if (lastFired !== undefined && nowWall - lastFired < dedupeWindowMs) {
      return;
    }
    this.wingchunTriggeredKeys.set(dedupeKey, nowWall);

    const fireAllSockets = () => {
      if (this.duelConfig.kickMethod !== 'wingchun' || this.activeRunSwitchedToRotary) return;
      const activeRoomLower = this.duelConfig.arenaRoom.trim().toLowerCase();
      if (activeRoomLower && activeRoomLower !== roomLower) return;
      if (!this.isKickableTarget(cleanTarget)) return;

      const openBots = Array.from(this.bots.values())
        .filter(
          (b) =>
            this.isBotSocketOpen(b) &&
            !b.kickedFromRooms.has(roomLower) &&
            !this.isBotKickSuspended(b) &&
            !this.isBotKickIsolated(b)
        )
        .sort((a, b) => (a.slotIndex ?? 999) - (b.slotIndex ?? 999));

      if (openBots.length === 0) return;

      const frame = JSON.stringify({
        type: 'room.kick',
        room: cleanRoom,
        target_username: cleanTarget,
      });

      let dispatched = 0;
      for (const bot of openBots) {
        try {
          this.kickSingle(bot.id, cleanRoom, cleanTarget, frame);
          dispatched += 1;
          if (this.duelRun.running) {
            this.duelRun.sent += 1;
          }
        } catch {
          // skip socket blocked by rate-limit / isolation / closed
        }
      }

      if (dispatched > 0) {
        this.addLog('system', openBots[0], 'wingchun.triggered', {
          room: cleanRoom,
          target: cleanTarget,
          delayMs: delayWingchunMs,
          sockets: dispatched,
          source: sourceType,
        });
        this.scheduleBroadcast();
      }
    };

    if (delayWingchunMs <= 0) {
      fireAllSockets();
      return;
    }

    const timer = setTimeout(() => {
      this.wingchunStateTimers.delete(timer);
      fireAllSockets();
    }, delayWingchunMs);
    this.wingchunStateTimers.add(timer);
  }

  public stopKickAll(broadcast = true): void {
    this.kickRunToken += 1;
    this.cancelKickRun = true;
    this.activeRunSwitchedToRotary = false;
    this.wingchunSwitchCheckHook = null;
    this.duelRun.running = false;
    this.clearWingchunTimers();
    this.wakeActiveKickSleeps();
    this.clearAllJobPollTimers();
    this.pendingKickMeta.clear();
    this.finalizeActiveDuelSession();
    this.flushDeferredBurstWork(false);
    if (broadcast) {
      this.broadcastNow();
    }
  }

  private pickRotaryStarterBotIndex(
    bots: InternalBotSession[],
    leadByBotId: Map<string, number>
  ): number {
    if (bots.length <= 1) return 0;
    let fastestBotIdx = 0;
    let bestBotScore = Number.POSITIVE_INFINITY;
    for (let idx = 0; idx < bots.length; idx++) {
      const b = bots[idx];
      const lead = leadByBotId.get(b.id) ?? 999;
      let jitter = 5;
      if (b.recentRttSamplesMs.length >= 2) {
        const sMin = Math.min(...b.recentRttSamplesMs);
        const sMax = Math.max(...b.recentRttSamplesMs);
        let diffSum = 0;
        for (let si = 1; si < b.recentRttSamplesMs.length; si++) {
          diffSum += Math.abs(b.recentRttSamplesMs[si] - b.recentRttSamplesMs[si - 1]);
        }
        const avgDiff = diffSum / (b.recentRttSamplesMs.length - 1);
        jitter = (sMax - sMin) * 0.25 + avgDiff * 0.25;
      }
      const score = lead + jitter * 0.5;
      if (score < bestBotScore) {
        bestBotScore = score;
        fastestBotIdx = idx;
      }
    }
    return fastestBotIdx;
  }

  private computeSquadRttPreFirePlan(readyBots?: InternalBotSession[]): {
    maxLeadMs: number;
    minOneWayMs: number;
    leadByBotId: Map<string, number>;
  } {
    const roomLower = this.duelConfig.arenaRoom.trim().toLowerCase();
    const bots =
      readyBots ??
      Array.from(this.bots.values())
        .filter(
          (b) => this.isBotSocketOpen(b) && (!roomLower || !b.kickedFromRooms.has(roomLower))
        )
        .sort((a, b) => (a.slotIndex ?? 999) - (b.slotIndex ?? 999));

    const oneWayByBotId = new Map<string, number>();
    const knownOneWays: number[] = [];

    for (const bot of bots) {
      let oneWay: number | null = null;
      if (bot.recentRttSamplesMs.length >= 3) {
        const sorted = [...bot.recentRttSamplesMs].sort((a, b) => a - b);
        const lowQuartile = sorted[Math.floor(sorted.length * 0.25)] ?? sorted[0];
        const latest = bot.latencyExactMs ?? bot.latencyMs ?? lowQuartile;
        const smoothedRtt = latest * 0.55 + lowQuartile * 0.45;
        oneWay = Math.min(this.getReliableOneWayNetMs(bot) + 5, smoothedRtt / 2);
      } else {
        const rawRtt = bot.latencyExactMs ?? bot.latencyMs;
        if (rawRtt !== null && Number.isFinite(rawRtt) && rawRtt > 0) {
          oneWay = Math.min(this.getReliableOneWayNetMs(bot) + 5, rawRtt / 2);
        }
      }
      if (oneWay !== null && Number.isFinite(oneWay) && oneWay > 0) {
        oneWayByBotId.set(bot.id, oneWay);
        knownOneWays.push(oneWay);
      }
    }

    const leadByBotId = new Map<string, number>();
    if (knownOneWays.length < 2) {
      return {
        maxLeadMs: 0,
        minOneWayMs: knownOneWays[0] ?? 0,
        leadByBotId,
      };
    }

    const minOneWayMs = Math.min(...knownOneWays);
    let maxLeadMs = 0;

    for (const bot of bots) {
      const oneWay = oneWayByBotId.get(bot.id);
      if (oneWay === undefined) {
        leadByBotId.set(bot.id, 0);
        continue;
      }
      const lead = Math.min(MAX_RTT_PREFIRE_SPREAD_MS, Math.max(0, oneWay - minOneWayMs));
      leadByBotId.set(bot.id, lead);
      if (lead > maxLeadMs) {
        maxLeadMs = lead;
      }
    }

    if (maxLeadMs < 0.2) {
      return {
        maxLeadMs: 0,
        minOneWayMs,
        leadByBotId: new Map<string, number>(),
      };
    }

    if (
      this.duelConfig.kickMethod === 'rotary' &&
      bots.length > 0
    ) {
      const nonIsolated = bots.filter((b) => !this.isBotKickIsolated(b));
      const starterPool = nonIsolated.length > 0 ? nonIsolated : bots;
      const starterIdx = this.pickRotaryStarterBotIndex(starterPool, leadByBotId);
      const starterLeadMs = leadByBotId.get(starterPool[starterIdx]?.id ?? '') ?? 0;
      return {
        maxLeadMs: starterLeadMs,
        minOneWayMs,
        leadByBotId,
      };
    }

    return {
      maxLeadMs,
      minOneWayMs,
      leadByBotId,
    };
  }

  private getSquadRttPreFireLeadMs(): number {
    return this.computeSquadRttPreFirePlan().maxLeadMs;
  }

  public async startKickAll(
    overrideConfig?: Partial<DuelKickSettings>,
    countdownAnchorPerfMs?: number
  ): Promise<{ started: boolean }> {
    if (overrideConfig) {
      this.updateDuelConfig(overrideConfig);
    }

    const room = this.duelConfig.arenaRoom.trim();
    if (!room) throw new Error('Nama room wajib diisi.');

    const seenTargetLower = new Set<string>();
    const nonWhitelisted: string[] = [];
    for (const raw of this.duelConfig.targets) {
      const clean = raw.trim();
      if (!clean || this.isWhitelisted(clean)) continue;
      const lower = clean.toLowerCase();
      if (seenTargetLower.has(lower)) continue;
      seenTargetLower.add(lower);
      nonWhitelisted.push(clean);
    }
    if (nonWhitelisted.length === 0) {
      throw new Error('Daftar TARGET kosong. Pilih user atau tambahkan target terlebih dahulu.');
    }
    const rawTargets = nonWhitelisted.filter((t) => this.isKickableTarget(t));
    if (rawTargets.length === 0) {
      throw new Error('Semua target pada daftar TARGET sudah berstatus KICKED.');
    }

    const roomLower = room.toLowerCase();
    const allReadyBots = Array.from(this.bots.values())
      .filter((b) => this.isBotSocketOpen(b))
      .sort((a, b) => (a.slotIndex ?? 999) - (b.slotIndex ?? 999));

    if (allReadyBots.length === 0) {
      throw new Error('Tidak ada akun troop yang memiliki koneksi socket terbuka (session.ready).');
    }

    const readyBots = allReadyBots.filter((b) => !b.kickedFromRooms.has(roomLower));
    if (readyBots.length === 0) {
      throw new Error(`Semua akun skuad sudah keluar/ter-kick dari room ${room}. Tekan ENTER ALL dulu.`);
    }

    // Abort any leftover loop cleanly and wipe previous duel queue spam before starting
    this.kickRunToken += 1;
    const runToken = this.kickRunToken;
    for (const cleanup of Array.from(this.activeKickSleepCleanups)) {
      cleanup();
    }
    this.activeKickSleepCleanups.clear();
    this.clearAllJobPollTimers();
    if (this.broadcastTimer) {
      clearTimeout(this.broadcastTimer);
      this.broadcastTimer = null;
    }
    this.deferredBurstLogs = [];
    this.deferredJobPolls = [];
    this.jobs.clear();
    this.jobOrder = [];
    this.pendingKickMeta.clear();
    this.pendingMsgMeta.clear();
    this.recentTargetsKickedCheck.clear();

    this.cancelKickRun = false;
    this.activeRunSwitchedToRotary = false;
    const limit = this.getEffectiveKickLimit();
    const isAutoLoop =
      this.duelConfig.kickMethod === 'wingchun' || this.duelConfig.autoLoop === true;
    const configuredLoopCount = Math.max(1, this.duelConfig.loopCount || 1);
    const totalLoops = isAutoLoop ? AUTO_LOOP_SAFETY_MAX : configuredLoopCount;
    const kickNowMs = Date.now();
    const kickNowPerfMs = getPerfNow();
    this.burstQuietUntilPerfMs = kickNowPerfMs + 900;

    // Bersihkan timestamp kadaluarsa & pulihkan penalti lama agar kuota /500ms bersih sebelum burst dimulai
    for (const b of readyBots) {
      this.maybeRecoverAdaptiveLimits(b, kickNowPerfMs);
      this.pruneExpiredKickTimestamps(b.kickTimestamps, kickNowPerfMs, this.getEffectiveKickWindowMs(b, kickNowPerfMs));
    }

    // Refresh rolling RTT samples from live open-socket bots so stale login spikes don't bloat pacing
    const freshLiveRtts = readyBots
      .map((b) => b.latencyMs)
      .filter((v): v is number => v !== null && Number.isFinite(v) && v >= 0)
      .map((v) => Math.round(v));
    if (freshLiveRtts.length > 0) {
      this.recentRttSamples = freshLiveRtts;
    }

    const readyBotIdsSig = readyBots.map((b) => b.id).join(',');
    const canReuseWarmPlan =
      this.preWarmedKickState &&
      this.preWarmedKickState.roomLower === roomLower &&
      this.preWarmedKickState.botIdsSig === readyBotIdsSig &&
      kickNowPerfMs - this.preWarmedKickState.warmedAtPerfMs < 2_500;
    const preFirePlan = canReuseWarmPlan
      ? this.preWarmedKickState!.preFirePlan
      : this.computeSquadRttPreFirePlan(readyBots);
    const resolvedAnchorPerfMs =
      countdownAnchorPerfMs !== undefined
        ? countdownAnchorPerfMs
        : preFirePlan.maxLeadMs > 0
          ? kickNowPerfMs + preFirePlan.maxLeadMs
          : kickNowPerfMs;

    const expectedEarliestFirePerfMs = resolvedAnchorPerfMs - preFirePlan.maxLeadMs;
    const rawWakeupLagMs = Math.max(0, kickNowPerfMs - expectedEarliestFirePerfMs);
    const measuredWakeupLagMs =
      countdownAnchorPerfMs !== undefined && rawWakeupLagMs <= 150
        ? this.roundTenths(rawWakeupLagMs)
        : null;
    if (measuredWakeupLagMs !== null) {
      this.lastObservedWakeupLagMs =
        this.lastObservedWakeupLagMs !== null
          ? this.roundTenths(this.lastObservedWakeupLagMs * 0.5 + measuredWakeupLagMs * 0.5)
          : measuredWakeupLagMs;
    }

    const canReuseCountdownSession =
      this.activeDuelSession &&
      this.activeDuelSession.room.toLowerCase() === roomLower &&
      this.activeDuelSession.kickAllTriggeredAtMs === null &&
      kickNowMs - this.activeDuelSession.startedAtMs < 120_000;

    const session = canReuseCountdownSession
      ? this.activeDuelSession!
      : this.createDuelSession(room, kickNowMs, kickNowPerfMs);
    session.kickAllTriggeredAtMs = kickNowMs;
    session.kickAllTriggeredAtPerfMs = kickNowPerfMs;
    session.kickWakeupLagMs = measuredWakeupLagMs ?? this.lastObservedWakeupLagMs;
    session.endedAtMs = null;
    session.effectiveWindowMs = this.getSessionEffectiveWindowMs();
    // Union active ready/target sets with already-recorded kicked usernames so early auto-removed targets stay counted
    const squadNameSet = new Set<string>();
    for (const bot of readyBots) {
      const lower = bot.username.trim().toLowerCase();
      if (lower) squadNameSet.add(lower);
    }
    for (const ev of session.squadKicked) {
      const lower = ev.username.trim().toLowerCase();
      if (lower) squadNameSet.add(lower);
    }
    const enemyNameSet = new Set<string>();
    for (const target of nonWhitelisted) {
      const lower = target.trim().toLowerCase();
      if (lower) enemyNameSet.add(lower);
    }
    for (const ev of session.enemyKicked) {
      const lower = ev.username.trim().toLowerCase();
      if (lower && !this.isWhitelisted(lower)) enemyNameSet.add(lower);
    }
    session.squadTotal = squadNameSet.size;
    session.enemyTotal = enemyNameSet.size;
    session.totalVotesSentSnapshot = null;
    session.jobsSucceededSnapshot = null;
    session.jobsFailedSnapshot = null;
    session.rateLimitWaitsCount = 0;
    session.rateLimitTotalWaitMs = 0;
    session.rateLimitRejections = 0;
    session.loopsExecuted = 0;
    session.usedConfig = {
      timerKickAllMs: Math.max(0, this.duelConfig.timerKickAllMs || 0),
      kickLimit: limit,
      delaySocketMs: Math.max(0, this.duelConfig.delaySocketMs || 0),
      delaySocketWingchunMs: Math.max(0, this.duelConfig.delaySocketWingchunMs ?? 10),
      delayTargetMs: Math.max(0, this.duelConfig.delayTargetMs || 0),
      delayWingchunMs: Math.max(0, this.duelConfig.delayWingchunMs ?? 2000),
      loopCount: configuredLoopCount,
      autoLoop: isAutoLoop,
      kickMethod: this.duelConfig.kickMethod === 'rotary' ? 'rotary' : 'wingchun',
      socketDelayApply: Math.max(1, Math.min(5, Math.floor(this.duelConfig.socketDelayApply || 1))),
      targetDelayApply: Math.max(1, Math.min(5, Math.floor(this.duelConfig.targetDelayApply || 1))),
    };

    this.duelRun = {
      running: true,
      sent: 0,
      limit,
      currentLoop: 0,
      totalLoops,
      autoLoop: isAutoLoop,
      startedAt: nowIso(),
    };
    this.scheduleBroadcast();

    if (preFirePlan.maxLeadMs >= 0.5) {
      const slotOffsetsMs: Record<string, number> = {};
      for (const bot of readyBots) {
        const lead = preFirePlan.leadByBotId.get(bot.id) ?? 0;
        slotOffsetsMs[bot.username] = this.roundTenths(lead);
      }
      this.addLog('system', readyBots[0], 'duel.rtt_prefire', {
        mode: countdownAnchorPerfMs !== undefined ? 'countdown_early_prefire' : 'manual_sync',
        max_lead_ms: this.roundTenths(preFirePlan.maxLeadMs),
        min_oneway_ms: this.roundTenths(preFirePlan.minOneWayMs),
        prefire_offsets_ms: slotOffsetsMs,
      });
    }

    this.activeKickTargetsLower = new Set(rawTargets.map((t) => t.toLowerCase()));
    void this.executeKickLoop(
      room,
      rawTargets,
      totalLoops,
      runToken,
      resolvedAnchorPerfMs,
      preFirePlan.leadByBotId
    );

    if (!this.broadcastTimer) {
      this.broadcastTimer = setTimeout(() => {
        this.broadcastTimer = null;
        if (this.duelRun.running && runToken === this.kickRunToken) {
          this.broadcastNow();
        }
      }, 25);
    }

    return { started: true };
  }

  private async executeKickLoop(
    room: string,
    rawTargets: string[],
    totalLoops: number,
    runToken: number,
    anchorPerfMs = getPerfNow(),
    preFireLeadByBotId = new Map<string, number>()
  ): Promise<void> {
    const cfg = this.duelConfig;
    const roomLower = room.toLowerCase();
    const readyBots = Array.from(this.bots.values())
      .filter((b) => this.isBotSocketOpen(b) && !b.kickedFromRooms.has(roomLower))
      .sort((a, b) => (a.slotIndex ?? 999) - (b.slotIndex ?? 999));

    const seenSanitized = new Set<string>();
    const validTargets: string[] = [];
    for (const raw of rawTargets) {
      const clean = raw.trim();
      if (!clean || !this.isKickableTarget(clean)) continue;
      const lower = clean.toLowerCase();
      if (seenSanitized.has(lower)) continue;
      seenSanitized.add(lower);
      validTargets.push(clean);
    }
    this.activeKickTargetsLower = new Set(validTargets.map((t) => t.toLowerCase()));

    if (readyBots.length > 0 && validTargets.length > 0) {
      // Reuse pre-warmed JSON frames whenever available to avoid serialization overhead at burst start
      const warmFrames =
        this.preWarmedKickState && this.preWarmedKickState.roomLower === roomLower
          ? this.preWarmedKickState.frames
          : null;
      const prebuiltKickFrames = new Map<string, string>();
      for (const t of validTargets) {
        prebuiltKickFrames.set(
          t,
          warmFrames?.get(t) ??
            JSON.stringify({
              type: 'room.kick',
              room,
              target_username: t,
            })
        );
      }

      const loopOrderCache = new Map<number, string[]>();
      const getOrderedTargetsForLoop = (loop: number): string[] => {
        const cached = loopOrderCache.get(loop);
        if (cached) {
          return cached.filter((t) => this.isKickableTarget(t));
        }
        const active = validTargets.filter((t) => this.isKickableTarget(t));
        if (active.length === 0) return [];
        const ordered = orderTargets(active, cfg.targetOrder);
        loopOrderCache.set(loop, ordered);
        if (loopOrderCache.size > 4) {
          const oldestKey = loopOrderCache.keys().next().value;
          if (oldestKey !== undefined) {
            loopOrderCache.delete(oldestKey);
          }
        }
        return ordered;
      };

      const kickMethod: KickMethod = cfg.kickMethod === 'rotary' ? 'rotary' : 'wingchun';
      const socketApplyEvery = Math.max(1, Math.min(5, Math.floor(cfg.socketDelayApply || 1)));
      const targetApplyEvery = Math.max(1, Math.min(5, Math.floor(cfg.targetDelayApply || 1)));
      const sockDelay = Math.max(0, cfg.delaySocketMs || 0);
      const wingchunSockDelay = Math.max(0, cfg.delaySocketWingchunMs ?? 10);
      const targetDelay = Math.max(0, cfg.delayTargetMs || 0);
      const switchAfterKicks = Math.max(
        0,
        Math.min(100, Math.floor(cfg.wingchunSwitchAfterKicks ?? 0))
      );
      let switchedToRotary = false;
      let rotaryStartLoop = 1;
      const isAutoLoop = cfg.autoLoop === true || totalLoops >= AUTO_LOOP_SAFETY_MAX;
      const loopStartPerfMs = getPerfNow();
      let lastAutoParticipantsSyncPerfMs = loopStartPerfMs;
      const maybeSyncAutoLoopParticipants = (_loop: number) => {
        if (!isAutoLoop || this.cancelKickRun || runToken !== this.kickRunToken) {
          return;
        }
        const nowSyncPerf = getPerfNow();
        if (nowSyncPerf - loopStartPerfMs < 650) {
          return;
        }
        if (nowSyncPerf - lastAutoParticipantsSyncPerfMs < 1200) {
          return;
        }
        lastAutoParticipantsSyncPerfMs = nowSyncPerf;
        try {
          this.fetchParticipants(room);
        } catch {
          // ignore if no helper ready
        }
      };

      if (kickMethod === 'wingchun') {
        // Metode Wingchun: Socket 1 -> Target 1, delay socket, Socket 2 -> Target 2, ... berulang sesuai Loop
        // Jika wingchunSwitchAfterKicks > 0, otomatis pindah ke Rotary setelah N target terkick
        const shouldSwitchToRotary = (): boolean => {
          if (switchAfterKicks <= 0) return false;
          let kickedCount = 0;
          for (const t of validTargets) {
            if (!this.isKickableTarget(t)) kickedCount += 1;
          }
          return kickedCount >= switchAfterKicks;
        };
        const triggerRotarySwitch = (currentLoop: number): boolean => {
          if (!shouldSwitchToRotary()) return false;
          if (validTargets.every((t) => !this.isKickableTarget(t))) {
            return false;
          }
          switchedToRotary = true;
          this.activeRunSwitchedToRotary = true;
          this.wingchunSwitchCheckHook = null;
          this.clearWingchunTimers();
          anchorPerfMs = getPerfNow();
          rotaryStartLoop = Math.max(1, currentLoop);
          totalLoops = Math.max(rotaryStartLoop, totalLoops);
          const kickedNow = validTargets.filter((t) => !this.isKickableTarget(t)).length;
          this.addLog(
            'system',
            { id: 'engine', username: 'ENGINE' },
            'wingchun.switch_rotary',
            {
              room,
              kickedCount: kickedNow,
              switchAfterKicks,
              rotaryDelaySocketMs: sockDelay,
              rotaryDelayTargetMs: targetDelay,
            }
          );
          this.scheduleBroadcast();
          return true;
        };

        if (switchAfterKicks > 0) {
          this.wingchunSwitchCheckHook = () => {
            if (this.cancelKickRun || runToken !== this.kickRunToken || switchedToRotary) {
              return;
            }
            if (shouldSwitchToRotary()) {
              this.wakeActiveKickSleeps();
            }
          };
        }

        let nextFirePerfMs = anchorPerfMs - (preFireLeadByBotId.get(readyBots[0]?.id ?? '') ?? 0);

        for (let loop = 1; loop <= totalLoops; loop++) {
          if (this.cancelKickRun || runToken !== this.kickRunToken) {
            break;
          }
          if (triggerRotarySwitch(loop)) {
            break;
          }
          maybeSyncAutoLoopParticipants(loop);

          const orderedTargets = getOrderedTargetsForLoop(loop).filter(
            (t) => Boolean(t) && this.isKickableTarget(t)
          );
          if (orderedTargets.length === 0) break;

          if (loop > this.duelRun.currentLoop) {
            this.duelRun.currentLoop = loop;
            this.duelRun.limit = this.getEffectiveKickLimit();
            if (this.activeDuelSession) {
              this.activeDuelSession.loopsExecuted = Math.max(
                this.activeDuelSession.loopsExecuted,
                loop
              );
            }
            this.scheduleBroadcast();
          }

          let sentAnyInLoop = false;
          for (let sIdx = 0; sIdx < readyBots.length; sIdx++) {
            if (this.cancelKickRun || runToken !== this.kickRunToken) {
              break;
            }
            if (triggerRotarySwitch(loop)) {
              break;
            }
            const bot = readyBots[sIdx];
            if (
              bot.status !== 'ready' ||
              bot.kickedFromRooms.has(roomLower) ||
              this.isBotKickSuspended(bot) ||
              this.isBotKickIsolated(bot)
            ) {
              continue;
            }

            const target = orderedTargets[sIdx % orderedTargets.length];
            if (!target || !this.isKickableTarget(target)) {
              continue;
            }

            const waitBeforeSendMs = nextFirePerfMs - getPerfNow();
            const minWaitMs = loop === 1 && sIdx === 0 ? 0.35 : 0.2;
            if (waitBeforeSendMs > minWaitMs) {
              await this.cancellableSleep(waitBeforeSendMs, runToken);
              if (this.cancelKickRun || runToken !== this.kickRunToken) {
                break;
              }
              if (triggerRotarySwitch(loop)) {
                break;
              }
              if (
                bot.status !== 'ready' ||
                bot.kickedFromRooms.has(roomLower) ||
                this.isBotKickIsolated(bot) ||
                !this.isKickableTarget(target)
              ) {
                continue;
              }
            }

            if (this.getSocketRateLimitWaitMs(bot) > 0) {
              await this.waitForSocketKickRateLimit(bot, runToken);
              if (this.cancelKickRun || runToken !== this.kickRunToken) {
                break;
              }
              if (triggerRotarySwitch(loop)) {
                break;
              }
              if (
                bot.status !== 'ready' ||
                bot.kickedFromRooms.has(roomLower) ||
                this.isBotKickIsolated(bot) ||
                !this.isKickableTarget(target)
              ) {
                continue;
              }
              nextFirePerfMs = Math.max(nextFirePerfMs, getPerfNow());
            }

            let kicked = false;
            try {
              this.kickSingle(bot.id, room, target, prebuiltKickFrames.get(target));
              this.duelRun.sent += 1;
              kicked = true;
              sentAnyInLoop = true;
            } catch {
              // skip
            }

            if (!kicked || this.cancelKickRun || runToken !== this.kickRunToken) {
              continue;
            }

            const actualPerf = getPerfNow();
            if (actualPerf > nextFirePerfMs + 8) {
              nextFirePerfMs = actualPerf;
            }

            const hasMoreSocketsInLoop = sIdx + 1 < readyBots.length;
            const hasMoreLoops =
              loop < totalLoops && validTargets.some((cand) => this.isKickableTarget(cand));
            if ((hasMoreSocketsInLoop || hasMoreLoops) && wingchunSockDelay > 0) {
              nextFirePerfMs += wingchunSockDelay;
            }
          }

          if (switchedToRotary) {
            break;
          }

          if (!sentAnyInLoop) {
            if (validTargets.every((t) => !this.isKickableTarget(t))) {
              break;
            }
            const activeOrTempBots = readyBots.filter(
              (b) =>
                b.status === 'ready' &&
                !b.kickedFromRooms.has(roomLower) &&
                !this.isBotKickSuspended(b)
            );
            if (activeOrTempBots.length === 0) {
              break;
            }
            const minIsoWaitMs = activeOrTempBots.reduce(
              (min, b) => Math.min(min, this.getBotRejectCooldownMs(b)),
              Number.POSITIVE_INFINITY
            );
            if (Number.isFinite(minIsoWaitMs) && minIsoWaitMs > 0) {
              await this.cancellableSleep(Math.min(80, minIsoWaitMs), runToken);
              if (this.cancelKickRun || runToken !== this.kickRunToken) {
                break;
              }
              if (triggerRotarySwitch(loop)) {
                break;
              }
              nextFirePerfMs = Math.max(nextFirePerfMs, getPerfNow());
            } else {
              break;
            }
          }
        }
        this.wingchunSwitchCheckHook = null;
      }

      if (
        (kickMethod === 'rotary' || switchedToRotary) &&
        !this.cancelKickRun &&
        runToken === this.kickRunToken
      ) {
        // Pilih socket tercepat, sehat (tidak terisolasi), & paling stabil untuk tembakan pertama
        const nonIsolatedReady = readyBots.filter((b) => !this.isBotKickIsolated(b));
        let fastestBotIdx = 0;
        if (nonIsolatedReady.length > 0) {
          const picked =
            nonIsolatedReady[this.pickRotaryStarterBotIndex(nonIsolatedReady, preFireLeadByBotId)];
          fastestBotIdx = Math.max(
            0,
            readyBots.findIndex((b) => b.id === picked.id)
          );
        } else {
          fastestBotIdx = this.pickRotaryStarterBotIndex(readyBots, preFireLeadByBotId);
        }

        if (!switchedToRotary) {
          const initialLeadMs = preFireLeadByBotId.get(readyBots[fastestBotIdx]?.id ?? '') ?? 0;
          const firstFireAtPerfMs = anchorPerfMs - initialLeadMs;
          const initialWaitMs = firstFireAtPerfMs - getPerfNow();
          if (initialWaitMs > 1.5) {
            await this.cancellableSleep(initialWaitMs, runToken);
            if (this.cancelKickRun || runToken !== this.kickRunToken) {
              return;
            }
          }
        }

        let socketStepCount = 0;
        let targetStepCount = 0;
        let rotaryStartIdx = fastestBotIdx;
        let scheduledServerOffsetMs = 0;

        for (let loop = rotaryStartLoop; loop <= totalLoops; loop++) {
          if (this.cancelKickRun || runToken !== this.kickRunToken) break;
          maybeSyncAutoLoopParticipants(loop);

          const activeBotsForLoop = readyBots.filter(
            (b) =>
              b.status === 'ready' &&
              !b.kickedFromRooms.has(roomLower) &&
              !this.isBotKickSuspended(b)
          );
          const loopBotCount = activeBotsForLoop.length;
          if (loopBotCount === 0) break;

          const orderedTargets = getOrderedTargetsForLoop(loop);
          const targetCount = orderedTargets.length;
          if (targetCount === 0) break;

          if (loop > this.duelRun.currentLoop) {
            this.duelRun.currentLoop = loop;
            this.duelRun.limit = this.getEffectiveKickLimit();
            if (this.activeDuelSession) {
              this.activeDuelSession.loopsExecuted = Math.max(
                this.activeDuelSession.loopsExecuted,
                loop
              );
            }
            this.scheduleBroadcast();
          }

          for (let tIdx = 0; tIdx < targetCount; tIdx++) {
            if (this.cancelKickRun || runToken !== this.kickRunToken) break;
            const target = orderedTargets[tIdx];
            if (!target || !this.isKickableTarget(target)) continue;

            const startBotIdx = rotaryStartIdx % loopBotCount;
            rotaryStartIdx = (rotaryStartIdx + 1) % loopBotCount;

            let hasMoreTargetsInLoop = false;
            for (let nt = tIdx + 1; nt < targetCount; nt++) {
              const cand = orderedTargets[nt];
              if (cand && this.isKickableTarget(cand)) {
                hasMoreTargetsInLoop = true;
                break;
              }
            }
            const hasMoreLoops =
              loop < totalLoops &&
              validTargets.some((cand) => this.isKickableTarget(cand)) &&
              activeBotsForLoop.some(
                (b) =>
                  b.status === 'ready' &&
                  !b.kickedFromRooms.has(roomLower) &&
                  !this.isBotKickSuspended(b)
              );

            const prebuiltFrame = prebuiltKickFrames.get(target);
            let sentAnyForTarget = false;
            const deferredBots: InternalBotSession[] = [];

            let anyHealthyBotAttempted = false;
            const pass1Bots: InternalBotSession[] = [];
            for (let sOffset = 0; sOffset < loopBotCount; sOffset++) {
              const bot = activeBotsForLoop[(startBotIdx + sOffset) % loopBotCount];
              if (
                !bot ||
                !this.isBotSocketOpen(bot) ||
                bot.kickedFromRooms.has(roomLower) ||
                this.isBotKickIsolated(bot)
              ) {
                continue;
              }
              anyHealthyBotAttempted = true;

              if (this.getSocketRateLimitWaitMs(bot) > 0) {
                deferredBots.push(bot);
              } else {
                pass1Bots.push(bot);
              }
            }

            if (pass1Bots.length > 0 && !this.cancelKickRun && runToken === this.kickRunToken && this.isKickableTarget(target)) {
              const pass1Plan: Array<{
                bot: InternalBotSession;
                botOffset: number;
                isFirstStep: boolean;
              }> = [];
              for (let pIdx = 0; pIdx < pass1Bots.length; pIdx++) {
                const bot = pass1Bots[pIdx];
                const isFirstStep = socketStepCount === 0 && scheduledServerOffsetMs === 0;
                pass1Plan.push({
                  bot,
                  botOffset: scheduledServerOffsetMs,
                  isFirstStep,
                });
                socketStepCount += 1;
                const hasMoreOnTargetAfterThis = pIdx < pass1Bots.length - 1;
                if (hasMoreOnTargetAfterThis) {
                  const appliedSockStep =
                    sockDelay > 0 && socketStepCount % socketApplyEvery === 0 ? sockDelay : 0;
                  if (appliedSockStep > 0) {
                    scheduledServerOffsetMs += appliedSockStep;
                  }
                }
              }

              let maxLagServerOffset = scheduledServerOffsetMs;
              await Promise.all(
                pass1Plan.map(async ({ bot, botOffset, isFirstStep }) => {
                  if (
                    this.cancelKickRun ||
                    runToken !== this.kickRunToken ||
                    bot.status !== 'ready' ||
                    bot.kickedFromRooms.has(roomLower) ||
                    this.isBotKickIsolated(bot) ||
                    !this.isKickableTarget(target)
                  ) {
                    return;
                  }

                  const botLeadMs = preFireLeadByBotId.get(bot.id) ?? 0;
                  const targetSendPerfMs = anchorPerfMs + botOffset - botLeadMs;
                  const stepWaitMs = targetSendPerfMs - getPerfNow();
                  const minStepWaitMs = isFirstStep ? 1.5 : 0.2;
                  if (stepWaitMs > minStepWaitMs) {
                    await this.cancellableSleep(stepWaitMs, runToken);
                    if (
                      this.cancelKickRun ||
                      runToken !== this.kickRunToken ||
                      bot.status !== 'ready' ||
                      bot.kickedFromRooms.has(roomLower) ||
                      this.isBotKickIsolated(bot) ||
                      !this.isKickableTarget(target)
                    ) {
                      return;
                    }
                  }

                  try {
                    this.kickSingle(bot.id, room, target, prebuiltFrame);
                    this.duelRun.sent += 1;
                    sentAnyForTarget = true;
                  } catch {
                    return;
                  }

                  if (this.cancelKickRun || runToken !== this.kickRunToken) {
                    return;
                  }

                  const actualPerf = getPerfNow();
                  const expectedFloorPerf = Math.max(anchorPerfMs, targetSendPerfMs);
                  if (actualPerf - expectedFloorPerf > 10) {
                    // Cap lag propagation from a single slow socket so subsequent Rotary targets stay dense
                    const cappedLagOffset = Math.min(
                      actualPerf - anchorPerfMs,
                      scheduledServerOffsetMs + 25
                    );
                    maxLagServerOffset = Math.max(maxLagServerOffset, cappedLagOffset);
                  }
                })
              );

              if (maxLagServerOffset > scheduledServerOffsetMs) {
                scheduledServerOffsetMs = maxLagServerOffset;
              }
            }

            if (
              !sentAnyForTarget &&
              pass1Bots.length === 0 &&
              deferredBots.length > 0 &&
              !this.cancelKickRun &&
              runToken === this.kickRunToken &&
              this.isKickableTarget(target)
            ) {
              deferredBots.sort(
                (a, b) => this.getSocketRateLimitWaitMs(a) - this.getSocketRateLimitWaitMs(b)
              );
              const fastestBot = deferredBots[0];
              const minWait = this.getSocketRateLimitWaitMs(fastestBot);
              if (minWait > 0) {
                await this.cancellableSleep(Math.min(minWait, 80), runToken);
              }
              if (
                this.cancelKickRun ||
                runToken !== this.kickRunToken ||
                !this.isKickableTarget(target)
              ) {
                continue;
              }
              scheduledServerOffsetMs = Math.max(
                scheduledServerOffsetMs,
                getPerfNow() - anchorPerfMs
              );
              const stillAnyReady = readyBots.some(
                (b) =>
                  this.isBotSocketOpen(b) &&
                  !b.kickedFromRooms.has(roomLower) &&
                  !this.isBotKickSuspended(b)
              );
              if (!stillAnyReady) {
                break;
              }
              tIdx -= 1;
              continue;
            }

            if (
              !sentAnyForTarget &&
              !anyHealthyBotAttempted &&
              deferredBots.length === 0 &&
              !this.cancelKickRun &&
              runToken === this.kickRunToken &&
              this.isKickableTarget(target)
            ) {
              const minCd = this.getShortestRejectCooldownMs(activeBotsForLoop, roomLower);
              if (minCd > 0) {
                await this.cancellableSleep(minCd, runToken);
                scheduledServerOffsetMs = Math.max(scheduledServerOffsetMs, getPerfNow() - anchorPerfMs);
                tIdx -= 1;
                continue;
              }
              const stillAnyNonSuspended = activeBotsForLoop.some(
                (b) =>
                  b.status === 'ready' &&
                  !b.kickedFromRooms.has(roomLower) &&
                  !this.isBotKickSuspended(b)
              );
              if (!stillAnyNonSuspended) {
                break;
              }
            }

            if (
              sentAnyForTarget &&
              !this.cancelKickRun &&
              runToken === this.kickRunToken &&
              (hasMoreTargetsInLoop || hasMoreLoops)
            ) {
              targetStepCount += 1;
              const configuredBoundaryDelay =
                targetDelay > 0 && targetStepCount % targetApplyEvery === 0
                  ? targetDelay
                  : sockDelay > 0 && socketStepCount % socketApplyEvery === 0
                    ? sockDelay
                    : 0;
              if (configuredBoundaryDelay > 0) {
                scheduledServerOffsetMs += configuredBoundaryDelay;
              }
            }
          }
        }
      }
    }

    if (runToken !== this.kickRunToken) {
      return;
    }

    this.activeRunSwitchedToRotary = false;
    this.duelRun.running = false;
    this.activeKickTargetsLower.clear();
    this.finalizeActiveDuelSession();
    this.flushDeferredBurstWork(!this.cancelKickRun);
    this.broadcastNow();

    if (this.cancelKickRun) {
      return;
    }

    // Auto refresh participants after run completes normally
    try {
      this.fetchParticipants(room);
    } catch {
      // ignore
    }
  }

  public sendRoomMessage(botId: string, room: string, message: string): void {
    const bot = this.bots.get(botId) ?? (this.bankBot?.id === botId ? this.bankBot : undefined);
    if (!bot || bot.status !== 'ready') throw new Error('Akun belum siap.');
    const cleanRoom = room.trim();
    const cleanMsg = message.trim();
    if (!cleanRoom || !cleanMsg) throw new Error('Room dan pesan wajib diisi.');

    const q = this.pendingMsgMeta.get(bot.id) ?? [];
    q.push({ botId: bot.id, room: cleanRoom, message: cleanMsg, createdAt: Date.now() });
    this.pendingMsgMeta.set(bot.id, q);

    this.sendFrame(bot, {
      type: 'room.send_message',
      room: cleanRoom,
      message: cleanMsg,
    });

    const echoId = crypto.randomUUID();
    this.pendingChatEchoIds.add(echoId);
    if (this.pendingChatEchoIds.size > 100) {
      const oldest = this.pendingChatEchoIds.values().next().value;
      if (oldest) this.pendingChatEchoIds.delete(oldest);
    }
    this.roomEvents.unshift({
      id: echoId,
      timestamp: nowIso(),
      room: cleanRoom,
      eventType: 'room.message.received',
      username: bot.username,
      text: cleanMsg,
      messageKind: 'chat',
      receivedBy: bot.username,
    });
    if (this.roomEvents.length > MAX_ROOM_EVENTS) {
      this.roomEvents.length = MAX_ROOM_EVENTS;
    }
    this.scheduleBroadcast();
  }

  public bankSelfKick(room: string): void {
    const bot = this.bankBot;
    if (!bot || bot.status !== 'ready') {
      throw new Error('Akun Bank belum siap.');
    }
    const cleanRoom = room.trim() || Array.from(bot.joinedRooms)[0] || '';
    if (!cleanRoom) {
      throw new Error('Join room terlebih dahulu sebelum Start Kick.');
    }
    if (!bot.socket || bot.socket.readyState !== SOCKET_OPEN) {
      throw new Error(`Socket ${bot.username} tidak terbuka.`);
    }
    const q = this.pendingKickMeta.get(bot.id) ?? [];
    q.push({
      botId: bot.id,
      room: cleanRoom,
      targetUsername: bot.username,
      createdAt: Date.now(),
    });
    this.pendingKickMeta.set(bot.id, q);

    this.sendFrame(bot, {
      type: 'room.kick',
      room: cleanRoom,
      target_username: bot.username,
    });
    this.scheduleBroadcast();
  }

  private checkWalletRateLimit(bot: InternalBotSession): void {
    const now = Date.now();
    bot.walletRequestTimestamps = bot.walletRequestTimestamps.filter(
      (t) => now - t < WALLET_RATE_LIMIT_WINDOW_MS
    );
    if (bot.walletRequestTimestamps.length >= WALLET_RATE_LIMIT_MAX) {
      throw new Error(
        `Rate limit wallet tercapai untuk ${bot.username} (maks 10 request/detik sesuai aturan API).`
      );
    }
    bot.walletRequestTimestamps.push(now);
  }

  public fetchWalletBalance(botId: string): void {
    const bot = this.bots.get(botId) ?? (this.bankBot?.id === botId ? this.bankBot : undefined);
    if (!bot || bot.status !== 'ready') throw new Error('Akun belum siap.');
    this.checkWalletRateLimit(bot);
    this.sendFrame(bot, { type: 'wallet.balance' });
  }

  public fetchAllBalances(): void {
    if (this.bankBot && this.bankBot.status === 'ready') {
      try {
        this.fetchWalletBalance(this.bankBot.id);
      } catch {
        // rate limit
      }
    }
    for (const bot of this.bots.values()) {
      if (bot.status === 'ready') {
        try {
          this.fetchWalletBalance(bot.id);
        } catch {
          // rate limit
        }
      }
    }
  }

  public transferWallet(params: {
    botId: string;
    toUsername: string;
    amountMilliCr: number;
    pin: string;
    idempotencyKey?: string;
  }): string {
    const bot = this.bots.get(params.botId) ?? (this.bankBot?.id === params.botId ? this.bankBot : undefined);
    if (!bot || bot.status !== 'ready') throw new Error('Akun pengirim belum siap.');
    this.checkWalletRateLimit(bot);

    const toUsername = params.toUsername.trim();
    const amountMilliCr = Math.floor(Number(params.amountMilliCr));
    const pin = params.pin.trim();
    if (!toUsername || !pin || !Number.isFinite(amountMilliCr) || amountMilliCr <= 0) {
      throw new Error('Username penerima, jumlah milli_cr (> 0), dan PIN wajib valid.');
    }

    const idempotencyKey = params.idempotencyKey?.trim() || `migsock-${crypto.randomUUID()}`;
    this.sendFrame(bot, {
      type: 'wallet.transfer',
      to_username: toUsername,
      amount_milli_cr: amountMilliCr,
      pin,
      idempotency_key: idempotencyKey,
    });
    return idempotencyKey;
  }

  public async runFlatTopup(params: { pin: string; targetCr: number }): Promise<void> {
    if (!this.bankBot || this.bankBot.status !== 'ready') {
      throw new Error('Bank belum login atau belum siap (session.ready).');
    }
    const pin = params.pin.trim();
    if (!pin) throw new Error('PIN transfer bank wajib diisi.');
    const targetCr = Number(params.targetCr);
    if (!Number.isFinite(targetCr) || targetCr <= 0) {
      throw new Error('Jumlah FLAT harus lebih besar dari 0 CR.');
    }
    const targetMilliCr = Math.round(targetCr * 1000);

    const readyTroops = Array.from(this.bots.values())
      .filter((b) => b.status === 'ready')
      .sort((a, b) => (a.slotIndex ?? 999) - (b.slotIndex ?? 999));

    if (readyTroops.length === 0) {
      throw new Error('Tidak ada akun troop yang login untuk di-flat.');
    }

    this.pendingFlatResults = [];
    const rows = readyTroops.map((b) => {
      const initialMilli = b.wallet?.balance_milli_cr ?? 0;
      const diffMilli = targetMilliCr - initialMilli;
      return {
        botId: b.id,
        slotIndex: b.slotIndex,
        username: b.username,
        initialCr: b.wallet?.balance_cr ?? '0',
        targetCr: String(targetCr),
        status: (diffMilli > 0 ? 'pending' : 'skipped') as 'pending' | 'skipped',
        note: diffMilli <= 0 ? 'Saldo sudah >= target' : undefined,
        diffMilli,
      };
    });

    const toSend = rows.filter((r) => r.diffMilli > 0);
    this.flatRun = {
      running: toSend.length > 0,
      mode: 'flat',
      progress: 0,
      total: toSend.length,
      totalSent: 0,
      succeeded: 0,
      failed: 0,
      rows: rows.map(({ diffMilli: _d, ...rest }) => rest),
    };
    this.scheduleBroadcast();

    for (const item of toSend) {
      if (!this.bankBot || this.bankBot.status !== 'ready') {
        const remainingRow = this.flatRun.rows.find((r) => r.botId === item.botId);
        if (remainingRow && remainingRow.status === 'pending') {
          remainingRow.status = 'failed';
          remainingRow.note = 'Koneksi bank terputus';
          this.flatRun.failed += 1;
        }
        continue;
      }
      const rowRef = this.flatRun.rows.find((r) => r.botId === item.botId);
      if (rowRef) rowRef.status = 'sending';
      this.flatRun.totalSent += 1;
      this.pendingFlatResults.push({
        botId: item.botId,
        senderBotId: this.bankBot.id,
        createdAt: Date.now(),
      });
      try {
        this.transferWallet({
          botId: this.bankBot.id,
          toUsername: item.username,
          amountMilliCr: item.diffMilli,
          pin,
        });
      } catch (err) {
        this.resolvePendingFlatResult(this.bankBot.id, false, (err as Error).message);
      }
      this.scheduleBroadcast();
      await sleep(160); // stay comfortably below 10 transfers / 1s
    }

    this.flatRun.progress = this.flatRun.succeeded + this.flatRun.failed;
    if (this.flatRun.progress >= this.flatRun.total && this.pendingFlatResults.length === 0) {
      this.flatRun.running = false;
    }
    this.scheduleBroadcast();

    setTimeout(() => this.fetchAllBalances(), 1200);
  }

  public async runEvenOutBalance(params: { pinTroop: string }): Promise<void> {
    const pin = params.pinTroop.trim();
    if (!pin) throw new Error('PIN transfer akun troop wajib diisi.');

    const readyTroops = Array.from(this.bots.values())
      .filter((b) => b.status === 'ready')
      .sort((a, b) => (a.slotIndex ?? 999) - (b.slotIndex ?? 999));

    if (readyTroops.length < 2) {
      throw new Error('Minimal 2 akun troop harus login untuk pemerataan saldo.');
    }

    const totalMilli = readyTroops.reduce((acc, b) => acc + (b.wallet?.balance_milli_cr ?? 0), 0);
    const avgMilli = Math.floor(totalMilli / readyTroops.length);
    if (avgMilli <= 0) {
      throw new Error('Total saldo troop masih 0 CR.');
    }

    const donors = readyTroops
      .map((b) => ({ bot: b, surplus: (b.wallet?.balance_milli_cr ?? 0) - avgMilli }))
      .filter((x) => x.surplus > 10);
    const receivers = readyTroops
      .map((b) => ({ bot: b, deficit: avgMilli - (b.wallet?.balance_milli_cr ?? 0) }))
      .filter((x) => x.deficit > 10);

    const transfers: Array<{ from: InternalBotSession; to: InternalBotSession; amountMilli: number }> = [];
    let dIdx = 0;
    let rIdx = 0;
    while (dIdx < donors.length && rIdx < receivers.length) {
      const donor = donors[dIdx];
      const rec = receivers[rIdx];
      const amt = Math.min(donor.surplus, rec.deficit);
      if (amt > 0) {
        transfers.push({ from: donor.bot, to: rec.bot, amountMilli: amt });
      }
      donor.surplus -= amt;
      rec.deficit -= amt;
      if (donor.surplus <= 10) dIdx++;
      if (rec.deficit <= 10) rIdx++;
    }

    const rows = readyTroops.map((b) => ({
      botId: b.id,
      slotIndex: b.slotIndex,
      username: b.username,
      initialCr: b.wallet?.balance_cr ?? '0',
      targetCr: (avgMilli / 1000).toFixed(2).replace(/\.00$/, ''),
      status: (transfers.some((t) => t.to.id === b.id || t.from.id === b.id) ? 'pending' : 'skipped') as
        | 'pending'
        | 'skipped',
    }));

    this.pendingFlatResults = [];
    this.flatRun = {
      running: transfers.length > 0,
      mode: 'even_out',
      progress: 0,
      total: transfers.length,
      totalSent: 0,
      succeeded: 0,
      failed: 0,
      rows,
    };
    this.scheduleBroadcast();

    for (const tr of transfers) {
      const rowRef = this.flatRun.rows.find((r) => r.botId === tr.to.id);
      if (rowRef) rowRef.status = 'sending';
      this.flatRun.totalSent += 1;
      this.pendingFlatResults.push({
        botId: tr.to.id,
        senderBotId: tr.from.id,
        createdAt: Date.now(),
      });
      try {
        this.transferWallet({
          botId: tr.from.id,
          toUsername: tr.to.username,
          amountMilliCr: tr.amountMilli,
          pin,
        });
      } catch (err) {
        this.resolvePendingFlatResult(tr.from.id, false, (err as Error).message);
      }
      this.scheduleBroadcast();
      await sleep(160);
    }

    setTimeout(() => this.fetchAllBalances(), 1200);
  }

  public sendRawFrame(botId: string, rawPayload: Record<string, unknown>): void {
    const bot = this.bots.get(botId) ?? (this.bankBot?.id === botId ? this.bankBot : undefined);
    if (!bot || bot.status !== 'ready') throw new Error('Bot belum siap.');
    if (!rawPayload || typeof rawPayload.type !== 'string') {
      throw new Error('Payload JSON harus memiliki field "type".');
    }
    this.sendFrame(bot, rawPayload);
  }

  public updateDuelConfig(partial: Partial<DuelKickSettings>): DuelKickSettings {
    let changed = false;
    let autoListChanged = false;
    if (typeof partial.arenaRoom === 'string') {
      const nextRoom = partial.arenaRoom.trim();
      if (this.duelConfig.arenaRoom !== nextRoom) {
        const roomSwitched = this.duelConfig.arenaRoom.trim().toLowerCase() !== nextRoom.toLowerCase();
        this.duelConfig.arenaRoom = nextRoom;
        if (roomSwitched) {
          this.kickedTargets.clear();
          this.activeKickTargetsLower.clear();
          this.clearWingchunTimers();
        }
        this.resetSuicideState(nextRoom);
        changed = true;
      }
    }
    if (typeof partial.autoListMs === 'number' && Number.isFinite(partial.autoListMs)) {
      const nextMs = Math.max(1500, Math.min(300_000, partial.autoListMs));
      if (this.duelConfig.autoListMs !== nextMs) {
        this.duelConfig.autoListMs = nextMs;
        changed = true;
        autoListChanged = true;
      }
    }
    if (typeof partial.autoListEnabled === 'boolean') {
      if (this.duelConfig.autoListEnabled !== partial.autoListEnabled) {
        this.duelConfig.autoListEnabled = partial.autoListEnabled;
        changed = true;
        autoListChanged = true;
      }
    }
    let timerKickChanged = false;
    if (typeof partial.timerKickAllMs === 'number' && Number.isFinite(partial.timerKickAllMs)) {
      const nextTimer = Math.max(0, Math.min(60_000, partial.timerKickAllMs));
      if (this.duelConfig.timerKickAllMs !== nextTimer) {
        this.duelConfig.timerKickAllMs = nextTimer;
        changed = true;
        timerKickChanged = true;
      }
    }
    if (typeof partial.kickLimit === 'number' && Number.isFinite(partial.kickLimit)) {
      const nextLimit = Math.max(1, Math.min(KICK_RATE_LIMIT_MAX, Math.floor(partial.kickLimit)));
      if (this.duelConfig.kickLimit !== nextLimit) {
        this.duelConfig.kickLimit = nextLimit;
        for (const b of this.bots.values()) {
          b.adaptiveKickLimitCap = null;
          b.adaptiveExtraWindowMs = 0;
        }
        changed = true;
      }
    }
    if (typeof partial.delaySocketMs === 'number' && Number.isFinite(partial.delaySocketMs)) {
      const nextDelay = Math.max(0, Math.min(10_000, Math.round(partial.delaySocketMs * 1000) / 1000));
      if (this.duelConfig.delaySocketMs !== nextDelay) {
        this.duelConfig.delaySocketMs = nextDelay;
        changed = true;
      }
    }
    if (
      typeof partial.delaySocketWingchunMs === 'number' &&
      Number.isFinite(partial.delaySocketWingchunMs)
    ) {
      const nextDelay = Math.max(
        0,
        Math.min(10_000, Math.round(partial.delaySocketWingchunMs * 1000) / 1000)
      );
      if (this.duelConfig.delaySocketWingchunMs !== nextDelay) {
        this.duelConfig.delaySocketWingchunMs = nextDelay;
        changed = true;
      }
    }
    if (typeof partial.delayTargetMs === 'number' && Number.isFinite(partial.delayTargetMs)) {
      const nextDelay = Math.max(0, Math.min(10_000, Math.round(partial.delayTargetMs * 1000) / 1000));
      if (this.duelConfig.delayTargetMs !== nextDelay) {
        this.duelConfig.delayTargetMs = nextDelay;
        changed = true;
      }
    }
    if (typeof partial.delayWingchunMs === 'number' && Number.isFinite(partial.delayWingchunMs)) {
      const nextDelay = Math.max(0, Math.min(10_000, Math.round(partial.delayWingchunMs * 1000) / 1000));
      if (this.duelConfig.delayWingchunMs !== nextDelay) {
        this.duelConfig.delayWingchunMs = nextDelay;
        changed = true;
      }
    }
    if (
      typeof partial.wingchunSwitchAfterKicks === 'number' &&
      Number.isFinite(partial.wingchunSwitchAfterKicks)
    ) {
      const nextCount = Math.max(0, Math.min(100, Math.floor(partial.wingchunSwitchAfterKicks)));
      if (this.duelConfig.wingchunSwitchAfterKicks !== nextCount) {
        this.duelConfig.wingchunSwitchAfterKicks = nextCount;
        changed = true;
      }
    }
    if (typeof partial.loopCount === 'number' && Number.isFinite(partial.loopCount)) {
      const nextLoops = Math.max(1, Math.min(1000, Math.floor(partial.loopCount)));
      if (this.duelConfig.loopCount !== nextLoops) {
        this.duelConfig.loopCount = nextLoops;
        changed = true;
      }
    }
    if (typeof partial.autoLoop === 'boolean') {
      const nextAutoLoop =
        this.duelConfig.kickMethod === 'wingchun' ? true : partial.autoLoop;
      if (this.duelConfig.autoLoop !== nextAutoLoop) {
        this.duelConfig.autoLoop = nextAutoLoop;
        changed = true;
      }
    }
    if (
      partial.targetOrder === 'ascending' ||
      partial.targetOrder === 'descending' ||
      partial.targetOrder === 'random'
    ) {
      if (this.duelConfig.targetOrder !== partial.targetOrder) {
        this.duelConfig.targetOrder = partial.targetOrder;
        changed = true;
      }
    }
    let kickMethodChanged = false;
    const rawKickMethod = partial.kickMethod as string | undefined;
    if (
      rawKickMethod === 'loop_tail' ||
      rawKickMethod === 'parallel' ||
      rawKickMethod === 'wingchun' ||
      rawKickMethod === 'rotary'
    ) {
      const normalizedMethod: KickMethod = rawKickMethod === 'rotary' ? 'rotary' : 'wingchun';
      if (this.duelConfig.kickMethod !== normalizedMethod) {
        this.duelConfig.kickMethod = normalizedMethod;
        if (normalizedMethod !== 'wingchun') {
          this.clearWingchunTimers();
        }
        changed = true;
        kickMethodChanged = true;
      }
    }
    if (this.duelConfig.kickMethod === 'wingchun' && !this.duelConfig.autoLoop) {
      this.duelConfig.autoLoop = true;
      changed = true;
    }
    if (typeof partial.socketDelayApply === 'number' && Number.isFinite(partial.socketDelayApply)) {
      const nextApply = Math.max(1, Math.min(5, Math.floor(partial.socketDelayApply)));
      if (this.duelConfig.socketDelayApply !== nextApply) {
        this.duelConfig.socketDelayApply = nextApply;
        changed = true;
      }
    }
    if (typeof partial.targetDelayApply === 'number' && Number.isFinite(partial.targetDelayApply)) {
      const nextApply = Math.max(1, Math.min(5, Math.floor(partial.targetDelayApply)));
      if (this.duelConfig.targetDelayApply !== nextApply) {
        this.duelConfig.targetDelayApply = nextApply;
        changed = true;
      }
    }
    if (typeof partial.rejectIsolationEnabled === 'boolean') {
      if (this.duelConfig.rejectIsolationEnabled !== partial.rejectIsolationEnabled) {
        this.duelConfig.rejectIsolationEnabled = partial.rejectIsolationEnabled;
        changed = true;
        if (!partial.rejectIsolationEnabled) {
          for (const b of this.bots.values()) {
            this.clearBotRejectCooldown(b.id);
          }
        }
      }
    }
    if (typeof partial.rejectCooldownMs === 'number' && Number.isFinite(partial.rejectCooldownMs)) {
      const nextCooldown = Math.max(50, Math.min(500, Math.round(partial.rejectCooldownMs)));
      if (this.duelConfig.rejectCooldownMs !== nextCooldown) {
        this.duelConfig.rejectCooldownMs = nextCooldown;
        changed = true;
      }
    }
    if (typeof partial.autoRejoin === 'boolean') {
      if (this.duelConfig.autoRejoin !== false) {
        this.duelConfig.autoRejoin = false;
        changed = true;
      }
      for (const b of this.bots.values()) {
        b.autoRejoin = false;
      }
    }
    if (typeof partial.suicideEnabled === 'boolean') {
      if (this.duelConfig.suicideEnabled !== partial.suicideEnabled) {
        this.duelConfig.suicideEnabled = partial.suicideEnabled;
        changed = true;
      }
    }
    if (typeof partial.suicideFirstEnabled === 'boolean') {
      if (this.duelConfig.suicideFirstEnabled !== partial.suicideFirstEnabled) {
        this.duelConfig.suicideFirstEnabled = partial.suicideFirstEnabled;
        changed = true;
      }
    }
    if (typeof partial.suicideSecondEnabled === 'boolean') {
      if (this.duelConfig.suicideSecondEnabled !== partial.suicideSecondEnabled) {
        this.duelConfig.suicideSecondEnabled = partial.suicideSecondEnabled;
        changed = true;
      }
    }
    if (typeof partial.suicideTarget1Username === 'string') {
      const nextT1 = partial.suicideTarget1Username.trim();
      if (this.duelConfig.suicideTarget1Username !== nextT1) {
        this.duelConfig.suicideTarget1Username = nextT1;
        changed = true;
      }
    }
    if (typeof partial.suicideTarget2Username === 'string') {
      const nextT2 = partial.suicideTarget2Username.trim();
      if (this.duelConfig.suicideTarget2Username !== nextT2) {
        this.duelConfig.suicideTarget2Username = nextT2;
        changed = true;
      }
    }
    if (typeof partial.suicideMaxTargets === 'number' && Number.isFinite(partial.suicideMaxTargets)) {
      const nextMax = Math.max(1, Math.min(5, Math.floor(partial.suicideMaxTargets)));
      if (this.duelConfig.suicideMaxTargets !== nextMax) {
        this.duelConfig.suicideMaxTargets = nextMax;
        changed = true;
      }
    }
    if (Array.isArray(partial.targets)) {
      this.pendingAutoTargetRooms.clear();
      const seenLower = new Set<string>();
      const nextTargets: string[] = [];
      for (const raw of partial.targets) {
        const clean = raw.trim();
        if (!clean) continue;
        const lower = clean.toLowerCase();
        if (seenLower.has(lower)) continue;
        if (this.kickedTargets.has(lower)) continue;
        seenLower.add(lower);
        nextTargets.push(clean);
        if (nextTargets.length >= 10) break;
      }
      const sameTargets =
        nextTargets.length === this.duelConfig.targets.length &&
        nextTargets.every((t, idx) => t === this.duelConfig.targets[idx]);
      if (!sameTargets) {
        this.duelConfig.targets = nextTargets;
        changed = true;
      }
    }
    if (Array.isArray(partial.whitelist)) {
      const nextWhitelist = Array.from(
        new Set(partial.whitelist.map((s) => s.trim()).filter(Boolean))
      );
      const sameWl =
        nextWhitelist.length === this.duelConfig.whitelist.length &&
        nextWhitelist.every((w, idx) => w === this.duelConfig.whitelist[idx]);
      if (!sameWl) {
        this.duelConfig.whitelist = nextWhitelist;
        changed = true;
      }
    }

    if (autoListChanged) {
      this.syncAutoListTimer();
    }
    if (
      (timerKickChanged || kickMethodChanged) &&
      this.kickCountdown.active &&
      !this.kickCountdown.kickTriggered
    ) {
      this.rescheduleCountdownTimers();
    }
    if (changed) {
      this.scheduleBroadcast();
    }
    return this.duelConfig;
  }

  private clearKickCountdownTimers(): void {
    this.countdownKickToken += 1;
    if (this.countdownKickCleanup) {
      this.countdownKickCleanup();
      this.countdownKickCleanup = null;
    }
    if (this.countdownEndCleanup) {
      this.countdownEndCleanup();
      this.countdownEndCleanup = null;
    }
    if (this.countdownPreFireCalibrateCleanup) {
      this.countdownPreFireCalibrateCleanup();
      this.countdownPreFireCalibrateCleanup = null;
    }
    for (const cleanup of this.countdownCheckpointCleanups) {
      try {
        cleanup();
      } catch {
        // ignore
      }
    }
    this.countdownCheckpointCleanups.clear();
  }

  private resetCheckpointProbeState(): void {
    this.completedCountdownCheckpoints.clear();
    if (this.pendingCountdownCheckpoint?.cleanupTimer) {
      try {
        this.pendingCountdownCheckpoint.cleanupTimer();
      } catch {
        // ignore
      }
    }
    this.pendingCountdownCheckpoint = null;
  }

  private pickCheckpointPingBot(room: string): InternalBotSession | null {
    const roomLower = room.trim().toLowerCase();
    const readyBots = Array.from(this.bots.values()).filter((b) => b.status === 'ready');
    const inRoom = readyBots.find((b) =>
      Array.from(b.joinedRooms).some((r) => r.toLowerCase() === roomLower)
    );
    if (inRoom) return inRoom;
    if (readyBots.length > 0) return readyBots[0];
    if (this.bankBot && this.bankBot.status === 'ready') return this.bankBot;
    return null;
  }

  private scheduleCountdownDelayCheckpoints(): void {
    if (!this.kickCountdown.active || this.kickCountdown.kickTriggered) return;
    const threshold = Math.max(0, this.duelConfig.timerKickAllMs || 0);
    const remainingMs = this.getEffectiveCountdownRemainingMs();
    const checkpointsMs = [40_000, 20_000];

    for (const checkpointMs of checkpointsMs) {
      if (this.completedCountdownCheckpoints.has(checkpointMs)) continue;
      if (checkpointMs <= threshold) continue;

      const waitMs = remainingMs - checkpointMs;
      if (waitMs > 0) {
        let cleanupFn: (() => void) | null = null;
        cleanupFn = scheduleBgSafeTimeout(() => {
          if (cleanupFn) {
            this.countdownCheckpointCleanups.delete(cleanupFn);
          }
          this.runCountdownDelayCheckpoint(checkpointMs);
        }, waitMs);
        this.countdownCheckpointCleanups.add(cleanupFn);
      } else if (
        this.countdownInitialRemainingMs >= checkpointMs &&
        checkpointMs - remainingMs <= 1500
      ) {
        this.runCountdownDelayCheckpoint(checkpointMs);
      }
    }
  }

  private runCountdownDelayCheckpoint(checkpointMs: number): void {
    if (
      !this.kickCountdown.active ||
      this.kickCountdown.kickTriggered ||
      this.completedCountdownCheckpoints.has(checkpointMs)
    ) {
      return;
    }

    const checkpointSec = Math.round(checkpointMs / 1000);
    const prevAccumulated = this.countdownAccumulatedDelayMs;
    const remainingBeforePingMs = this.getEffectiveCountdownRemainingMs();
    const wallDriftDeltaMs = Math.max(0, this.countdownAccumulatedDelayMs - prevAccumulated);

    this.completedCountdownCheckpoints.add(checkpointMs);
    this.kickCountdown.checkedDelayCheckpoints = Array.from(this.completedCountdownCheckpoints)
      .map((ms) => Math.round(ms / 1000))
      .sort((a, b) => b - a);
    this.kickCountdown.remainingMs = remainingBeforePingMs;
    this.kickCountdown.accumulatedDelayMs = this.countdownAccumulatedDelayMs;
    this.kickCountdown.snapshotSentAtMs = Date.now();

    if (wallDriftDeltaMs > 0) {
      this.rescheduleCountdownTimers();
    }

    const probeBot = this.pickCheckpointPingBot(this.kickCountdown.room);
    if (!probeBot) {
      this.addLog(
        'system',
        { id: 'system', username: 'system' },
        'duel.countdown_delay_check',
        {
          checkpoint_s: checkpointSec,
          remaining_ms: remainingBeforePingMs,
          rtt_ms: null,
          added_jeda_ms: wallDriftDeltaMs,
          wall_drift_ms: wallDriftDeltaMs,
          total_jeda_ms: this.countdownAccumulatedDelayMs,
          server_offset_ms: this.serverClockOffsetMs ?? 0,
          source: 'wall_clock',
        }
      );
      this.broadcastNow();
      return;
    }

    if (this.pendingCountdownCheckpoint?.cleanupTimer) {
      try {
        this.pendingCountdownCheckpoint.cleanupTimer();
      } catch {
        // ignore
      }
    }

    const prevOffsetMs = this.serverClockOffsetMs;
    const prevOneWayMs = this.getReliableOneWayNetMs(probeBot);

    const timeoutCleanup = scheduleBgSafeTimeout(() => {
      const pending = this.pendingCountdownCheckpoint;
      if (!pending || pending.checkpointMs !== checkpointMs) return;
      this.pendingCountdownCheckpoint = null;
      const curRem = this.getEffectiveCountdownRemainingMs();
      this.addLog('system', probeBot, 'duel.countdown_delay_check', {
        checkpoint_s: checkpointSec,
        remaining_ms: curRem,
        rtt_ms: null,
        added_jeda_ms: pending.wallDriftBeforePingMs,
        wall_drift_ms: pending.wallDriftBeforePingMs,
        total_jeda_ms: this.countdownAccumulatedDelayMs,
        server_offset_ms: this.serverClockOffsetMs ?? 0,
        source: 'ping_timeout',
      });
      this.broadcastNow();
    }, 2500);

    this.pendingCountdownCheckpoint = {
      checkpointMs,
      checkpointSec,
      botId: probeBot.id,
      sentAtPerfMs: getPerfNow(),
      prevOffsetMs,
      prevOneWayMs,
      wallDriftBeforePingMs: wallDriftDeltaMs,
      cleanupTimer: timeoutCleanup,
    };

    if (!this.sendPing(probeBot)) {
      timeoutCleanup();
      this.pendingCountdownCheckpoint = null;
      this.addLog('system', probeBot, 'duel.countdown_delay_check', {
        checkpoint_s: checkpointSec,
        remaining_ms: remainingBeforePingMs,
        rtt_ms: null,
        added_jeda_ms: wallDriftDeltaMs,
        wall_drift_ms: wallDriftDeltaMs,
        total_jeda_ms: this.countdownAccumulatedDelayMs,
        server_offset_ms: this.serverClockOffsetMs ?? 0,
        source: 'wall_clock',
      });
    }

    this.broadcastNow();
  }

  private handleCheckpointPong(
    bot: InternalBotSession,
    rttMs: number | undefined,
    pongServerMs: number | null
  ): void {
    const pending = this.pendingCountdownCheckpoint;
    if (
      !pending ||
      pending.botId !== bot.id ||
      !this.kickCountdown.active ||
      this.kickCountdown.kickTriggered
    ) {
      return;
    }

    if (pending.cleanupTimer) {
      try {
        pending.cleanupTimer();
      } catch {
        // ignore
      }
    }
    this.pendingCountdownCheckpoint = null;

    const prevAccumulated = this.countdownAccumulatedDelayMs;
    this.getEffectiveCountdownRemainingMs();
    const extraWallDriftMs = Math.max(0, this.countdownAccumulatedDelayMs - prevAccumulated);

    const newOneWayMs =
      rttMs !== undefined && Number.isFinite(rttMs) && rttMs > 0
        ? Math.min(600, Math.round(rttMs / 2))
        : 0;
    let networkDelayDeltaMs = 0;

    if (newOneWayMs > 0 && pending.prevOneWayMs > 0) {
      const oneWayDelta = newOneWayMs - pending.prevOneWayMs;
      if (oneWayDelta > 15) {
        networkDelayDeltaMs = Math.min(400, Math.round(oneWayDelta));
      }
    }

    if (networkDelayDeltaMs > 0) {
      this.countdownEndsAtPerfMs -= networkDelayDeltaMs;
      this.kickCountdown.endsAtMs = Math.max(Date.now(), this.kickCountdown.endsAtMs - networkDelayDeltaMs);
      this.countdownAccumulatedDelayMs += networkDelayDeltaMs;
    }

    const updatedRemainingMs = this.getEffectiveCountdownRemainingMs();
    this.kickCountdown.remainingMs = updatedRemainingMs;
    this.kickCountdown.accumulatedDelayMs = this.countdownAccumulatedDelayMs;
    this.kickCountdown.serverSynced =
      this.serverClockOffsetMs !== null || Boolean(this.kickCountdown.serverSynced);
    this.kickCountdown.serverClockOffsetMs = this.serverClockOffsetMs ?? 0;
    this.kickCountdown.snapshotSentAtMs = Date.now();

    if (networkDelayDeltaMs > 0 || extraWallDriftMs > 0) {
      this.rescheduleCountdownTimers();
    }

    const totalAddedThisCheckMs =
      pending.wallDriftBeforePingMs + extraWallDriftMs + networkDelayDeltaMs;

    this.addLog('system', bot, 'duel.countdown_delay_check', {
      checkpoint_s: pending.checkpointSec,
      remaining_ms: updatedRemainingMs,
      rtt_ms: rttMs !== undefined ? Math.round(rttMs) : null,
      added_jeda_ms: totalAddedThisCheckMs,
      wall_drift_ms: pending.wallDriftBeforePingMs + extraWallDriftMs,
      network_delta_ms: networkDelayDeltaMs,
      total_jeda_ms: this.countdownAccumulatedDelayMs,
      server_offset_ms: this.serverClockOffsetMs ?? 0,
      source: pongServerMs !== null ? 'server_pong' : 'rtt_pong',
    });
    this.broadcastNow();
  }

  private startOrUpdateKickCountdown(
    bot: InternalBotSession,
    room: string,
    remainingMs: number,
    statusMessage: string,
    hasExplicitRemainingMs = false,
    packetDelayMs = 0,
    recvPerfMs = getPerfNow(),
    recvWallMs = Date.now(),
    serverSynced = false,
    _resolvedServerEndMs: number | null = null
  ): void {
    const newEndsAtMs = recvWallMs + remainingMs;
    const newEndsAtPerfMs = recvPerfMs + remainingMs;
    const threshold = Math.max(0, this.duelConfig.timerKickAllMs || 0);

    // Avoid re-triggering on a stale trailing packet from an already-triggered vote that just ended
    if (
      !this.kickCountdown.active &&
      this.lastTriggeredCountdownEndsAtMs > 0 &&
      remainingMs < 5000 &&
      Math.abs(this.lastTriggeredCountdownEndsAtMs - newEndsAtMs) < 1500
    ) {
      return;
    }

    const currentEffectiveRemMs = this.kickCountdown.active
      ? this.getEffectiveCountdownRemainingMs()
      : 0;
    const isFreshVoteOverDyingOrTriggered =
      this.kickCountdown.active &&
      ((this.kickCountdown.kickTriggered && remainingMs > threshold + 1500) ||
        (currentEffectiveRemMs <= 0 && remainingMs > 500));

    // Same active vote received across multiple troop sockets or periodic MIG33 updates
    const isSameVoteByWindow = Math.abs(this.kickCountdown.endsAtMs - newEndsAtMs) < 3500;
    const isExactUpgradeFromEstimate =
      !this.kickCountdownHasExplicitMs && hasExplicitRemainingMs && !this.kickCountdown.kickTriggered;
    if (
      !isFreshVoteOverDyingOrTriggered &&
      this.kickCountdown.active &&
      this.kickCountdown.room.toLowerCase() === room.toLowerCase() &&
      (isSameVoteByWindow || isExactUpgradeFromEstimate)
    ) {
      const upgradeFromText = !this.kickCountdownHasExplicitMs && hasExplicitRemainingMs;
      const canRefineDeadline =
        upgradeFromText || hasExplicitRemainingMs || !this.kickCountdownHasExplicitMs;
      const driftAheadMs = this.countdownEndsAtPerfMs - newEndsAtPerfMs;
      const minDriftThresholdMs = this.kickCountdownHasExplicitMs
        ? serverSynced || this.serverClockOffsetMs !== null
          ? 15
          : 25
        : 250;
      const rawServerFasterBy =
        canRefineDeadline && driftAheadMs > minDriftThresholdMs && driftAheadMs <= 1500
          ? Math.round(driftAheadMs)
          : 0;
      const serverSlowerAdjustment =
        !upgradeFromText &&
        hasExplicitRemainingMs &&
        !this.kickCountdown.kickTriggered &&
        driftAheadMs < -minDriftThresholdMs &&
        driftAheadMs >= -1500;
      const serverFasterBy = upgradeFromText ? 0 : Math.min(500, rawServerFasterBy);
      const preFireLeadMs = this.getSquadRttPreFireLeadMs();
      const crossedThreshold =
        !this.kickCountdown.kickTriggered && remainingMs <= threshold + preFireLeadMs;

      if (upgradeFromText || serverFasterBy > 0 || serverSlowerAdjustment || crossedThreshold) {
        if (upgradeFromText) {
          this.countdownAccumulatedDelayMs = Math.max(
            this.countdownAccumulatedDelayMs,
            Math.max(0, Math.round(packetDelayMs))
          );
        } else if (serverFasterBy > 0) {
          this.countdownAccumulatedDelayMs += serverFasterBy;
        }
        if (
          upgradeFromText ||
          serverFasterBy > 0 ||
          serverSlowerAdjustment ||
          (crossedThreshold && newEndsAtPerfMs < this.countdownEndsAtPerfMs)
        ) {
          this.countdownEndsAtPerfMs = newEndsAtPerfMs;
          this.countdownAnchorPerfMs = recvPerfMs;
          this.countdownAnchorWallMs = recvWallMs;
          this.kickCountdown.endsAtMs = newEndsAtMs;
          this.kickCountdown.remainingMs = remainingMs;
        }
        if (statusMessage) {
          this.kickCountdown.statusMessage = statusMessage;
        }
        if (hasExplicitRemainingMs) {
          this.kickCountdownHasExplicitMs = true;
        }
        this.kickCountdown.serverSynced =
          Boolean(this.kickCountdown.serverSynced) || serverSynced || this.serverClockOffsetMs !== null;
        this.kickCountdown.serverClockOffsetMs = this.serverClockOffsetMs ?? 0;
        this.kickCountdown.accumulatedDelayMs = this.countdownAccumulatedDelayMs;
        this.kickCountdown.snapshotSentAtMs = Date.now();
        if (
          this.activeDuelSession &&
          this.activeDuelSession.room.toLowerCase() === room.toLowerCase()
        ) {
          this.activeDuelSession.countdownEndsAtMs = this.kickCountdown.endsAtMs;
          this.activeDuelSession.countdownEndsAtPerfMs = this.countdownEndsAtPerfMs;
          this.activeDuelSession.countdownAccumulatedDelayMs = this.countdownAccumulatedDelayMs;
        }
        this.rescheduleCountdownTimers();
        this.broadcastNow();
      }
      return;
    }

    this.resetCheckpointProbeState();
    this.countdownInitialRemainingMs = remainingMs;
    this.kickCountdownHasExplicitMs = hasExplicitRemainingMs;
    this.countdownEndsAtPerfMs = newEndsAtPerfMs;
    this.countdownAnchorPerfMs = recvPerfMs;
    this.countdownAnchorWallMs = recvWallMs;
    this.countdownAccumulatedDelayMs = Math.max(0, Math.round(packetDelayMs));
    this.kickCountdown = {
      active: true,
      room,
      durationMs: remainingMs + this.countdownAccumulatedDelayMs,
      startedAtMs: recvWallMs,
      endsAtMs: newEndsAtMs,
      remainingMs,
      statusMessage,
      kickTriggered: false,
      serverSynced: serverSynced || this.serverClockOffsetMs !== null,
      serverClockOffsetMs: this.serverClockOffsetMs ?? 0,
      accumulatedDelayMs: this.countdownAccumulatedDelayMs,
      checkedDelayCheckpoints: [],
      snapshotSentAtMs: Date.now(),
    };

    const ongoingDuelActive =
      this.duelRun.running ||
      (this.activeDuelSession &&
        this.activeDuelSession.room.toLowerCase() === room.toLowerCase() &&
        ((this.activeDuelSession.kickAllTriggeredAtMs !== null &&
          recvWallMs - this.activeDuelSession.kickAllTriggeredAtMs < 20_000) ||
          ((this.activeDuelSession.squadKicked.length > 0 ||
            this.activeDuelSession.enemyKicked.length > 0) &&
            recvWallMs - this.activeDuelSession.startedAtMs < 20_000)));

    if (!ongoingDuelActive) {
      const session =
        this.activeDuelSession &&
        this.activeDuelSession.room.toLowerCase() === room.toLowerCase() &&
        this.activeDuelSession.kickAllTriggeredAtMs === null
          ? this.activeDuelSession
          : this.createDuelSession(room, recvWallMs, recvPerfMs);
      session.countdownStartedAtMs = recvWallMs;
      session.countdownStartedAtPerfMs = recvPerfMs;
      session.countdownEndsAtMs = newEndsAtMs;
      session.countdownEndsAtPerfMs = newEndsAtPerfMs;
      session.countdownAccumulatedDelayMs = this.countdownAccumulatedDelayMs;
    }

    // Keep server clock offset and per-socket RTT fresh when a countdown begins
    for (const readyBot of this.bots.values()) {
      if (
        readyBot.status === 'ready' &&
        (readyBot.lastPingSentPerfMs === null || recvPerfMs - readyBot.lastPingSentPerfMs > 8000)
      ) {
        this.sendPing(readyBot);
      }
    }

    this.addLog('system', bot, 'duel.countdown_started', {
      room,
      remaining_ms: remainingMs,
      jeda_ms: this.countdownAccumulatedDelayMs,
      server_offset_ms: this.serverClockOffsetMs ?? 0,
      trigger_at_ms: threshold,
      status_message: statusMessage,
    });

    this.rescheduleCountdownTimers();
    this.broadcastNow();
  }

  private scheduleCountdownKickCheck(): void {
    if (!this.kickCountdown.active || this.kickCountdown.kickTriggered) return;
    this.getEffectiveCountdownRemainingMs();
    const threshold = Math.max(0, this.duelConfig.timerKickAllMs || 0);
    const preFireLeadMs = this.getSquadRttPreFireLeadMs();
    const anchorTriggerAtPerfMs = this.countdownEndsAtPerfMs - threshold;
    const earliestTriggerAtPerfMs = anchorTriggerAtPerfMs - preFireLeadMs;
    const waitMs = Math.max(0, earliestTriggerAtPerfMs - getPerfNow());

    if (waitMs <= 0.5) {
      this.triggerCountdownKickAll(anchorTriggerAtPerfMs);
      return;
    }

    const token = ++this.countdownKickToken;

    const isNodeRuntime =
      typeof process !== 'undefined' &&
      typeof process.versions === 'object' &&
      Boolean(process.versions?.node);
    const coarseThreshold = isNodeRuntime ? 4 : 6;
    const coarseLead = isNodeRuntime ? 2 : 3;

    // Wake up just a couple milliseconds early, then precision-check without saturating CPU.
    if (waitMs > coarseThreshold) {
      const coarseDelay = Math.max(1, Math.floor(waitMs - coarseLead));
      this.countdownKickCleanup = scheduleBgSafeTimeout(() => {
        this.countdownKickCleanup = null;
        if (token !== this.countdownKickToken) return;
        this.scheduleCountdownKickCheck();
      }, coarseDelay);
      return;
    }

    const g = globalThis as unknown as {
      setImmediate?: (cb: () => void) => void;
      MessageChannel?: typeof MessageChannel;
    };

    if (typeof g.setImmediate === 'function') {
      let hops = 0;
      const step = () => {
        if (
          token !== this.countdownKickToken ||
          !this.kickCountdown.active ||
          this.kickCountdown.kickTriggered
        ) {
          return;
        }
        this.getEffectiveCountdownRemainingMs();
        const curLeadMs = this.getSquadRttPreFireLeadMs();
        const curAnchorAtPerfMs = this.countdownEndsAtPerfMs - threshold;
        const curEarliestAtPerfMs = curAnchorAtPerfMs - curLeadMs;
        const rem = curEarliestAtPerfMs - getPerfNow();
        if (rem <= 0.5) {
          this.triggerCountdownKickAll(curAnchorAtPerfMs);
          return;
        }
        hops += 1;
        if (rem > coarseThreshold || hops >= 64) {
          this.countdownKickCleanup = scheduleBgSafeTimeout(() => {
            this.countdownKickCleanup = null;
            if (token !== this.countdownKickToken) return;
            this.scheduleCountdownKickCheck();
          }, Math.max(1, Math.floor(rem - coarseLead)));
          return;
        }
        g.setImmediate!(step);
      };
      g.setImmediate!(step);
      return;
    }

    if (typeof g.MessageChannel === 'function') {
      const ch = new g.MessageChannel!();
      let hops = 0;
      const closeChannel = () => {
        try {
          ch.port1.close();
          ch.port2.close();
        } catch {
          // ignore
        }
      };
      ch.port1.onmessage = () => {
        if (
          token !== this.countdownKickToken ||
          !this.kickCountdown.active ||
          this.kickCountdown.kickTriggered
        ) {
          closeChannel();
          return;
        }
        this.getEffectiveCountdownRemainingMs();
        const curLeadMs = this.getSquadRttPreFireLeadMs();
        const curAnchorAtPerfMs = this.countdownEndsAtPerfMs - threshold;
        const curEarliestAtPerfMs = curAnchorAtPerfMs - curLeadMs;
        const rem = curEarliestAtPerfMs - getPerfNow();
        if (rem <= 0.5) {
          closeChannel();
          this.triggerCountdownKickAll(curAnchorAtPerfMs);
          return;
        }
        hops += 1;
        if (rem > coarseThreshold || hops >= 128) {
          closeChannel();
          this.countdownKickCleanup = scheduleBgSafeTimeout(() => {
            this.countdownKickCleanup = null;
            if (token !== this.countdownKickToken) return;
            this.scheduleCountdownKickCheck();
          }, Math.max(1, Math.floor(rem - coarseLead)));
          return;
        }
        ch.port2.postMessage(null);
      };
      ch.port2.postMessage(null);
      return;
    }

    this.countdownKickCleanup = scheduleBgSafeTimeout(() => {
      this.countdownKickCleanup = null;
      if (token !== this.countdownKickToken) return;
      this.scheduleCountdownKickCheck();
    }, Math.max(1, Math.ceil(waitMs)));
  }

  private scheduleCountdownEndCheck(): void {
    if (!this.kickCountdown.active) return;
    const remaining = this.getEffectiveCountdownRemainingMs();
    if (remaining <= 0) {
      if (!this.kickCountdown.kickTriggered) {
        const threshold = Math.max(0, this.duelConfig.timerKickAllMs || 0);
        const pastZeroMs = Math.max(0, getPerfNow() - this.countdownEndsAtPerfMs);
        if (pastZeroMs <= Math.max(2000, threshold + 500)) {
          this.triggerCountdownKickAll(this.countdownEndsAtPerfMs - threshold);
        }
      }
      this.kickCountdown.active = false;
      this.kickCountdown.remainingMs = 0;
      this.kickCountdownHasExplicitMs = false;
      this.clearKickCountdownTimers();
      this.resetCheckpointProbeState();
      this.broadcastNow();
      return;
    }
    const stepDelay = remaining > 150 ? remaining - 30 : remaining + 10;
    this.countdownEndCleanup = scheduleBgSafeTimeout(() => {
      this.countdownEndCleanup = null;
      this.scheduleCountdownEndCheck();
    }, Math.max(1, stepDelay));
  }

  private preWarmKickState(): void {
    const room = this.duelConfig.arenaRoom.trim();
    if (!room) {
      this.preWarmedKickState = null;
      return;
    }
    const roomLower = room.toLowerCase();
    const readyBots = Array.from(this.bots.values())
      .filter((b) => this.isBotSocketOpen(b) && !b.kickedFromRooms.has(roomLower))
      .sort((a, b) => (a.slotIndex ?? 999) - (b.slotIndex ?? 999));
    const nowPerf = getPerfNow();
    for (const b of readyBots) {
      this.maybeRecoverAdaptiveLimits(b, nowPerf);
      this.pruneExpiredKickTimestamps(b.kickTimestamps, nowPerf, this.getEffectiveKickWindowMs(b, nowPerf));
    }
    const frames = new Map<string, string>();
    for (const raw of this.duelConfig.targets) {
      const clean = raw.trim();
      if (!clean || !this.isKickableTarget(clean)) continue;
      if (!frames.has(clean)) {
        frames.set(
          clean,
          JSON.stringify({
            type: 'room.kick',
            room,
            target_username: clean,
          })
        );
      }
    }
    this.preWarmedKickState = {
      roomLower,
      botIdsSig: readyBots.map((b) => b.id).join(','),
      frames,
      preFirePlan: this.computeSquadRttPreFirePlan(readyBots),
      warmedAtPerfMs: nowPerf,
    };
  }

  private schedulePreFireRttCalibration(): void {
    if (!this.kickCountdown.active || this.kickCountdown.kickTriggered) return;
    const threshold = Math.max(0, this.duelConfig.timerKickAllMs || 0);
    const remaining = this.getEffectiveCountdownRemainingMs();
    const calibrateBeforeTriggerMs = 2500;
    const waitMs = remaining - (threshold + calibrateBeforeTriggerMs);
    if (waitMs <= 250) {
      this.preWarmKickState();
      return;
    }

    this.countdownPreFireCalibrateCleanup = scheduleBgSafeTimeout(() => {
      this.countdownPreFireCalibrateCleanup = null;
      if (!this.kickCountdown.active || this.kickCountdown.kickTriggered) return;
      const nowPerf = getPerfNow();
      const pendingProbeBotId = this.pendingCountdownCheckpoint?.botId;
      for (const bot of this.bots.values()) {
        if (!this.isBotSocketOpen(bot)) continue;
        if (pendingProbeBotId && bot.id === pendingProbeBotId) continue;
        if (bot.lastPingSentPerfMs === null || nowPerf - bot.lastPingSentPerfMs > 3000) {
          this.sendPing(bot);
        }
      }
      this.preWarmKickState();
    }, waitMs);
  }

  private rescheduleCountdownTimers(): void {
    this.clearKickCountdownTimers();
    if (!this.kickCountdown.active) return;

    this.scheduleCountdownDelayCheckpoints();
    this.schedulePreFireRttCalibration();
    this.scheduleCountdownKickCheck();
    this.scheduleCountdownEndCheck();
  }

  private triggerCountdownKickAll(anchorPerfMs?: number): void {
    if (!this.kickCountdown.active || this.kickCountdown.kickTriggered) return;
    this.kickCountdown.kickTriggered = true;
    this.lastTriggeredCountdownEndsAtMs = this.kickCountdown.endsAtMs;
    if (
      this.activeDuelSession &&
      this.activeDuelSession.room.toLowerCase() === this.kickCountdown.room.toLowerCase()
    ) {
      this.activeDuelSession.countdownTriggeredAtRemainingMs = Math.max(
        0,
        Math.round(this.getEffectiveCountdownRemainingMs())
      );
    }

    if (this.duelRun.running) {
      this.scheduleBroadcast();
      return;
    }
    const threshold = Math.max(0, this.duelConfig.timerKickAllMs || 0);
    const resolvedAnchorPerfMs =
      anchorPerfMs !== undefined ? anchorPerfMs : this.countdownEndsAtPerfMs - threshold;
    void this.startKickAll(undefined, resolvedAnchorPerfMs)
      .then(() => {
        this.scheduleBroadcast();
      })
      .catch((err) => {
        const firstBot = Array.from(this.bots.values())[0] ?? { id: 'system', username: 'system' };
        this.addLog('system', firstBot, 'duel.countdown_kick_skipped', {
          message: (err as Error).message,
        });
        this.broadcastNow();
      });
  }

  public checkAndTriggerCountdownKick(overrideTimerKickAllMs?: number): boolean {
    if (typeof overrideTimerKickAllMs === 'number' && Number.isFinite(overrideTimerKickAllMs)) {
      this.duelConfig.timerKickAllMs = Math.max(0, Math.min(60_000, overrideTimerKickAllMs));
    }
    if (!this.kickCountdown.active || this.kickCountdown.kickTriggered) {
      return false;
    }
    const remaining = this.getEffectiveCountdownRemainingMs();
    const threshold = Math.max(0, this.duelConfig.timerKickAllMs || 0);
    const preFireLeadMs = this.getSquadRttPreFireLeadMs();
    if (remaining <= threshold + preFireLeadMs) {
      const anchorPerfMs = this.countdownEndsAtPerfMs - threshold;
      this.triggerCountdownKickAll(anchorPerfMs);
      return true;
    }
    this.rescheduleCountdownTimers();
    return false;
  }

  public onHostVisibilityResume(): void {
    if (!this.kickCountdown.active) return;
    const rem = this.getEffectiveCountdownRemainingMs();
    if (rem <= 0) {
      if (!this.kickCountdown.kickTriggered) {
        const threshold = Math.max(0, this.duelConfig.timerKickAllMs || 0);
        const pastZeroMs = Math.max(0, getPerfNow() - this.countdownEndsAtPerfMs);
        if (pastZeroMs <= Math.max(2000, threshold + 500)) {
          this.triggerCountdownKickAll(this.countdownEndsAtPerfMs - threshold);
        }
      }
      this.kickCountdown.active = false;
      this.kickCountdown.remainingMs = 0;
      this.kickCountdownHasExplicitMs = false;
      this.clearKickCountdownTimers();
      this.resetCheckpointProbeState();
      this.broadcastNow();
      return;
    }
    if (!this.kickCountdown.kickTriggered) {
      this.checkAndTriggerCountdownKick();
    } else {
      this.rescheduleCountdownTimers();
    }
    this.broadcastNow();
  }

  public resetKickCountdown(): void {
    this.clearKickCountdownTimers();
    this.resetCheckpointProbeState();
    this.countdownEndsAtPerfMs = 0;
    this.countdownAnchorPerfMs = 0;
    this.countdownAnchorWallMs = 0;
    this.countdownAccumulatedDelayMs = 0;
    this.countdownInitialRemainingMs = 0;
    this.lastTriggeredCountdownEndsAtMs = 0;
    this.kickCountdownHasExplicitMs = false;
    this.kickCountdown = {
      active: false,
      room: '',
      durationMs: 0,
      startedAtMs: 0,
      endsAtMs: 0,
      remainingMs: null,
      statusMessage: '',
      kickTriggered: false,
      serverSynced: this.serverClockOffsetMs !== null,
      serverClockOffsetMs: this.serverClockOffsetMs ?? 0,
      accumulatedDelayMs: 0,
      checkedDelayCheckpoints: [],
      snapshotSentAtMs: Date.now(),
    };
    this.duelConfig.autoListMs = 60_000;
    this.duelConfig.autoListEnabled = false;
    this.resetSuicideState(this.duelConfig.arenaRoom);
    this.syncAutoListTimer();
    this.broadcastNow();
  }

  private syncAutoListTimer(): void {
    if (this.autoListTimer) {
      clearInterval(this.autoListTimer);
      this.autoListTimer = null;
    }
    if (!this.duelConfig.autoListEnabled) return;

    this.autoListTimer = setInterval(() => {
      try {
        this.fetchParticipants(this.duelConfig.arenaRoom);
      } catch {
        // no ready bots
      }
    }, this.duelConfig.autoListMs);
  }

  public clearLogs(): void {
    this.logs = [];
    this.scheduleBroadcast();
  }

  public clearRoomEvents(room?: string): void {
    const cleanRoomLower = typeof room === 'string' ? room.trim().toLowerCase() : '';
    if (cleanRoomLower) {
      const removedIds = new Set<string>();
      this.roomEvents = this.roomEvents.filter((ev) => {
        const keep = ev.room.trim().toLowerCase() !== cleanRoomLower;
        if (!keep) removedIds.add(ev.id);
        return keep;
      });
      for (const id of removedIds) {
        this.pendingChatEchoIds.delete(id);
      }
    } else {
      this.roomEvents = [];
      this.pendingChatEchoIds.clear();
    }
    this.broadcastNow();
  }

  public resetStats(): void {
    for (const bot of this.bots.values()) {
      bot.votesSent = 0;
      bot.jobsCompleted = 0;
      bot.jobsFailed = 0;
    }
    this.pendingKickMeta.clear();
    this.recentTargetsKickedCheck.clear();
    this.duelStats = {
      totalVotesSent: 0,
      jobsSucceeded: 0,
      jobsFailed: 0,
      targetsKickedObserved: 0,
      squadRejoins: 0,
    };
    this.scheduleBroadcast();
  }

  public destroy(): void {
    if (this.autoListTimer) {
      clearInterval(this.autoListTimer);
      this.autoListTimer = null;
    }
    this.clearWingchunTimers();
    this.disconnectAll();
    this.activeDuelSession = null;
    this.logoutBank();
    if (this.broadcastTimer) {
      clearTimeout(this.broadcastTimer);
      this.broadcastTimer = null;
    }
    for (const client of this.clients) {
      try {
        client.close(4001, 'Session closed');
      } catch {
        // ignore
      }
    }
    this.clients.clear();
    this.snapshotListeners.clear();
  }
}
