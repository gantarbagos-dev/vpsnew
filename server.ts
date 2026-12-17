import 'dotenv/config';
import express from 'express';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import fs from 'node:fs';
import WebSocket, { WebSocketServer } from 'ws';
import { MigBotEngine, type EngineSocket } from './src/engine/migBotEngine.ts';
import type {
  AllowedAuthUser,
  AuthStatusResponse,
  BotConnectionStatus,
  BotPublicState,
  BotRole,
  DeviceLockStatus,
  DuelAnalysisReport,
  DuelKickSettings,
  DuelRunStatus,
  DuelStats,
  EngineSnapshot,
  FlatRunStatus,
  JournalVisibility,
  KickCountdownState,
  ManagedDeviceLockRow,
  ManagedUserAccessRow,
  ProtocolLogEntry,
  RoomParticipant,
  RoomTextEvent,
  TargetOrder,
  TeamJournalEntry,
  TeamJournalResponse,
  TrackedJob,
  WalletInfo,
} from './src/types.ts';
import {
  MAX_TEAM_JOURNAL_ENTRIES,
  buildTeamJournalEntryFromReport,
  computeScopedTeamJournalResponse,
  resolveUserJournalVisibility,
  sanitizeJournalVisibilityMap,
  sanitizeTeamJournalEntries,
} from './src/lib/teamJournal.ts';

const DEFAULT_ALLOWED_AUTH_USERS: readonly string[] = [
  'janda',
  'cunong',
  'ciu',
  'gan',
  'socket',
  'arya',
  'din',
];
const OWNER_AUTH_USER = 'gan';
const USERNAME_PATTERN = /^[a-z0-9._-]{2,32}$/;
const AUTH_SESSION_TTL_MS = 365 * 24 * 60 * 60 * 1000;
const AUTH_STORE_DIR = path.resolve(process.cwd(), '.data');
const AUTH_ALLOWLIST_PATH = path.resolve(AUTH_STORE_DIR, 'access-allowlist.json');
const AUTH_SESSIONS_PATH = path.resolve(AUTH_STORE_DIR, 'auth-sessions.json');
const AUTH_DEVICES_PATH = path.resolve(AUTH_STORE_DIR, 'device-locks.json');
const TEAM_JOURNAL_PATH = path.resolve(AUTH_STORE_DIR, 'team-journal.json');
const JOURNAL_VISIBILITY_PATH = path.resolve(AUTH_STORE_DIR, 'journal-visibility.json');
const LOGIN_REJECT_MESSAGE = 'Akses login ditolak, silahkan hubungi gantar';
const DEVICE_ID_PATTERN = /^[a-z0-9_-]{8,64}$/;

const MIG33_WS_URL = 'wss://developer.mig33.id/developer/ws';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createFastMig33WebSocket(url: string): WebSocket {
  const ws = new WebSocket(url, { perMessageDeflate: false });
  const enableNoDelay = () => {
    try {
      const sock = (ws as unknown as { _socket?: { setNoDelay?: (noDelay?: boolean) => void } })._socket;
      sock?.setNoDelay?.(true);
    } catch {
      // ignore
    }
  };
  ws.on('upgrade', (res) => {
    try {
      res.socket?.setNoDelay?.(true);
    } catch {
      // ignore
    }
    enableNoDelay();
  });
  ws.on('open', enableNoDelay);
  return ws;
}


interface PersistedAllowlistStore {
  users: string[];
  blocked: string[];
  bypassDeviceUsers?: string[];
  deviceLockEnabled?: boolean;
}

interface PersistedDevicesStore {
  devices: ManagedDeviceLockRow[];
}

interface ActiveAuthSession {
  user: AllowedAuthUser;
  deviceId?: string;
  workspaceKey: string;
  expiresAt: number;
  sockets: Set<WebSocket>;
}

function buildWorkspaceKey(
  user: AllowedAuthUser,
  deviceId: string | undefined,
  tokenHash: string
): string {
  if (deviceId && DEVICE_ID_PATTERN.test(deviceId)) {
    return `${user}:${deviceId}`;
  }
  return `${user}:tok:${tokenHash.slice(0, 16)}`;
}

interface RateLimitBucket {
  fails: number;
  firstFailAt: number;
  blockedUntil: number;
}

class AuthManager {
  private allowedUsers: string[] = [...DEFAULT_ALLOWED_AUTH_USERS];
  private blockedUsers = new Set<string>();
  private bypassDeviceUsers = new Set<string>();
  private deviceLockEnabled = true;
  private devices = new Map<string, ManagedDeviceLockRow>();
  private sessions = new Map<string, ActiveAuthSession>();
  private rateLimits = new Map<string, RateLimitBucket>();
  private onWorkspaceReleased?: (workspaceKey: string) => void;

  constructor() {
    this.loadAllowlist();
    this.loadDevices();
    this.loadSessions();
  }

  public setWorkspaceReleasedHandler(fn: (workspaceKey: string) => void): void {
    this.onWorkspaceReleased = fn;
  }

  private releaseWorkspaceIfUnused(workspaceKey: string): void {
    const now = Date.now();
    for (const s of this.sessions.values()) {
      if (s.workspaceKey === workspaceKey && s.expiresAt > now) {
        return;
      }
    }
    this.onWorkspaceReleased?.(workspaceKey);
  }

