export type BotConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'authenticating'
  | 'ready'
  | 'replaced'
  | 'error';

export type BotRole = 'troop' | 'bank';

export type TargetOrder = 'ascending' | 'descending' | 'random';

export type KickMethod = 'parallel' | 'rotary';

export type UiThemeId = 'midnight' | 'obsidian' | 'slate' | 'daylight';

export interface WalletInfo {
  balance_milli_cr: number;
  balance_cr: string;
  label: string;
}

export interface BotPublicState {
  id: string;
  slotIndex: number | null;
  role: BotRole;
  username: string;
  status: BotConnectionStatus;
  developerId: string | null;
  permissions: string[];
  wallet: WalletInfo | null;
  expiresAt: string | null;
  joinedRooms: string[];
  lastError: string | null;
  lastPingAt: string | null;
  lastPongAt: string | null;
  latencyMs: number | null;
  autoRejoin: boolean;
  votesSent: number;
  jobsCompleted: number;
  jobsFailed: number;
  connectedAt: string | null;
  kickCooldownUntilMs?: number | null;
  kickRejectStreak?: number;
}

export interface RoomParticipant {
  username: string;
  role?: string;
  level?: number;
  presence?: string;
  raw?: unknown;
}

export interface RoomTextEvent {
  id: string;
  timestamp: string;
  room: string;
  eventType: string;
  username: string;
  text: string;
  messageKind: string;
  receivedBy: string;
}

export interface TrackedJob {
  jobId: string;
  botId: string;
  botUsername: string;
  commandType: 'room.kick' | 'room.send_message';
  room: string;
  targetUsername?: string;
  message?: string;
  status: 'queued' | 'pending' | 'completed' | 'failed' | 'timeout' | 'unknown';
  createdAt: string;
  updatedAt: string;
  result?: unknown;
  error?: string;
}

export interface ProtocolLogEntry {
  id: string;
  timestamp: string;
  direction: 'send' | 'recv' | 'system';
  botId: string;
  botUsername: string;
  frameType: string;
  payload: unknown;
}

export interface DuelKickSettings {
  arenaRoom: string;
  autoListMs: number;
  autoListEnabled: boolean;
  timerKickAllMs: number;
  kickLimit: number;
  delaySocketMs: number;
  delayTargetMs: number;
  loopCount: number;
  autoLoop?: boolean;
  targetOrder: TargetOrder;
  kickMethod: KickMethod;
  socketDelayApply: number;
  targetDelayApply: number;
  rejectIsolationEnabled: boolean;
  rejectCooldownMs: number;
  autoRejoin: boolean;
  suicideEnabled: boolean;
  suicideFirstEnabled: boolean;
  suicideSecondEnabled: boolean;
  suicideTarget1Username: string;
  suicideTarget2Username: string;
  suicideMaxTargets: number;
  targets: string[];
  whitelist: string[];
}

export interface DuelRunStatus {
  running: boolean;
  sent: number;
  limit: number;
  currentLoop: number;
  totalLoops: number;
  autoLoop?: boolean;
  startedAt: string | null;
}

export interface KickCountdownState {
  active: boolean;
  room: string;
  durationMs: number;
  startedAtMs: number;
  endsAtMs: number;
  remainingMs: number | null;
  statusMessage: string;
  kickTriggered: boolean;
  serverSynced?: boolean;
  serverClockOffsetMs?: number;
  accumulatedDelayMs?: number;
  checkedDelayCheckpoints?: number[];
  snapshotSentAtMs?: number;
}

export interface DuelStats {
  totalVotesSent: number;
  jobsSucceeded: number;
  jobsFailed: number;
  targetsKickedObserved: number;
  squadRejoins: number;
}

export interface FlatRowState {
  botId: string;
  slotIndex: number | null;
  username: string;
  initialCr: string;
  targetCr: string;
  status: 'pending' | 'sending' | 'success' | 'failed' | 'skipped';
  note?: string;
}

