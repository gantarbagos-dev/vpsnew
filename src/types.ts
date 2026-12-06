export type BotConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'authenticating'
  | 'ready'
  | 'replaced'
  | 'error';

export type BotRole = 'troop' | 'bank';

export type TargetOrder = 'ascending' | 'descending' | 'random';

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
  targetOrder: TargetOrder;
  autoRejoin: boolean;
  targets: string[];
  whitelist: string[];
}

export interface DuelRunStatus {
  running: boolean;
  sent: number;
  limit: number;
  currentLoop: number;
  totalLoops: number;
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

export interface EngineSnapshot {
  bots: BotPublicState[];
  bankBot: BotPublicState | null;
  duelConfig: DuelKickSettings;
  duelRun: DuelRunStatus;
  duelStats: DuelStats;
  kickedTargets: string[];
  kickCountdown: KickCountdownState;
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
}