  private loadSessions(): void {
    try {
      if (!fs.existsSync(AUTH_SESSIONS_PATH)) return;
      const raw = fs.readFileSync(AUTH_SESSIONS_PATH, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return;
      const now = Date.now();
      for (const item of parsed) {
        if (
          item &&
          typeof item === 'object' &&
          typeof (item as { tokenHash?: unknown }).tokenHash === 'string' &&
          typeof (item as { user?: unknown }).user === 'string' &&
          typeof (item as { expiresAt?: unknown }).expiresAt === 'number'
        ) {
          const entry = item as {
            tokenHash: string;
            user: string;
            deviceId?: unknown;
            expiresAt: number;
          };
          const normUser = entry.user.trim().toLowerCase();
          const devId =
            typeof entry.deviceId === 'string' && DEVICE_ID_PATTERN.test(entry.deviceId.trim().toLowerCase())
              ? entry.deviceId.trim().toLowerCase()
              : undefined;
          if (entry.tokenHash.length === 64 && USERNAME_PATTERN.test(normUser) && entry.expiresAt > now) {
            this.sessions.set(entry.tokenHash, {
              user: normUser,
              deviceId: devId,
              workspaceKey: buildWorkspaceKey(normUser, devId, entry.tokenHash),
              expiresAt: entry.expiresAt,
              sockets: new Set(),
            });
          }
        }
      }
    } catch {
      this.sessions.clear();
    }
  }

  private saveSessions(): void {
    try {
      if (!fs.existsSync(AUTH_STORE_DIR)) {
        fs.mkdirSync(AUTH_STORE_DIR, { recursive: true, mode: 0o700 });
      }
      const now = Date.now();
      const rows: Array<{
        tokenHash: string;
        user: AllowedAuthUser;
        deviceId?: string;
        expiresAt: number;
      }> = [];
      for (const [tokenHash, s] of this.sessions.entries()) {
        if (s.expiresAt > now) {
          rows.push({ tokenHash, user: s.user, deviceId: s.deviceId, expiresAt: s.expiresAt });
        }
      }
      const tmpPath = `${AUTH_SESSIONS_PATH}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(rows, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
      });
      fs.renameSync(tmpPath, AUTH_SESSIONS_PATH);
    } catch {
      // ignore session persistence errors
    }
  }

  private loadAllowlist(): void {
    try {
      if (!fs.existsSync(AUTH_ALLOWLIST_PATH)) return;
      const raw = fs.readFileSync(AUTH_ALLOWLIST_PATH, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedAllowlistStore>;
      if (parsed && Array.isArray(parsed.users)) {
        const cleanUsers: string[] = [];
        for (const u of parsed.users) {
          if (typeof u === 'string') {
            const norm = u.trim().toLowerCase();
            if (USERNAME_PATTERN.test(norm) && !cleanUsers.includes(norm)) {
              cleanUsers.push(norm);
            }
          }
        }
        if (!cleanUsers.includes(OWNER_AUTH_USER)) {
          cleanUsers.push(OWNER_AUTH_USER);
        }
        if (cleanUsers.length > 0) {
          this.allowedUsers = cleanUsers;
        }
      }
      if (parsed && Array.isArray(parsed.blocked)) {
        for (const u of parsed.blocked) {
          if (typeof u === 'string') {
            const norm = u.trim().toLowerCase();
            if (norm !== OWNER_AUTH_USER && this.allowedUsers.includes(norm)) {
              this.blockedUsers.add(norm);
            }
          }
        }
      }
      if (parsed && Array.isArray(parsed.bypassDeviceUsers)) {
        for (const u of parsed.bypassDeviceUsers) {
          if (typeof u === 'string') {
            const norm = u.trim().toLowerCase();
            if (this.allowedUsers.includes(norm)) {
              this.bypassDeviceUsers.add(norm);
            }
          }
        }
      }
      if (parsed && typeof parsed.deviceLockEnabled === 'boolean') {
        this.deviceLockEnabled = parsed.deviceLockEnabled;
      }
    } catch {
      this.allowedUsers = [...DEFAULT_ALLOWED_AUTH_USERS];
      this.blockedUsers.clear();
      this.bypassDeviceUsers.clear();
      this.deviceLockEnabled = true;
    }
  }

  private saveAllowlist(): void {
    if (!fs.existsSync(AUTH_STORE_DIR)) {
      fs.mkdirSync(AUTH_STORE_DIR, { recursive: true, mode: 0o700 });
    }
    const tmpPath = `${AUTH_ALLOWLIST_PATH}.tmp`;
    const payload: PersistedAllowlistStore = {
      users: [...this.allowedUsers],
      blocked: Array.from(this.blockedUsers),
      bypassDeviceUsers: Array.from(this.bypassDeviceUsers),
      deviceLockEnabled: this.deviceLockEnabled,
    };
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
    fs.renameSync(tmpPath, AUTH_ALLOWLIST_PATH);
  }

  private loadDevices(): void {
    try {
      if (!fs.existsSync(AUTH_DEVICES_PATH)) return;
      const raw = fs.readFileSync(AUTH_DEVICES_PATH, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedDevicesStore>;
      if (!parsed || !Array.isArray(parsed.devices)) return;
      for (const item of parsed.devices) {
        if (!item || typeof item !== 'object') continue;
        const devId = typeof item.deviceId === 'string' ? item.deviceId.trim().toLowerCase() : '';
        if (!DEVICE_ID_PATTERN.test(devId)) continue;
        const status: DeviceLockStatus =
          item.status === 'approved' || item.status === 'blocked' || item.status === 'pending'
            ? item.status
            : 'pending';
        const reqUser =
          typeof item.requestedUsername === 'string'
            ? item.requestedUsername.trim().toLowerCase()
            : '';
        const boundUser =
          typeof item.boundUsername === 'string' ? item.boundUsername.trim().toLowerCase() : '';
        this.devices.set(devId, {
          deviceId: devId,
          label:
            typeof item.label === 'string' && item.label.trim()
              ? item.label.trim().slice(0, 120)
              : 'MigSock Device',
          platform: item.platform === 'android-apk' ? 'android-apk' : 'web',
          requestedUsername: USERNAME_PATTERN.test(reqUser) ? reqUser : OWNER_AUTH_USER,
          boundUsername: USERNAME_PATTERN.test(boundUser) ? boundUser : '',
          status,
          updatedAtMs: typeof item.updatedAtMs === 'number' ? item.updatedAtMs : Date.now(),
        });
      }
    } catch {
      this.devices.clear();
    }
  }

  private saveDevices(): void {
    try {
      if (!fs.existsSync(AUTH_STORE_DIR)) {
        fs.mkdirSync(AUTH_STORE_DIR, { recursive: true, mode: 0o700 });
      }
      const tmpPath = `${AUTH_DEVICES_PATH}.tmp`;
      const payload: PersistedDevicesStore = {
        devices: Array.from(this.devices.values()),
      };
      fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
      });
      fs.renameSync(tmpPath, AUTH_DEVICES_PATH);
    } catch {
      // ignore device persistence errors
    }
  }

  private hashToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  private isRateLimited(key: string): boolean {
    const now = Date.now();
    const bucket = this.rateLimits.get(key);
    if (!bucket) return false;
    if (bucket.blockedUntil > now) return true;
    if (now - bucket.firstFailAt > 5 * 60 * 1000) {
      this.rateLimits.delete(key);
      return false;
    }
    return false;
  }

  private recordFailure(key: string): void {
    const now = Date.now();
    const curr = this.rateLimits.get(key);
    if (!curr || now - curr.firstFailAt > 5 * 60 * 1000) {
      this.rateLimits.set(key, { fails: 1, firstFailAt: now, blockedUntil: 0 });
      return;
    }
    curr.fails += 1;
    if (curr.fails >= 5) {
      curr.blockedUntil = now + 90_000;
    }
  }

  private clearFailure(key: string): void {
    this.rateLimits.delete(key);
  }

  private verifyMig33WebSocketLogin(username: string, password: string): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false;
      let sentLogin = false;
      const ws = createFastMig33WebSocket(MIG33_WS_URL);

      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        try {
          if (ws.readyState === WebSocket.OPEN) {
            ws.close(1000, ok ? 'auth_ok' : 'auth_fail');
          } else if (ws.readyState === WebSocket.CONNECTING) {
            ws.terminate();
          }
        } catch {
          try {
            ws.terminate();
          } catch {
            // ignore
          }
        }
        resolve(ok);
      };

      const timeout = setTimeout(() => {
        finish(false);
      }, 10_000);

      ws.on('message', (rawData) => {
        if (settled) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(rawData.toString()) as Record<string, unknown>;
        } catch {
          return;
        }
        const type = typeof msg.type === 'string' ? msg.type : '';
        const data = (msg.data && typeof msg.data === 'object' ? msg.data : {}) as Record<
          string,
          unknown
        >;

        if (type === 'auth.required' && !sentLogin) {
          sentLogin = true;
          ws.send(
            JSON.stringify({
              type: 'developer.login',
              username,
              password,
            })
          );
          return;
        }

        if (type === 'session.ready' && sentLogin) {
          const dev = (
            data.developer && typeof data.developer === 'object'
              ? data.developer
              : msg.developer && typeof msg.developer === 'object'
                ? msg.developer
                : {}
          ) as Record<string, unknown>;
          const verifiedName =
            typeof dev.username === 'string' ? dev.username.trim().toLowerCase() : username;
          finish(verifiedName === username);
          return;
        }

        if (type === 'error' || type === 'session.replaced') {
          finish(false);
        }
      });

      ws.on('error', () => {
        finish(false);
      });

      ws.on('close', () => {
        finish(false);
      });
    });
  }

  private createSession(user: AllowedAuthUser, deviceId?: string): string {
    const now = Date.now();
    const expiredKeys: string[] = [];
    for (const [k, s] of this.sessions.entries()) {
      if (s.expiresAt <= now) {
        for (const ws of s.sockets) {
          try {
            ws.close(4001, 'Session expired');
          } catch {
            // ignore
          }
        }
        this.sessions.delete(k);
        expiredKeys.push(s.workspaceKey);
      }
    }
    for (const wk of expiredKeys) {
      this.releaseWorkspaceIfUnused(wk);
    }
    const rawToken = crypto.randomBytes(32).toString('base64url');
    const tokenHash = this.hashToken(rawToken);
    this.sessions.set(tokenHash, {
      user,
      deviceId,
      workspaceKey: buildWorkspaceKey(user, deviceId, tokenHash),
      expiresAt: now + AUTH_SESSION_TTL_MS,
      sockets: new Set(),
    });
    this.saveSessions();
    return rawToken;
  }

  public verifyToken(token: string | null | undefined): ActiveAuthSession | null {
    if (!token || typeof token !== 'string') return null;
    const tokenHash = this.hashToken(token.trim());
    const session = this.sessions.get(tokenHash);
    if (!session) return null;
    if (session.expiresAt <= Date.now()) {
      for (const ws of session.sockets) {
        try {
          ws.close(4001, 'Session expired');
        } catch {
          // ignore
        }
      }
      this.sessions.delete(tokenHash);
      this.saveSessions();
      this.releaseWorkspaceIfUnused(session.workspaceKey);
      return null;
    }
    return session;
  }

  public attachSocket(token: string, ws: WebSocket): ActiveAuthSession | null {
    const session = this.verifyToken(token);
    if (!session) return null;
    session.sockets.add(ws);
    ws.on('close', () => {
      session.sockets.delete(ws);
    });
    return session;
  }

  public logoutToken(token: string | null | undefined): void {
    if (!token || typeof token !== 'string') return;
    const tokenHash = this.hashToken(token.trim());
    const session = this.sessions.get(tokenHash);
    if (!session) return;
    for (const ws of session.sockets) {
      try {
        ws.close(4001, 'Logged out');
      } catch {
        // ignore
      }
    }
    this.sessions.delete(tokenHash);
    this.saveSessions();
    this.releaseWorkspaceIfUnused(session.workspaceKey);
  }

  public revokeUserSessions(user: AllowedAuthUser): void {
    let changed = false;
    const releasedKeys: string[] = [];
    for (const [k, session] of this.sessions.entries()) {
      if (session.user === user) {
        for (const ws of session.sockets) {
          try {
            ws.close(4001, 'Access revoked');
          } catch {
            // ignore
          }
        }
        this.sessions.delete(k);
        releasedKeys.push(session.workspaceKey);
        changed = true;
      }
    }
    if (changed) {
      this.saveSessions();
      for (const wk of releasedKeys) {
        this.releaseWorkspaceIfUnused(wk);
      }
    }
  }

  public revokeDeviceSessions(deviceId: string, boundUsername?: string): void {
    const cleanDev = deviceId.trim().toLowerCase();
    let changed = false;
    const releasedKeys: string[] = [];
    for (const [k, session] of this.sessions.entries()) {
      if (session.user === OWNER_AUTH_USER) continue;
      const matchesDev = session.deviceId === cleanDev;
      const mismatchBound = Boolean(boundUsername && matchesDev && session.user !== boundUsername);
      if (matchesDev && (boundUsername === undefined || mismatchBound)) {
        for (const ws of session.sockets) {
          try {
            ws.close(4001, 'Device lock updated');
          } catch {
            // ignore
          }
        }
        this.sessions.delete(k);
        releasedKeys.push(session.workspaceKey);
        changed = true;
      }
    }
    if (changed) {
      this.saveSessions();
      for (const wk of releasedKeys) {
        this.releaseWorkspaceIfUnused(wk);
      }
    }
  }

  public async getStatusAsync(
    token: string | null | undefined,
    deviceIdRaw?: unknown
  ): Promise<AuthStatusResponse> {
    let session = this.verifyToken(token);
    const rawDevId =
      typeof deviceIdRaw === 'string' ? deviceIdRaw.trim().toLowerCase() : '';
    const devRecord = DEVICE_ID_PATTERN.test(rawDevId) ? this.devices.get(rawDevId) : undefined;

    let lockReason: string | null = null;
    if (session) {
      const user = session.user;
      if (
        user !== OWNER_AUTH_USER &&
        (!this.allowedUsers.includes(user) || this.blockedUsers.has(user))
      ) {
        lockReason = `Username "${user}" dikunci atau tidak diizinkan oleh owner (gan).`;
        this.logoutToken(token);
        session = null;
      } else if (
        user !== OWNER_AUTH_USER &&
        this.deviceLockEnabled &&
        !this.bypassDeviceUsers.has(user)
      ) {
        const checkDevId = DEVICE_ID_PATTERN.test(rawDevId) ? rawDevId : (session.deviceId ?? '');
        if (DEVICE_ID_PATTERN.test(checkDevId)) {
          const checkDev = this.devices.get(checkDevId);
          if (!checkDev) {
            lockReason = `Perangkat "${checkDevId}" belum terdaftar atau persetujuannya dihapus oleh owner (gan).`;
            this.logoutToken(token);
            session = null;
          } else if (checkDev.status !== 'approved') {
            lockReason =
              checkDev.status === 'blocked'
                ? `Perangkat "${checkDevId}" diblokir oleh owner (gan).`
                : `Perangkat "${checkDevId}" masih menunggu persetujuan owner (gan).`;
            this.logoutToken(token);
            session = null;
          } else if (checkDev.boundUsername && checkDev.boundUsername !== user) {
            lockReason = `Perangkat "${checkDevId}" dikunci khusus untuk username "${checkDev.boundUsername}".`;
            this.logoutToken(token);
            session = null;
          }
        }
      }

      if (session) {
        const nowMs = Date.now();
        if (session.expiresAt - nowMs < AUTH_SESSION_TTL_MS - 300_000) {
          session.expiresAt = nowMs + AUTH_SESSION_TTL_MS;
          this.saveSessions();
        }
      }
    }

    return {
      ok: true,
      authenticated: Boolean(session),
      user: session ? session.user : null,
      isOwner: session?.user === OWNER_AUTH_USER,
      allowedUsers: [...this.allowedUsers],
      deviceLockEnabled: this.deviceLockEnabled,
      cloudLockInitialized: false,
      deviceStatus: devRecord ? devRecord.status : 'unregistered',
      deviceBoundUsername: devRecord ? devRecord.boundUsername : '',
      lockReason,
    };
  }

  public getStatus(token: string | null | undefined): AuthStatusResponse {
    const session = this.verifyToken(token);
    return {
      ok: true,
      authenticated: Boolean(session),
      user: session ? session.user : null,
      isOwner: session?.user === OWNER_AUTH_USER,
      allowedUsers: [...this.allowedUsers],
      deviceLockEnabled: this.deviceLockEnabled,
    };
  }

  public async login(
    usernameRaw: unknown,
    passwordRaw: unknown,
    clientIp: string,
    deviceInput?: { deviceId?: unknown; deviceLabel?: unknown; platform?: unknown }
  ): Promise<{ token: string; user: AllowedAuthUser; isOwner: boolean }> {
    const startMs = Date.now();
    const failWithFloor = async (customMessage?: string): Promise<never> => {
      const elapsed = Date.now() - startMs;
      if (elapsed < 260) {
        await sleep(260 - elapsed);
      }
      throw new Error(customMessage || LOGIN_REJECT_MESSAGE);
    };

    const ipKey = `ip:${clientIp}`;
    if (this.isRateLimited(ipKey)) {
      return failWithFloor();
    }

    if (typeof usernameRaw !== 'string' || typeof passwordRaw !== 'string') {
      this.recordFailure(ipKey);
      return failWithFloor();
    }

    const username = usernameRaw.trim().toLowerCase();
    if (!USERNAME_PATTERN.test(username) || passwordRaw.length === 0) {
      this.recordFailure(ipKey);
      return failWithFloor();
    }

    const rawDeviceId =
      typeof deviceInput?.deviceId === 'string' ? deviceInput.deviceId.trim().toLowerCase() : '';
    const deviceLabel =
      typeof deviceInput?.deviceLabel === 'string' && deviceInput.deviceLabel.trim()
        ? deviceInput.deviceLabel.trim().slice(0, 120)
        : 'Web Browser';
    const platform: 'android-apk' | 'web' =
      deviceInput?.platform === 'android-apk' ? 'android-apk' : 'web';

    const isOwnerLogin = username === OWNER_AUTH_USER;
    if (!isOwnerLogin) {
      if (!this.allowedUsers.includes(username) || this.blockedUsers.has(username)) {
        this.recordFailure(ipKey);
        return failWithFloor(`Username "${username}" dikunci atau tidak diizinkan oleh owner (gan).`);
      }

      if (this.deviceLockEnabled && !this.bypassDeviceUsers.has(username)) {
        if (!DEVICE_ID_PATTERN.test(rawDeviceId)) {
          this.recordFailure(ipKey);
          return failWithFloor('ID Perangkat tidak valid atau tidak terbaca.');
        }
        const existingDev = this.devices.get(rawDeviceId);
        if (existingDev) {
          if (existingDev.status === 'blocked') {
            this.recordFailure(ipKey);
            return failWithFloor(`Perangkat "${rawDeviceId}" diblokir oleh owner (gan).`);
          }
          if (existingDev.status === 'pending') {
            return failWithFloor(
              `Perangkat "${rawDeviceId}" masih menunggu persetujuan owner (gan).`
            );
          }
          if (existingDev.boundUsername && existingDev.boundUsername !== username) {
            this.recordFailure(ipKey);
            return failWithFloor(
              `Perangkat "${rawDeviceId}" dikunci khusus untuk username "${existingDev.boundUsername}".`
            );
          }
        }
      }
    }

    const user = username as AllowedAuthUser;
    const userIpKey = `user:${clientIp}:${user}`;
    if (this.isRateLimited(userIpKey)) {
      return failWithFloor();
    }

    const valid = await this.verifyMig33WebSocketLogin(user, passwordRaw);
    if (!valid) {
      this.recordFailure(ipKey);
      this.recordFailure(userIpKey);
      return failWithFloor();
    }

    // Owner (gan) auto-approves their own device immediately on successful Mig33 login
    if (isOwnerLogin) {
      if (DEVICE_ID_PATTERN.test(rawDeviceId)) {
        const existingOwnerDev = this.devices.get(rawDeviceId);
        if (!existingOwnerDev || existingOwnerDev.status !== 'approved') {
          this.devices.set(rawDeviceId, {
            deviceId: rawDeviceId,
            label: deviceLabel,
            platform,
            requestedUsername: OWNER_AUTH_USER,
            boundUsername: existingOwnerDev?.boundUsername || OWNER_AUTH_USER,
            status: 'approved',
            updatedAtMs: Date.now(),
          });
          this.saveDevices();
        }
      }
    } else if (this.deviceLockEnabled && !this.bypassDeviceUsers.has(username)) {
      let devDoc = this.devices.get(rawDeviceId);
      if (!devDoc) {
        devDoc = {
          deviceId: rawDeviceId,
          label: deviceLabel,
          platform,
          requestedUsername: user,
          boundUsername: '',
          status: 'pending',
          updatedAtMs: Date.now(),
        };
        this.devices.set(rawDeviceId, devDoc);
        this.saveDevices();
        return failWithFloor(
          `Perangkat baru menunggu persetujuan owner (gan). Minta gan menyetujui ID ini di menu LOCK: ${rawDeviceId}`
        );
      }
      if (devDoc.status !== 'approved') {
        return failWithFloor(
          devDoc.status === 'blocked'
            ? `Perangkat "${rawDeviceId}" telah diblokir oleh owner (gan).`
            : `Perangkat "${rawDeviceId}" masih menunggu persetujuan owner (gan).`
        );
      }
      if (devDoc.boundUsername && devDoc.boundUsername !== user) {
        return failWithFloor(
          `Perangkat "${rawDeviceId}" dikunci khusus untuk username "${devDoc.boundUsername}".`
        );
      }
    }

    this.clearFailure(ipKey);
    this.clearFailure(userIpKey);
    const token = this.createSession(
      user,
      DEVICE_ID_PATTERN.test(rawDeviceId) ? rawDeviceId : undefined
    );
    return { token, user, isOwner: isOwnerLogin };
  }

  public getDeviceLockEnabled(): boolean {
    return this.deviceLockEnabled;
  }

  public setDeviceLockEnabled(enabled: boolean): boolean {
    this.deviceLockEnabled = enabled;
    this.saveAllowlist();
    return this.deviceLockEnabled;
  }

  public hasManagedUser(username: string): boolean {
    return this.allowedUsers.includes(username);
  }

  public getWorkspaceKeysForUser(username: string): string[] {
    const clean = username.trim().toLowerCase();
    const now = Date.now();
    const keys = new Set<string>();
    for (const s of this.sessions.values()) {
      if (s.user === clean && s.expiresAt > now) {
        keys.add(s.workspaceKey);
      }
    }
    return Array.from(keys);
  }

  public listManagedUsers(): ManagedUserAccessRow[] {
    return this.allowedUsers.map((username) => {
      let activeSessions = 0;
      const now = Date.now();
      for (const s of this.sessions.values()) {
        if (s.user === username && s.expiresAt > now) {
          activeSessions += 1;
        }
      }
      return {
        username,
        isOwner: username === OWNER_AUTH_USER,
        enabled: username === OWNER_AUTH_USER ? true : !this.blockedUsers.has(username),
        bypassDeviceLock: this.bypassDeviceUsers.has(username),
        activeSessions,
      };
    });
  }

  public listManagedDevices(): ManagedDeviceLockRow[] {
    const rank: Record<DeviceLockStatus, number> = { pending: 0, approved: 1, blocked: 2 };
    return Array.from(this.devices.values()).sort(
      (a, b) => rank[a.status] - rank[b.status] || b.updatedAtMs - a.updatedAtMs
    );
  }

  public approveOrAddDevice(params: {
    deviceId?: unknown;
    label?: unknown;
    platform?: unknown;
    boundUsername?: unknown;
  }): ManagedDeviceLockRow[] {
    if (typeof params.deviceId !== 'string') {
      throw new Error('ID Perangkat wajib diisi.');
    }
    const devId = params.deviceId.trim().toLowerCase();
    if (!DEVICE_ID_PATTERN.test(devId)) {
      throw new Error('Format Device ID tidak valid (8-64 karakter huruf kecil, angka, _ atau -).');
    }
    const bound =
      typeof params.boundUsername === 'string' ? params.boundUsername.trim().toLowerCase() : '';
    if (bound && !USERNAME_PATTERN.test(bound)) {
      throw new Error('Format username tujuan lock tidak valid.');
    }
    const existing = this.devices.get(devId);
    const label =
      typeof params.label === 'string' && params.label.trim()
        ? params.label.trim().slice(0, 120)
        : existing?.label || (devId.startsWith('apk-') ? 'Android APK' : 'Web Device');
    const platform: 'android-apk' | 'web' =
      params.platform === 'android-apk'
        ? 'android-apk'
        : params.platform === 'web'
          ? 'web'
          : existing?.platform || (devId.startsWith('apk-') ? 'android-apk' : 'web');

    this.devices.set(devId, {
      deviceId: devId,
      label,
      platform,
      requestedUsername: existing?.requestedUsername || bound || OWNER_AUTH_USER,
      boundUsername: bound,
      status: 'approved',
      updatedAtMs: Date.now(),
    });
    this.saveDevices();
    if (bound) {
      this.revokeDeviceSessions(devId, bound);
    }
    return this.listManagedDevices();
  }

  public updateDeviceStatus(params: {
    deviceId?: unknown;
    status?: unknown;
    boundUsername?: unknown;
  }): ManagedDeviceLockRow[] {
    if (typeof params.deviceId !== 'string') {
      throw new Error('ID Perangkat tidak valid.');
    }
    const devId = params.deviceId.trim().toLowerCase();
    const existing = this.devices.get(devId);
    if (!existing) {
      throw new Error('Perangkat tidak ditemukan.');
    }
    const nextStatus: DeviceLockStatus =
      params.status === 'approved' || params.status === 'blocked' || params.status === 'pending'
        ? params.status
        : existing.status;
    const bound =
      typeof params.boundUsername === 'string'
        ? params.boundUsername.trim().toLowerCase()
        : existing.boundUsername;
    if (bound && !USERNAME_PATTERN.test(bound)) {
      throw new Error('Format username tujuan lock tidak valid.');
    }

    this.devices.set(devId, {
      ...existing,
      status: nextStatus,
      boundUsername: bound,
      updatedAtMs: Date.now(),
    });
    this.saveDevices();

    if (nextStatus !== 'approved') {
      this.revokeDeviceSessions(devId);
    } else if (bound) {
      this.revokeDeviceSessions(devId, bound);
    }
    return this.listManagedDevices();
  }

  public deleteDevice(deviceIdRaw: unknown): ManagedDeviceLockRow[] {
    if (typeof deviceIdRaw !== 'string') {
      throw new Error('ID Perangkat tidak valid.');
    }
    const devId = deviceIdRaw.trim().toLowerCase();
    if (!this.devices.has(devId)) {
      throw new Error('Perangkat tidak ditemukan.');
    }
    this.devices.delete(devId);
    this.saveDevices();
    this.revokeDeviceSessions(devId);
    return this.listManagedDevices();
  }

  public addManagedUser(usernameRaw: unknown): ManagedUserAccessRow[] {
    if (typeof usernameRaw !== 'string') {
      throw new Error('Username wajib diisi.');
    }
    const uname = usernameRaw.trim().toLowerCase();
    if (!USERNAME_PATTERN.test(uname)) {
      throw new Error('Username harus 2-32 karakter (huruf kecil, angka, titik, garis bawah, atau hubung).');
    }
    if (this.allowedUsers.includes(uname)) {
      throw new Error(`Username "${uname}" sudah ada di daftar lock.`);
    }
    this.allowedUsers.push(uname);
    this.blockedUsers.delete(uname);
    this.saveAllowlist();
    return this.listManagedUsers();
  }

  public removeManagedUser(usernameRaw: unknown): ManagedUserAccessRow[] {
    if (typeof usernameRaw !== 'string') {
      throw new Error('Username tidak valid.');
    }
    const uname = usernameRaw.trim().toLowerCase();
    if (uname === OWNER_AUTH_USER) {
      throw new Error('Akun owner (gan) tidak dapat dihapus.');
    }
    if (!this.allowedUsers.includes(uname)) {
      throw new Error('Username tidak ditemukan di daftar lock.');
    }
    this.allowedUsers = this.allowedUsers.filter((u) => u !== uname);
    this.blockedUsers.delete(uname);
    this.bypassDeviceUsers.delete(uname);
    this.revokeUserSessions(uname);

    let devChanged = false;
    for (const [devId, dev] of this.devices.entries()) {
      if (dev.boundUsername === uname || (!dev.boundUsername && dev.requestedUsername === uname)) {
        this.devices.delete(devId);
        this.revokeDeviceSessions(devId);
        devChanged = true;
      }
    }
    if (devChanged) this.saveDevices();

    this.saveAllowlist();
    return this.listManagedUsers();
  }

  public updateManagedUser(params: {
    username?: unknown;
    enabled?: unknown;
    bypassDeviceLock?: unknown;
  }): ManagedUserAccessRow[] {
    if (typeof params.username !== 'string') {
      throw new Error('Username tidak valid.');
    }
    const uname = params.username.trim().toLowerCase();
    if (!this.allowedUsers.includes(uname)) {
      throw new Error('Username tidak termasuk daftar yang diizinkan.');
    }
    if (typeof params.enabled === 'boolean') {
      if (uname === OWNER_AUTH_USER && !params.enabled) {
        throw new Error('Akun owner (gan) tidak dapat diblokir.');
      }
      if (params.enabled) {
        this.blockedUsers.delete(uname);
      } else {
        this.blockedUsers.add(uname);
        this.revokeUserSessions(uname);
      }
    }
    if (typeof params.bypassDeviceLock === 'boolean') {
      if (params.bypassDeviceLock) {
        this.bypassDeviceUsers.add(uname);
      } else {
        this.bypassDeviceUsers.delete(uname);
      }
    }
    this.saveAllowlist();
    return this.listManagedUsers();
  }

  public syncManagedUsers(usersRaw: unknown): ManagedUserAccessRow[] {
    if (!Array.isArray(usersRaw)) {
      throw new Error('Daftar username tidak valid.');
    }
    const cleanUsers: string[] = [];
    for (const item of usersRaw) {
      if (typeof item === 'string') {
        const norm = item.trim().toLowerCase();
        if (USERNAME_PATTERN.test(norm) && !cleanUsers.includes(norm)) {
          cleanUsers.push(norm);
        }
      }
    }
    if (!cleanUsers.includes(OWNER_AUTH_USER)) {
      cleanUsers.push(OWNER_AUTH_USER);
    }

    const nextSet = new Set(cleanUsers);
    for (const prevUser of this.allowedUsers) {
      if (!nextSet.has(prevUser) && prevUser !== OWNER_AUTH_USER) {
        this.blockedUsers.delete(prevUser);
        this.bypassDeviceUsers.delete(prevUser);
        this.revokeUserSessions(prevUser);
      }
    }

    this.allowedUsers = cleanUsers;
    this.saveAllowlist();
    return this.listManagedUsers();
  }
}

function extractBearerToken(req: express.Request): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  return match ? match[1].trim() : null;
}

class TeamJournalManager {
  private entries: TeamJournalEntry[] = [];
  private visibilityByUser: Record<string, JournalVisibility> = {};

  constructor() {
    this.load();
    this.loadVisibility();
  }

  private load(): void {
    try {
      if (!fs.existsSync(TEAM_JOURNAL_PATH)) return;
      const raw = fs.readFileSync(TEAM_JOURNAL_PATH, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      this.entries = sanitizeTeamJournalEntries(parsed);
    } catch {
      this.entries = [];
    }
  }

  private loadVisibility(): void {
    try {
      if (!fs.existsSync(JOURNAL_VISIBILITY_PATH)) return;
      const raw = fs.readFileSync(JOURNAL_VISIBILITY_PATH, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      this.visibilityByUser = sanitizeJournalVisibilityMap(parsed);
    } catch {
      this.visibilityByUser = {};
    }
  }

  private save(): void {
    try {
      if (!fs.existsSync(AUTH_STORE_DIR)) {
        fs.mkdirSync(AUTH_STORE_DIR, { recursive: true, mode: 0o700 });
      }
      const tmpPath = `${TEAM_JOURNAL_PATH}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(this.entries, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
      });
      fs.renameSync(tmpPath, TEAM_JOURNAL_PATH);
    } catch {
      // ignore journal persistence errors
    }
  }