export interface FlatRunStatus {
  running: boolean;
  mode: 'idle' | 'flat' | 'even_out';
  progress: number;
  total: number;
  totalSent: number;
  succeeded: number;
  failed: number;
  rows: FlatRowState[];
}

export interface DuelKickTimelineEvent {
  id: string;
  side: 'squad' | 'enemy';
  username: string;
  room: string;
  kickedAtMs: number;
  kickedAtIso: string;
  deltaFromCountdownStartMs: number | null;
  deltaFromCountdownEndMs: number | null;
  deltaFromKickAllStartMs: number | null;
  deltaFromDuelZeroMs: number | null;
  source: string;
  observedBy?: string;
}

export interface DuelAnalysisRecommendation {
  delaySocketMs: number;
  delayTargetMs: number;
  timerKickAllMs: number;
  outcome: 'win' | 'loss' | 'draw' | 'idle';
  headline: string;
  reasons: string[];
  avgRttMs: number | null;
  maxRttMs: number | null;
  minRttMs?: number | null;
  rttJitterMs?: number | null;
  temporalOneWayJitterMs?: number | null;
  expectedPostZeroArrivalMs?: number | null;
  wakeupLagMs?: number | null;
  serverClockSynced?: boolean;
  countdownDriftMs: number;
  firstSquadKickedOffsetMs: number | null;
  firstEnemyKickedOffsetMs: number | null;
  firstKickGapMs?: number | null;
  avgEnemyKickIntervalMs?: number | null;
  avgSquadKickIntervalMs?: number | null;
  avgEnemyVsSquadLeadMs?: number | null;
  loopsExecuted?: number;
  totalLoopsConfigured?: number;
  kickLimitUsed?: number;
  effectiveWindowMs?: number;
  firstBurstVotes?: number;
  firstBurstLoops?: number;
  estimatedLoop1Ms?: number;
  usedEstimatedLoop1Ms?: number;
  usedExpectedPostZeroArrivalMs?: number | null;
  sustainableDelaySocketMs?: number;
  estKicksPerSec?: number;
  estKicksPer500ms?: number;
  rateLimitWaitsCount?: number;
  rateLimitTotalWaitMs?: number;
  rateLimitRejections?: number;
  kickMethod?: KickMethod;
  socketDelayApply?: number;
  targetDelayApply?: number;
}

export interface DuelAnalysisReport {
  sessionId: string;
  room: string;
  startedAtMs: number | null;
  startedAtIso: string | null;
  endedAtMs: number | null;
  countdownStartedAtMs: number | null;
  countdownEndsAtMs: number | null;
  kickAllTriggeredAtMs: number | null;
  duelZeroAtMs?: number | null;
  countdownTriggeredAtRemainingMs: number | null;
  countdownAccumulatedDelayMs: number;
  usedConfig: {
    timerKickAllMs: number;
    kickLimit: number;
    delaySocketMs: number;
    delayTargetMs: number;
    loopCount: number;
    autoLoop?: boolean;
    kickMethod?: KickMethod;
    socketDelayApply?: number;
    targetDelayApply?: number;
  };
  loopsExecuted?: number;
  squadTotal: number;
  enemyTotal: number;
  totalVotesSent: number;
  jobsSucceeded: number;
  jobsFailed: number;
  squadKicked: DuelKickTimelineEvent[];
  enemyKicked: DuelKickTimelineEvent[];
  recommendation: DuelAnalysisRecommendation;
}

export interface SuicideState {
  enabled: boolean;
  firstEnabled: boolean;
  secondEnabled: boolean;
  target1Username: string;
  target2Username: string;
  maxTargets: number;
  room: string;
  detectedTargets: string[];
  suicidedTargets: string[];
  blockedReason: string | null;
  updatedAtMs: number | null;
}

export interface EngineSnapshot {
  engineInstanceId?: string;
  snapshotSeq?: number;
  bots: BotPublicState[];
  bankBot: BotPublicState | null;
  duelConfig: DuelKickSettings;
  duelRun: DuelRunStatus;
  duelStats: DuelStats;
  kickedTargets: string[];
  suicideState?: SuicideState;
  kickCountdown: KickCountdownState;
  lastDuelAnalysis: DuelAnalysisReport | null;
  flatRun: FlatRunStatus;
  participantsByRoom: Record<
    string,
    {
      room: string;
      participants: RoomParticipant[];
      updatedAt: string;
      queriedBy: string;
    }
  >;
  roomEvents: RoomTextEvent[];
  jobs: TrackedJob[];
  logs: ProtocolLogEntry[];
}

export type AllowedAuthUser = string;

export type DeviceLockStatus = 'pending' | 'approved' | 'blocked';

export interface ManagedDeviceLockRow {
  deviceId: string;
  label: string;
  platform: 'android-apk' | 'web';
  requestedUsername: string;
  boundUsername: string;
  status: DeviceLockStatus;
  updatedAtMs: number;
}

export interface AuthStatusResponse {
  ok: boolean;
  authenticated: boolean;
  user: AllowedAuthUser | null;
  isOwner: boolean;
  allowedUsers: AllowedAuthUser[];
  deviceLockEnabled?: boolean;
  cloudLockInitialized?: boolean;
  deviceStatus?: DeviceLockStatus | 'unregistered';
  deviceBoundUsername?: string;
  lockReason?: string | null;
}

export interface ManagedUserAccessRow {
  username: AllowedAuthUser;
  isOwner: boolean;
  enabled: boolean;
  bypassDeviceLock?: boolean;
  activeSessions: number;
  loggedInSquadCount?: number;
  connectingSquadCount?: number;
  totalSquadBots?: number;
  squadUsernames?: string[];
  bankBotActive?: boolean;
  bankUsername?: string | null;
}

export type TeamJournalOutcome = 'win' | 'loss' | 'draw' | 'idle';

export type JournalVisibility = 'public' | 'private';

export interface TeamJournalEntry {
  id: string;
  sessionId: string;
  username: AllowedAuthUser;
  room: string;
  outcome: TeamJournalOutcome;
  headline: string;
  startedAtMs: number;
  endedAtMs: number;
  recordedAtMs: number;
  updatedAtMs: number;
  squadTotal: number;
  squadKickedCount: number;
  enemyTotal: number;
  enemyKickedCount: number;
  squadKickedNames: string[];
  enemyKickedNames: string[];
  squadKickedOffsetsMs?: number[];
  enemyKickedOffsetsMs?: number[];
  totalVotesSent: number;
  jobsSucceeded: number;
  jobsFailed: number;
  loopsExecuted: number;
  rateLimitRejections: number;
  rateLimitWaitsCount: number;
  avgRttMs: number | null;
  minRttMs: number | null;
  firstKickGapMs: number | null;
  firstEnemyKickedOffsetMs: number | null;
  firstSquadKickedOffsetMs: number | null;
  usedConfig: {
    timerKickAllMs: number;
    kickLimit: number;
    delaySocketMs: number;
    delayTargetMs: number;
    loopCount: number;
    kickMethod: KickMethod;
    socketDelayApply: number;
    targetDelayApply: number;
  };
  recommendedConfig: {
    timerKickAllMs: number;
    delaySocketMs: number;
    delayTargetMs: number;
  };
  reasons: string[];
  note?: string;
}

export interface TeamJournalUserStats {
  username: AllowedAuthUser;
  visibility?: JournalVisibility;
  totalMatches: number;
  wins: number;
  losses: number;
  draws: number;
  idleMatches: number;
  winRatePct: number;
  totalEnemyKicked: number;
  totalSquadKicked: number;
  totalVotesSent: number;
  avgTimerKickAllMs: number | null;
  lastMatchAtMs: number | null;
}

export interface TeamJournalResponse {
  ok: boolean;
  myVisibility?: JournalVisibility;
  entries: TeamJournalEntry[];
  userStats: TeamJournalUserStats[];
  teamTotals: {
    totalMatches: number;
    wins: number;
    losses: number;
    draws: number;
    activeUsers: number;
    totalEnemyKicked: number;
    totalSquadKicked: number;
  };
}