  private saveVisibility(): void {
    try {
      if (!fs.existsSync(AUTH_STORE_DIR)) {
        fs.mkdirSync(AUTH_STORE_DIR, { recursive: true, mode: 0o700 });
      }
      const tmpPath = `${JOURNAL_VISIBILITY_PATH}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(this.visibilityByUser, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
      });
      fs.renameSync(tmpPath, JOURNAL_VISIBILITY_PATH);
    } catch {
      // ignore visibility persistence errors
    }
  }

  public getUserVisibility(username: AllowedAuthUser): JournalVisibility {
    return resolveUserJournalVisibility(username, this.visibilityByUser, OWNER_AUTH_USER);
  }

  public setUserVisibility(
    username: AllowedAuthUser,
    visibility: JournalVisibility
  ): JournalVisibility {
    const clean = username.trim().toLowerCase();
    if (!clean || !USERNAME_PATTERN.test(clean)) {
      throw new Error('Username tidak valid.');
    }
    this.visibilityByUser[clean] = visibility;
    this.saveVisibility();
    return visibility;
  }

  public upsertFromReport(
    username: AllowedAuthUser,
    report: DuelAnalysisReport
  ): TeamJournalEntry {
    const cleanUser = username.trim().toLowerCase() || 'unknown';
    const targetId = `${cleanUser}:${report.sessionId}`;
    const existingIdx = this.entries.findIndex((e) => e.id === targetId);
    const prev = existingIdx >= 0 ? this.entries[existingIdx] : undefined;
    const nextEntry = buildTeamJournalEntryFromReport(cleanUser, report, prev);

    if (existingIdx >= 0) {
      this.entries[existingIdx] = nextEntry;
    } else {
      this.entries.unshift(nextEntry);
    }

    this.entries.sort(
      (a, b) => (b.endedAtMs || b.recordedAtMs) - (a.endedAtMs || a.recordedAtMs)
    );
    if (this.entries.length > MAX_TEAM_JOURNAL_ENTRIES) {
      this.entries.length = MAX_TEAM_JOURNAL_ENTRIES;
    }
    this.save();
    return nextEntry;
  }

  public getResponse(
    knownUsers: readonly string[],
    viewerUser: AllowedAuthUser
  ): TeamJournalResponse {
    return computeScopedTeamJournalResponse(
      this.entries,
      knownUsers,
      viewerUser,
      OWNER_AUTH_USER,
      this.visibilityByUser
    );
  }

  public updateNote(
    id: string,
    actorUser: AllowedAuthUser,
    isOwner: boolean,
    noteRaw: string
  ): TeamJournalEntry {
    const idx = this.entries.findIndex((e) => e.id === id);
    if (idx < 0) {
      throw new Error('Catatan pertandingan tidak ditemukan.');
    }
    const existing = this.entries[idx];
    const isSelf = existing.username === actorUser;
    const isTargetPrivate = this.getUserVisibility(existing.username) === 'private';
    if (!isSelf && (!isOwner || isTargetPrivate)) {
      throw new Error('Anda hanya dapat mengubah catatan pertandingan milik Anda sendiri.');
    }
    const cleanNote = noteRaw.trim().slice(0, 240);
    const updated: TeamJournalEntry = {
      ...existing,
      note: cleanNote || undefined,
      updatedAtMs: Date.now(),
    };
    this.entries[idx] = updated;
    this.save();
    return updated;
  }

  public deleteEntry(id: string, actorUser: AllowedAuthUser, isOwner: boolean): string {
    const idx = this.entries.findIndex((e) => e.id === id);
    if (idx < 0) {
      throw new Error('Riwayat pertandingan tidak ditemukan.');
    }
    const entryOwner = this.entries[idx].username;
    const isSelf = entryOwner === actorUser;
    const isTargetPrivate = this.getUserVisibility(entryOwner) === 'private';
    if (!isSelf && (!isOwner || isTargetPrivate)) {
      throw new Error('Hanya owner (gan) atau pemilik data yang dapat menghapus riwayat ini.');
    }
    this.entries.splice(idx, 1);
    this.save();
    return entryOwner;
  }

  public clear(actorUser: AllowedAuthUser, isOwner: boolean, targetUser?: string): number {
    const cleanTarget = targetUser?.trim().toLowerCase() || '';
    if (!isOwner) {
      if (cleanTarget && cleanTarget !== actorUser) {
        throw new Error('Anda hanya dapat menghapus riwayat pertandingan milik Anda sendiri.');
      }
      const before = this.entries.length;
      this.entries = this.entries.filter((e) => e.username !== actorUser);
      const removed = before - this.entries.length;
      if (removed > 0) this.save();
      return removed;
    }

    const before = this.entries.length;
    if (cleanTarget) {
      if (cleanTarget !== actorUser && this.getUserVisibility(cleanTarget) === 'private') {
        throw new Error('Journal user ini bersifat privat.');
      }
      this.entries = this.entries.filter((e) => e.username !== cleanTarget);
    } else {
      this.entries = this.entries.filter(
        (e) => e.username !== actorUser && this.getUserVisibility(e.username) === 'private'
      );
    }
    const removed = before - this.entries.length;
    if (removed > 0) this.save();
    return removed;
  }
}

async function startServer(): Promise<void> {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });
  app.use(express.json());
  app.use((err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err && typeof err === 'object' && 'type' in err && (err as { type?: string }).type === 'entity.parse.failed') {
      if (req.path.startsWith('/api')) {
        res.status(400).json({ ok: false, error: 'Payload JSON tidak valid.' });
        return;
      }
    }
    next(err);
  });

  const authManager = new AuthManager();
  const teamJournal = new TeamJournalManager();
  const engines = new Map<string, MigBotEngine>();
  const wsAuthedClients = new Map<WebSocket, AllowedAuthUser>();

  const broadcastJournalUpdated = (affectedUser?: AllowedAuthUser) => {
    const cleanAffected = affectedUser?.trim().toLowerCase() || '';
    const onlyAffectedUser =
      Boolean(cleanAffected) && teamJournal.getUserVisibility(cleanAffected) === 'private';
    const payload = JSON.stringify({ type: 'journal_updated', ts: Date.now() });
    for (const [client, clientUser] of Array.from(wsAuthedClients.entries())) {
      if (onlyAffectedUser && clientUser !== cleanAffected) {
        continue;
      }
      if (client.readyState === WebSocket.OPEN) {
        try {
          client.send(payload);
        } catch {
          wsAuthedClients.delete(client);
        }
      } else {
        wsAuthedClients.delete(client);
      }
    }
  };

  const getOrCreateEngine = (
    workspaceKey: string,
    sessionUser?: AllowedAuthUser
  ): MigBotEngine => {
    let instance = engines.get(workspaceKey);
    if (!instance) {
      const ownerUser = (sessionUser || workspaceKey.split(':')[0] || 'unknown')
        .trim()
        .toLowerCase();
      instance = new MigBotEngine((url) => createFastMig33WebSocket(url) as unknown as EngineSocket);
      instance.subscribeDuelFinalized((report) => {
        teamJournal.upsertFromReport(ownerUser, report);
        broadcastJournalUpdated(ownerUser);
      });
      engines.set(workspaceKey, instance);
    }
    return instance;
  };

  authManager.setWorkspaceReleasedHandler((workspaceKey) => {
    const instance = engines.get(workspaceKey);
    if (instance) {
      engines.delete(workspaceKey);
      instance.destroy();
    }
  });

  type AuthedRequest = express.Request & {
    authUser?: AllowedAuthUser;
    engine?: MigBotEngine;
  };

  const getReqEngine = (req: express.Request): MigBotEngine => {
    const instance = (req as AuthedRequest).engine;
    if (!instance) {
      throw new Error(LOGIN_REJECT_MESSAGE);
    }
    return instance;
  };

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, endpoint: MIG33_WS_URL });
  });

  app.get('/api/app-packages', (_req, res) => {
    const apkPath = path.resolve(process.cwd(), 'public', 'MIGSOCKNEW.apk');
    const zipPath = path.resolve(process.cwd(), 'public', 'MIGSOCKNEW-android-project.zip');
    const apkStat = fs.existsSync(apkPath) ? fs.statSync(apkPath) : null;
    const zipStat = fs.existsSync(zipPath) ? fs.statSync(zipPath) : null;
    res.json({
      apkReady: Boolean(apkStat && apkStat.size > 0),
      apkSizeBytes: apkStat ? apkStat.size : 0,
      zipReady: Boolean(zipStat && zipStat.size > 0),
      zipSizeBytes: zipStat ? zipStat.size : 0,
    });
  });

  app.get('/api/auth/status', async (req, res) => {
    res.json(await authManager.getStatusAsync(extractBearerToken(req), req.query?.deviceId));
  });

  app.post('/api/auth/login', async (req, res) => {
    try {
      const { username, password, deviceId, deviceLabel, platform } = (req.body ?? {}) as {
        username?: unknown;
        password?: unknown;
        deviceId?: unknown;
        deviceLabel?: unknown;
        platform?: unknown;
      };
      const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
      const result = await authManager.login(username, password, clientIp, {
        deviceId,
        deviceLabel,
        platform,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(401).json({ ok: false, error: (err as Error).message || LOGIN_REJECT_MESSAGE });
    }
  });

  app.post('/api/auth/logout', (req, res) => {
    authManager.logoutToken(extractBearerToken(req));
    res.json({ ok: true });
  });

  app.use('/api', (req, res, next) => {
    const session = authManager.verifyToken(extractBearerToken(req));
    if (!session) {
      res.status(401).json({ ok: false, error: LOGIN_REJECT_MESSAGE });
      return;
    }
    const authedReq = req as AuthedRequest;
    authedReq.authUser = session.user;
    authedReq.engine = getOrCreateEngine(session.workspaceKey, session.user);
    next();
  });

  const getUserEngines = (username: string): MigBotEngine[] => {
    const clean = username.trim().toLowerCase();
    const seen = new Set<MigBotEngine>();
    for (const wk of authManager.getWorkspaceKeysForUser(clean)) {
      const eng = engines.get(wk);
      if (eng) seen.add(eng);
    }
    const prefix = `${clean}:`;
    for (const [wk, eng] of engines.entries()) {
      if (wk.startsWith(prefix)) {
        seen.add(eng);
      }
    }
    return Array.from(seen);
  };

  const enrichManagedUsers = (rows: ManagedUserAccessRow[]): ManagedUserAccessRow[] => {
    return rows.map((row) => {
      let loggedInSquadCount = 0;
      let connectingSquadCount = 0;
      let totalSquadBots = 0;
      let bankBotActive = false;
      let bankUsername: string | null = null;
      const squadUsernames: string[] = [];
      const seenUsernames = new Set<string>();
      for (const eng of getUserEngines(row.username)) {
        const summary = eng.getSquadSocketSummary();
        loggedInSquadCount += summary.readyCount;
        connectingSquadCount += summary.connectingCount;
        totalSquadBots += summary.totalBots;
        if (summary.bankBotActive) {
          bankBotActive = true;
          if (!bankUsername && summary.bankUsername) {
            bankUsername = summary.bankUsername;
          }
        }
        for (const u of summary.readyUsernames) {
          const key = u.toLowerCase();
          if (!seenUsernames.has(key)) {
            seenUsernames.add(key);
            squadUsernames.push(u);
          }
        }
      }
      return {
        ...row,
        loggedInSquadCount,
        connectingSquadCount,
        totalSquadBots,
        squadUsernames,
        bankBotActive,
        bankUsername,
      };
    });
  };

  app.get('/api/auth/users', (req, res) => {
    const authUser = (req as express.Request & { authUser?: AllowedAuthUser }).authUser;
    if (authUser !== OWNER_AUTH_USER) {
      res.status(403).json({ ok: false, error: 'Hanya owner (gan) yang dapat mengakses menu ini.' });
      return;
    }
    res.json({
      ok: true,
      users: enrichManagedUsers(authManager.listManagedUsers()),
      devices: authManager.listManagedDevices(),
      deviceLockEnabled: authManager.getDeviceLockEnabled(),
    });
  });

  app.post('/api/auth/lock-settings', (req, res) => {
    const authUser = (req as express.Request & { authUser?: AllowedAuthUser }).authUser;
    if (authUser !== OWNER_AUTH_USER) {
      res.status(403).json({ ok: false, error: 'Hanya owner (gan) yang dapat mengubah pengaturan lock.' });
      return;
    }
    const enabled = (req.body ?? {})?.deviceLockEnabled !== false;
    res.json({
      ok: true,
      deviceLockEnabled: authManager.setDeviceLockEnabled(enabled),
    });
  });

  app.post('/api/auth/devices/approve', (req, res) => {
    const authUser = (req as express.Request & { authUser?: AllowedAuthUser }).authUser;
    if (authUser !== OWNER_AUTH_USER) {
      res.status(403).json({ ok: false, error: 'Hanya owner (gan) yang dapat menyetujui perangkat.' });
      return;
    }
    try {
      const devices = authManager.approveOrAddDevice((req.body ?? {}) as {
        deviceId?: unknown;
        label?: unknown;
        platform?: unknown;
        boundUsername?: unknown;
      });
      res.json({ ok: true, devices });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/auth/devices/status', (req, res) => {
    const authUser = (req as express.Request & { authUser?: AllowedAuthUser }).authUser;
    if (authUser !== OWNER_AUTH_USER) {
      res.status(403).json({ ok: false, error: 'Hanya owner (gan) yang dapat mengubah status perangkat.' });
      return;
    }
    try {
      const devices = authManager.updateDeviceStatus((req.body ?? {}) as {
        deviceId?: unknown;
        status?: unknown;
        boundUsername?: unknown;
      });
      res.json({ ok: true, devices });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/auth/devices/delete', (req, res) => {
    const authUser = (req as express.Request & { authUser?: AllowedAuthUser }).authUser;
    if (authUser !== OWNER_AUTH_USER) {
      res.status(403).json({ ok: false, error: 'Hanya owner (gan) yang dapat menghapus perangkat.' });
      return;
    }
    try {
      const devices = authManager.deleteDevice((req.body ?? {})?.deviceId);
      res.json({ ok: true, devices });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/auth/users/add', (req, res) => {
    const authUser = (req as express.Request & { authUser?: AllowedAuthUser }).authUser;
    if (authUser !== OWNER_AUTH_USER) {
      res.status(403).json({ ok: false, error: 'Hanya admin/owner (gan) yang dapat menambahkan username.' });
      return;
    }
    try {
      const users = enrichManagedUsers(authManager.addManagedUser((req.body ?? {})?.username));
      res.json({ ok: true, users, allowedUsers: users.map((u) => u.username) });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/auth/users/remove', (req, res) => {
    const authUser = (req as express.Request & { authUser?: AllowedAuthUser }).authUser;
    if (authUser !== OWNER_AUTH_USER) {
      res.status(403).json({ ok: false, error: 'Hanya admin/owner (gan) yang dapat menghapus username.' });
      return;
    }
    try {
      const users = enrichManagedUsers(authManager.removeManagedUser((req.body ?? {})?.username));
      res.json({
        ok: true,
        users,
        devices: authManager.listManagedDevices(),
        allowedUsers: users.map((u) => u.username),
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/auth/users/update', (req, res) => {
    const authUser = (req as express.Request & { authUser?: AllowedAuthUser }).authUser;
    if (authUser !== OWNER_AUTH_USER) {
      res.status(403).json({ ok: false, error: 'Hanya owner (gan) yang dapat mengubah akses.' });
      return;
    }
    try {
      const users = enrichManagedUsers(
        authManager.updateManagedUser((req.body ?? {}) as {
          username?: unknown;
          enabled?: unknown;
          bypassDeviceLock?: unknown;
        })
      );
      res.json({ ok: true, users, allowedUsers: users.map((u) => u.username) });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/auth/users/sync', (req, res) => {
    const authUser = (req as express.Request & { authUser?: AllowedAuthUser }).authUser;
    if (authUser !== OWNER_AUTH_USER) {
      res.status(403).json({ ok: false, error: 'Hanya owner (gan) yang dapat menyinkronkan akses.' });
      return;
    }
    try {
      const users = enrichManagedUsers(authManager.syncManagedUsers((req.body ?? {})?.users));
      res.json({ ok: true, users, allowedUsers: users.map((u) => u.username) });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/auth/users/clear-squad', (req, res) => {
    const authUser = (req as express.Request & { authUser?: AllowedAuthUser }).authUser;
    if (authUser !== OWNER_AUTH_USER) {
      res.status(403).json({ ok: false, error: 'Hanya owner (gan) yang dapat melakukan clear squad.' });
      return;
    }
    const rawUsername = (req.body ?? {})?.username;
    if (typeof rawUsername !== 'string') {
      res.status(400).json({ ok: false, error: 'Username target tidak valid.' });
      return;
    }
    const uname = rawUsername.trim().toLowerCase();
    if (!USERNAME_PATTERN.test(uname)) {
      res.status(400).json({ ok: false, error: 'Format username tidak valid.' });
      return;
    }
    const targetEngines = getUserEngines(uname);
    if (!authManager.hasManagedUser(uname) && targetEngines.length === 0) {
      res.status(404).json({ ok: false, error: 'Username tidak ditemukan di daftar lock.' });
      return;
    }

    let clearedBots = 0;
    let clearedEngines = 0;
    for (const eng of targetEngines) {
      const summary = eng.getSquadSocketSummary();
      const count = eng.clearSquadWebSockets(
        `WebSocket squad & bank @${uname} di-logout oleh admin (${OWNER_AUTH_USER}).`
      );
      if (count > 0 || summary.totalBots > 0 || summary.bankBotActive) {
        clearedBots += count;
        clearedEngines += 1;
      }
    }

    const users = enrichManagedUsers(authManager.listManagedUsers());
    res.json({
      ok: true,
      username: uname,
      clearedBots,
      clearedEngines,
      users,
    });
  });

  app.get('/api/state', (req, res) => {
    res.json(getReqEngine(req).getSnapshot());
  });

  app.post('/api/troops/login-all', (req, res) => {
    try {
      const { slots, connectNow } = req.body as {
        slots?: Array<{ slotIndex: number; username: string; password: string }>;
        connectNow?: boolean;
      };
      if (!Array.isArray(slots)) throw new Error('Data slot troop tidak valid.');
      const reqEngine = getReqEngine(req);
      const bots = reqEngine.syncTroopSlotsAndLogin(slots, connectNow !== false);
      res.json({ ok: true, count: bots.length, bots, snapshot: reqEngine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/bots', (req, res) => {
    try {
      const { username, password, connectNow, slotIndex } = req.body as {
        username?: string;
        password?: string;
        connectNow?: boolean;
        slotIndex?: number;
      };
      const reqEngine = getReqEngine(req);
      const bot = reqEngine.addBot(
        username ?? '',
        password ?? '',
        connectNow !== false,
        slotIndex ?? null
      );
      res.json({ ok: true, bot, snapshot: reqEngine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/bots/:id/connect', (req, res) => {
    try {
      const reqEngine = getReqEngine(req);
      reqEngine.connectBot(req.params.id);
      res.json({ ok: true, snapshot: reqEngine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/bots/:id/disconnect', (req, res) => {
    const reqEngine = getReqEngine(req);
    reqEngine.disconnectBot(req.params.id);
    res.json({ ok: true, snapshot: reqEngine.getSnapshot() });
  });

  app.delete('/api/bots/:id', (req, res) => {
    const reqEngine = getReqEngine(req);
    reqEngine.removeBot(req.params.id);
    res.json({ ok: true, snapshot: reqEngine.getSnapshot() });
  });

  app.post('/api/bots/connect-all', (req, res) => {
    const reqEngine = getReqEngine(req);
    reqEngine.connectAll();
    res.json({ ok: true, snapshot: reqEngine.getSnapshot() });
  });

  app.post('/api/bots/disconnect-all', (req, res) => {
    const reqEngine = getReqEngine(req);
    reqEngine.disconnectAll();
    res.json({ ok: true, snapshot: reqEngine.getSnapshot() });
  });

  app.post('/api/bots/ping', (req, res) => {
    try {
      const { botId } = (req.body ?? {}) as { botId?: string };
      const reqEngine = getReqEngine(req);
      if (botId) {
        reqEngine.pingBot(botId);
        res.json({ ok: true, count: 1 });
      } else {
        const count = reqEngine.pingAll();
        res.json({ ok: true, count });
      }
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/bank/login', (req, res) => {
    try {
      const { username, password } = req.body as { username?: string; password?: string };
      const reqEngine = getReqEngine(req);
      const bank = reqEngine.loginBank(username ?? '', password ?? '');
      res.json({ ok: true, bank, snapshot: reqEngine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/bank/logout', (req, res) => {
    const reqEngine = getReqEngine(req);
    reqEngine.logoutBank();
    res.json({ ok: true, snapshot: reqEngine.getSnapshot() });
  });

  app.post('/api/rooms/join', (req, res) => {
    try {
      const { room, botId } = req.body as { room?: string; botId?: string };
      const reqEngine = getReqEngine(req);
      if (botId) {
        if (!room) throw new Error('Nama room wajib diisi.');
        reqEngine.joinRoom(botId, room);
        res.json({ ok: true, dispatched: 1, snapshot: reqEngine.getSnapshot() });
      } else {
        const dispatched = reqEngine.joinRoomAll(room ?? '');
        res.json({ ok: true, dispatched, snapshot: reqEngine.getSnapshot() });
      }
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/rooms/leave', (req, res) => {
    try {
      const { room, botId } = req.body as { room?: string; botId?: string };
      const reqEngine = getReqEngine(req);
      if (botId) {
        if (!room) throw new Error('Nama room wajib diisi.');
        reqEngine.leaveRoom(botId, room);
        res.json({ ok: true, dispatched: 1, snapshot: reqEngine.getSnapshot() });
      } else {
        const dispatched = reqEngine.leaveRoomAll(room ?? '');
        res.json({ ok: true, dispatched, snapshot: reqEngine.getSnapshot() });
      }
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/rooms/participants', (req, res) => {
    try {
      const { room, botId, autoDetectTargets } = req.body as {
        room?: string;
        botId?: string;
        autoDetectTargets?: boolean;
      };
      const reqEngine = getReqEngine(req);
      reqEngine.fetchParticipants(room ?? '', botId, autoDetectTargets === true);
      res.json({ ok: true, snapshot: reqEngine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/duel/kick-all', async (req, res) => {
    try {
      const reqEngine = getReqEngine(req);
      const result = await reqEngine.startKickAll(req.body as Partial<DuelKickSettings>);
      res.json({ ok: true, ...result, snapshot: reqEngine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/duel/stop', (req, res) => {
    try {
      const reqEngine = getReqEngine(req);
      reqEngine.stopKickAll();
      res.json({ ok: true, snapshot: reqEngine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/duel/config', (req, res) => {
    try {
      const reqEngine = getReqEngine(req);
      const updated = reqEngine.updateDuelConfig((req.body ?? {}) as Partial<DuelKickSettings>);
      res.json({ ok: true, duelConfig: updated, snapshot: reqEngine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/duel/countdown/reset', (req, res) => {
    try {
      const reqEngine = getReqEngine(req);
      reqEngine.resetKickCountdown();
      res.json({ ok: true, snapshot: reqEngine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/duel/countdown/trigger', (req, res) => {
    const { timerKickAllMs } = (req.body ?? {}) as { timerKickAllMs?: number };
    const reqEngine = getReqEngine(req);
    const triggered = reqEngine.checkAndTriggerCountdownKick(timerKickAllMs);
    res.json({ ok: true, triggered });
  });

  app.post('/api/duel/targets/unkick', (req, res) => {
    const { username } = (req.body ?? {}) as { username?: string };
    const reqEngine = getReqEngine(req);
    if (username) {
      reqEngine.unmarkTargetKicked(username);
    }
    res.json({ ok: true, snapshot: reqEngine.getSnapshot() });
  });

  app.post('/api/duel/suicide/reset', (req, res) => {
    const reqEngine = getReqEngine(req);
    const suicideState = reqEngine.resetSuicideTracker();
    res.json({ ok: true, suicideState, snapshot: reqEngine.getSnapshot() });
  });

  app.post('/api/duel/suicide/trigger', (req, res) => {
    try {
      const { slot, username } = (req.body ?? {}) as { slot?: number; username?: string };
      const parsedSlot: 1 | 2 = slot === 2 ? 2 : 1;
      const reqEngine = getReqEngine(req);
      const result = reqEngine.triggerManualSelfKickSlot(parsedSlot, username);
      res.json({ ok: true, ...result, snapshot: reqEngine.getSnapshot() });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/rooms/message', (req, res) => {
    try {
      const { botId, room, message } = req.body as {
        botId?: string;
        room?: string;
        message?: string;
      };
      if (!botId) throw new Error('Pilih bot pengirim.');
      getReqEngine(req).sendRoomMessage(botId, room ?? '', message ?? '');
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/wallet/balance', (req, res) => {
    try {
      const { botId } = req.body as { botId?: string };
      const reqEngine = getReqEngine(req);
      if (botId) {
        reqEngine.fetchWalletBalance(botId);
      } else {
        reqEngine.fetchAllBalances();
      }
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/wallet/transfer', (req, res) => {
    try {
      const { botId, toUsername, amountMilliCr, pin, idempotencyKey } = req.body as {
        botId?: string;
        toUsername?: string;
        amountMilliCr?: number;
        pin?: string;
        idempotencyKey?: string;
      };
      if (!botId) throw new Error('Pilih akun pengirim.');
      const usedKey = getReqEngine(req).transferWallet({
        botId,
        toUsername: toUsername ?? '',
        amountMilliCr: Number(amountMilliCr),
        pin: pin ?? '',
        idempotencyKey,
      });
      res.json({ ok: true, idempotencyKey: usedKey });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/flat/run', async (req, res) => {
    try {
      const { pin, targetCr } = req.body as { pin?: string; targetCr?: number };
      await getReqEngine(req).runFlatTopup({ pin: pin ?? '', targetCr: Number(targetCr) });
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/flat/even-out', async (req, res) => {
    try {
      const { pinTroop } = req.body as { pinTroop?: string };
      await getReqEngine(req).runEvenOutBalance({ pinTroop: pinTroop ?? '' });
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/raw', (req, res) => {
    try {
      const { botId, payload } = req.body as {
        botId?: string;
        payload?: Record<string, unknown>;
      };
      if (!botId) throw new Error('Pilih bot terlebih dahulu.');
      if (!payload) throw new Error('Payload JSON tidak valid.');
      getReqEngine(req).sendRawFrame(botId, payload);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/logs/clear', (req, res) => {
    getReqEngine(req).clearLogs();
    res.json({ ok: true });
  });

  app.post('/api/stats/reset', (req, res) => {
    getReqEngine(req).resetStats();
    res.json({ ok: true });
  });

  app.get('/api/journal', (req, res) => {
    const authUser = ((req as AuthedRequest).authUser ?? '').trim().toLowerCase();
    const knownUsers = authManager.listManagedUsers().map((u) => u.username);
    res.json(teamJournal.getResponse(knownUsers, authUser));
  });

  app.post('/api/journal/visibility', (req, res) => {
    const authUser = ((req as AuthedRequest).authUser ?? '').trim().toLowerCase();
    try {
      const { visibility } = (req.body ?? {}) as { visibility?: unknown };
      if (visibility !== 'public' && visibility !== 'private') {
        throw new Error('Status visibilitas jurnal harus public atau private.');
      }
      const updated = teamJournal.setUserVisibility(authUser, visibility);
      broadcastJournalUpdated();
      res.json({ ok: true, visibility: updated });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/journal/note', (req, res) => {
    const authUser = ((req as AuthedRequest).authUser ?? '').trim().toLowerCase();
    try {
      const { id, note } = (req.body ?? {}) as { id?: unknown; note?: unknown };
      if (typeof id !== 'string' || !id.trim()) {
        throw new Error('ID pertandingan tidak valid.');
      }
      if (typeof note !== 'string') {
        throw new Error('Catatan tidak valid.');
      }
      const entry = teamJournal.updateNote(
        id.trim(),
        authUser,
        authUser === OWNER_AUTH_USER,
        note
      );
      broadcastJournalUpdated(entry.username);
      res.json({ ok: true, entry });
    } catch (err) {
      res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.delete('/api/journal/:id', (req, res) => {
    const authUser = ((req as AuthedRequest).authUser ?? '').trim().toLowerCase();
    try {
      const id = decodeURIComponent(req.params.id || '').trim();
      if (!id) throw new Error('ID pertandingan tidak valid.');
      const deletedOwner = teamJournal.deleteEntry(id, authUser, authUser === OWNER_AUTH_USER);
      broadcastJournalUpdated(deletedOwner);
      res.json({ ok: true });
    } catch (err) {
      res.status(403).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/journal/clear', (req, res) => {
    const authUser = ((req as AuthedRequest).authUser ?? '').trim().toLowerCase();
    try {
      const { username } = (req.body ?? {}) as { username?: unknown };
      const targetUser = typeof username === 'string' ? username : undefined;
      const removed = teamJournal.clear(
        authUser,
        authUser === OWNER_AUTH_USER,
        targetUser
      );
      if (removed > 0) {
        const cleanTarget = targetUser?.trim().toLowerCase();
        broadcastJournalUpdated(cleanTarget || (authUser === OWNER_AUTH_USER ? undefined : authUser));
      }
      res.json({ ok: true, removed });
    } catch (err) {
      res.status(403).json({ ok: false, error: (err as Error).message });
    }
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({ ok: false, error: 'Endpoint API tidak ditemukan.' });
  });

  const server = http.createServer(app);
  server.on('connection', (sock) => {
    try {
      sock.setNoDelay(true);
    } catch {
      // ignore
    }
  });
  const uiWss = new WebSocketServer({ server, path: '/api/ws', perMessageDeflate: false });
  const wsAliveMap = new WeakMap<WebSocket, boolean>();
  const wsHeartbeatTimer = setInterval(() => {
    for (const client of uiWss.clients) {
      if (wsAliveMap.get(client) === false) {
        try {
          client.terminate();
        } catch {
          // ignore
        }
        continue;
      }
      wsAliveMap.set(client, false);
      try {
        if (client.readyState === WebSocket.OPEN) {
          client.ping();
        }
      } catch {
        // ignore
      }
    }
  }, 20_000);
  uiWss.on('close', () => {
    clearInterval(wsHeartbeatTimer);
  });

  uiWss.on('connection', (ws) => {
    wsAliveMap.set(ws, true);
    let authed = false;
    const authTimeout = setTimeout(() => {
      if (!authed) {
        try {
          ws.close(4001, 'Auth timeout');
        } catch {
          // ignore
        }
      }
    }, 5000);

    ws.on('pong', () => {
      wsAliveMap.set(ws, true);
    });

    ws.on('message', (raw) => {
      wsAliveMap.set(ws, true);
      if (!authed) {
        clearTimeout(authTimeout);
        try {
          const parsed = JSON.parse(raw.toString()) as { type?: string; token?: string };
          const session =
            parsed.type === 'auth' && typeof parsed.token === 'string'
              ? authManager.attachSocket(parsed.token, ws)
              : null;
          if (session) {
            authed = true;
            wsAuthedClients.set(ws, session.user);
            const userEngine = getOrCreateEngine(session.workspaceKey, session.user);
            userEngine.registerUiClient(ws as unknown as EngineSocket);
            return;
          }
        } catch {
          // invalid frame
        }
        try {
          ws.close(4001, 'Unauthorized');
        } catch {
          // ignore
        }
        return;
      }

      try {
        const parsed = JSON.parse(raw.toString()) as { type?: string };
        if (parsed.type === 'ping' && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
        }
      } catch {
        // ignore non-JSON frames
      }
    });

    ws.on('close', () => {
      clearTimeout(authTimeout);
      wsAuthedClients.delete(ws);
    });
  });

  app.get('/MIGSOCKNEW.apk', (_req, res) => {
    const apkPath = path.resolve(process.cwd(), 'public', 'MIGSOCKNEW.apk');
    if (!fs.existsSync(apkPath)) {
      res.status(404).send('MIGSOCKNEW.apk belum selesai dibuat.');
      return;
    }
    res.setHeader('Content-Type', 'application/vnd.android.package-archive');
    res.download(apkPath, 'MIGSOCKNEW.apk');
  });

  app.get('/MIGSOCKNEW-android-project.zip', (_req, res) => {
    const zipPath = path.resolve(process.cwd(), 'public', 'MIGSOCKNEW-android-project.zip');
    if (!fs.existsSync(zipPath)) {
      res.status(404).send('Not found');
      return;
    }
    res.download(zipPath, 'MIGSOCKNEW-android-project.zip');
  });

  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: 'spa',
    });
    app.get('/@vite/client', async (_req, res, next) => {
      try {
        const transformed = await vite.transformRequest('/@vite/client');
        if (!transformed?.code) {
          next();
          return;
        }
        const patchedCode = transformed.code
          .replace(
            /transport\.connect\(createHMRHandler\(handleMessage\)\);?/,
            '/* HMR WebSocket disabled */'
          )
          .replace(
            /else throw new SendBeforeConnectError\("send was called before connect"\);/,
            'else return;'
          );
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.send(patchedCode);
      } catch {
        next();
      }
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  const port = Number(process.env.PORT || 3000);
  server.listen(port, '0.0.0.0', () => {
    console.log(`MIGSOCK Duel V2 server listening on http://0.0.0.0:${port}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
