import {
  MigBotEngine,
  SOCKET_OPEN,
  type EngineSocket,
} from '../engine/migBotEngine';
import type {
  AllowedAuthUser,
  AuthStatusResponse,
  DeviceLockStatus,
  DuelAnalysisReport,
  DuelKickSettings,
  EngineSnapshot,
  JournalVisibility,
  ManagedDeviceLockRow,
  ManagedUserAccessRow,
  TeamJournalEntry,
} from '../types';
import {
  MAX_TEAM_JOURNAL_ENTRIES,
  buildTeamJournalEntryFromReport,
  computeScopedTeamJournalResponse,
  resolveUserJournalVisibility,
  sanitizeJournalVisibilityMap,
  sanitizeTeamJournalEntries,
} from './teamJournal';
import {
  enforcePostLoginDeviceLock,
  fetchCloudLockDevice,
  fetchGlobalLockConfig,
  verifyPreLoginLocks,
} from './lockService';
import { getClientDeviceIdentity, type ClientDeviceIdentity } from './deviceIdentity';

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
const DEVICE_ID_PATTERN = /^[a-z0-9_-]{8,64}$/;
const LOGIN_REJECT_MESSAGE = 'Akses login ditolak, silahkan hubungi gantar';
const ALLOWLIST_STORAGE_KEY = 'migsock_local_allowlist_v1';
const DEVICES_STORAGE_KEY = 'migsock_local_devices_v1';
const SESSIONS_STORAGE_KEY = 'migsock_local_sessions_v1';
const TEAM_JOURNAL_STORAGE_KEY = 'migsock_local_team_journal_v1';
const JOURNAL_VISIBILITY_STORAGE_KEY = 'migsock_local_journal_visibility_v1';
const AUTH_SESSION_TTL_MS = 365 * 24 * 60 * 60 * 1000;

export function isApkLocalMode(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    if (window.navigator.userAgent.includes('MigSockLocalApk/')) {
      return true;
    }
    if (
      Boolean(
        (window as unknown as { MigSockAndroidBridge?: { isLocalApk?: () => boolean } })
          .MigSockAndroidBridge?.isLocalApk?.()
      )
    ) {
      return true;
    }
    const params = new URLSearchParams(window.location.search);
    if (params.get('apk_local') === '1') {
      window.localStorage.setItem('migsock_apk_local', '1');
      return true;
    }
    const host = window.location.hostname;
    if ((host === 'localhost' || host === '127.0.0.1') && window.localStorage.getItem('migsock_apk_local') === '1') {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function getRelayWsUrl(): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/mig33-relay`;
}

function createRelaySocket(_targetUrl: string): EngineSocket {
  const raw = new window.WebSocket(getRelayWsUrl());
  const listeners = {
    open: new Set<() => void>(),
    message: new Set<(data: string) => void>(),
    error: new Set<(err: Error) => void>(),
    close: new Set<(code: number, reason?: string) => void>(),
  };

  raw.onopen = () => {
    for (const fn of listeners.open) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
  };

  raw.onmessage = (ev) => {
    const text = typeof ev.data === 'string' ? ev.data : String(ev.data ?? '');
    for (const fn of listeners.message) {
      try {
        fn(text);
      } catch {
        // ignore
      }
    }
  };

  raw.onerror = () => {
    const err = new Error('Koneksi WebSocket gagal');
    for (const fn of listeners.error) {
      try {
        fn(err);
      } catch {
        // ignore
      }
    }
  };

  raw.onclose = (ev) => {
    for (const fn of listeners.close) {
      try {
        fn(ev.code, ev.reason || '');
      } catch {
        // ignore
      }
    }
  };

  const wrapper: EngineSocket = {
    get readyState() {
      return raw.readyState;
    },
    send(data: string) {
      if (raw.readyState === window.WebSocket.OPEN) {
        raw.send(data);
      }
    },
    close(code?: number, reason?: string) {
      try {
        if (
          raw.readyState === window.WebSocket.CLOSING ||
          raw.readyState === window.WebSocket.CLOSED
        ) {
          return;
        }
        if (code !== undefined) {
          raw.close(code, reason);
        } else {
          raw.close();
        }
      } catch {
        try {
          raw.close();
        } catch {
          // ignore
        }
      }
    },
    terminate() {
      try {
        if (
          raw.readyState === window.WebSocket.CLOSING ||
          raw.readyState === window.WebSocket.CLOSED
        ) {
          return;
        }
        raw.close();
      } catch {
        // ignore
      }
    },
    removeAllListeners() {
      listeners.open.clear();
      listeners.message.clear();
      listeners.error.clear();
      listeners.close.clear();
      raw.onopen = null;
      raw.onmessage = null;
      raw.onerror = null;
      raw.onclose = null;
    },
    on(event: 'open' | 'message' | 'error' | 'close', listener: (...args: never[]) => void) {
      (listeners[event] as Set<(...args: unknown[]) => void>).add(
        listener as (...args: unknown[]) => void
      );
    },
  };

  return wrapper;
}

function randomToken(): string {
  const bytes = new Uint8Array(32);
  window.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

interface PersistedAllowlistStore {
  users: string[];
  blocked: string[];
  bypassDevice?: string[];
  deviceLockEnabled?: boolean;
}

class LocalAuthManager {
  private allowedUsers: string[] = [...DEFAULT_ALLOWED_AUTH_USERS];
  private blockedUsers = new Set<string>();
  private bypassDeviceUsers = new Set<string>();
  private deviceLockEnabled = true;
  private devices = new Map<string, ManagedDeviceLockRow>();
  private sessions = new Map<string, { user: AllowedAuthUser; expiresAt: number; deviceId?: string }>();
  private fails = 0;
  private blockedUntil = 0;

  constructor() {
    this.loadAllowlist();
    this.loadDevices();
    this.loadSessions();
  }

  private loadSessions(): void {
    try {
      const raw = window.localStorage.getItem(SESSIONS_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return;
      const now = Date.now();
      for (const item of parsed) {
        if (
          item &&
          typeof item === 'object' &&
          typeof (item as { token?: unknown }).token === 'string' &&
          typeof (item as { user?: unknown }).user === 'string' &&
          typeof (item as { expiresAt?: unknown }).expiresAt === 'number'
        ) {
          const entry = item as { token: string; user: string; expiresAt: number; deviceId?: unknown };
          const normUser = entry.user.trim().toLowerCase();
          const devId =
            typeof entry.deviceId === 'string' && DEVICE_ID_PATTERN.test(entry.deviceId.trim().toLowerCase())
              ? entry.deviceId.trim().toLowerCase()
              : undefined;
          if (entry.token.length >= 16 && USERNAME_PATTERN.test(normUser) && entry.expiresAt > now) {
            this.sessions.set(entry.token, { user: normUser, expiresAt: entry.expiresAt, deviceId: devId });
          }
        }
      }
    } catch {
      this.sessions.clear();
    }
  }

  private saveSessions(): void {
    try {
      const now = Date.now();
      const rows: Array<{ token: string; user: AllowedAuthUser; expiresAt: number; deviceId?: string }> = [];
      for (const [token, s] of this.sessions.entries()) {
        if (s.expiresAt > now) {
          rows.push({
            token,
            user: s.user,
            expiresAt: s.expiresAt,
            ...(s.deviceId ? { deviceId: s.deviceId } : {}),
          });
        }
      }
      if (rows.length > 0) {
        window.localStorage.setItem(SESSIONS_STORAGE_KEY, JSON.stringify(rows));
      } else {
        window.localStorage.removeItem(SESSIONS_STORAGE_KEY);
      }
    } catch {
      // ignore storage errors
    }
  }

  private loadAllowlist(): void {
    try {
      const raw = window.localStorage.getItem(ALLOWLIST_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Partial<PersistedAllowlistStore>;
      if (Array.isArray(parsed.users)) {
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
      if (Array.isArray(parsed.blocked)) {
        for (const u of parsed.blocked) {
          if (typeof u === 'string') {
            const norm = u.trim().toLowerCase();
            if (norm !== OWNER_AUTH_USER && this.allowedUsers.includes(norm)) {
              this.blockedUsers.add(norm);
            }
          }
        }
      }
      if (Array.isArray(parsed.bypassDevice)) {
        for (const u of parsed.bypassDevice) {
          if (typeof u === 'string') {
            const norm = u.trim().toLowerCase();
            if (this.allowedUsers.includes(norm)) {
              this.bypassDeviceUsers.add(norm);
            }
          }
        }
      }
      if (typeof parsed.deviceLockEnabled === 'boolean') {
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
    try {
      const payload: PersistedAllowlistStore = {
        users: [...this.allowedUsers],
        blocked: Array.from(this.blockedUsers),
        bypassDevice: Array.from(this.bypassDeviceUsers),
        deviceLockEnabled: this.deviceLockEnabled,
      };
      window.localStorage.setItem(ALLOWLIST_STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // ignore storage errors
    }
  }

  private loadDevices(): void {
    try {
      const raw = window.localStorage.getItem(DEVICES_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return;
      for (const item of parsed) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Partial<ManagedDeviceLockRow>;
        const devId = typeof rec.deviceId === 'string' ? rec.deviceId.trim().toLowerCase() : '';
        if (!DEVICE_ID_PATTERN.test(devId)) continue;
        this.devices.set(devId, {
          deviceId: devId,
          label: typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim().slice(0, 120) : 'Device',
          platform: rec.platform === 'android-apk' ? 'android-apk' : 'web',
          requestedUsername:
            typeof rec.requestedUsername === 'string' ? rec.requestedUsername.trim().toLowerCase() : OWNER_AUTH_USER,
          boundUsername:
            typeof rec.boundUsername === 'string' ? rec.boundUsername.trim().toLowerCase() : '',
          status:
            rec.status === 'approved' || rec.status === 'blocked' || rec.status === 'pending'
              ? rec.status
              : 'pending',
          updatedAtMs: typeof rec.updatedAtMs === 'number' ? rec.updatedAtMs : Date.now(),
        });
      }
    } catch {
      this.devices.clear();
    }
  }

  private saveDevices(): void {
    try {
      const rows = Array.from(this.devices.values());
      if (rows.length > 0) {
        window.localStorage.setItem(DEVICES_STORAGE_KEY, JSON.stringify(rows));
      } else {
        window.localStorage.removeItem(DEVICES_STORAGE_KEY);
      }
    } catch {
      // ignore storage errors
    }
  }

  private revokeUserSessions(username: string): void {
    const clean = username.trim().toLowerCase();
    let changed = false;
    for (const [k, s] of this.sessions.entries()) {
      if (s.user === clean) {
        this.sessions.delete(k);
        changed = true;
      }
    }
    if (changed) this.saveSessions();
  }

  private revokeDeviceSessions(deviceId: string, exceptBoundUsername?: string): void {
    const cleanDev = deviceId.trim().toLowerCase();
    let changed = false;
    for (const [k, s] of this.sessions.entries()) {
      if (s.user === OWNER_AUTH_USER) continue;
      if (s.deviceId && s.deviceId === cleanDev) {
        if (!exceptBoundUsername || s.user !== exceptBoundUsername) {
          this.sessions.delete(k);
          changed = true;
        }
      }
    }
    if (changed) this.saveSessions();
  }

  private verifyMig33Login(username: string, password: string): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false;
      let sentLogin = false;
      const ws = createRelaySocket('');

      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        try {
          if (ws.readyState === SOCKET_OPEN) {
            ws.close(1000, ok ? 'auth_ok' : 'auth_fail');
          } else {
            ws.terminate?.();
          }
        } catch {
          // ignore
        }
        resolve(ok);
      };

      const timer = window.setTimeout(() => finish(false), 12000);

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
          ws.send(JSON.stringify({ type: 'developer.login', username, password }));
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

      ws.on('error', () => finish(false));
      ws.on('close', () => finish(false));
    });
  }

  public verifyToken(token: string | null | undefined): { user: AllowedAuthUser; expiresAt: number; deviceId?: string } | null {
    if (!token) return null;
    const s = this.sessions.get(token);
    if (!s) return null;
    if (s.expiresAt <= Date.now()) {
      this.sessions.delete(token);
      this.saveSessions();
      return null;
    }
    return s;
  }

  public async getStatusAsync(token: string | null, deviceIdQuery?: string | null): Promise<AuthStatusResponse> {
    let session = this.verifyToken(token);
    const cloud = await fetchGlobalLockConfig(true);
    const effectiveUsers = cloud.initialized ? cloud.allowedUsers : [...this.allowedUsers];
    if (cloud.initialized) {
      this.allowedUsers = [...cloud.allowedUsers];
      this.saveAllowlist();
    }

    const identity = getClientDeviceIdentity();
    const checkDevId =
      typeof deviceIdQuery === 'string' && DEVICE_ID_PATTERN.test(deviceIdQuery.trim().toLowerCase())
        ? deviceIdQuery.trim().toLowerCase()
        : session?.deviceId || identity.deviceId;

    let devStatus: DeviceLockStatus | 'unregistered' = 'unregistered';
    let devBoundUsername = '';
    if (checkDevId && DEVICE_ID_PATTERN.test(checkDevId)) {
      if (cloud.initialized) {
        const cloudDev = await fetchCloudLockDevice(checkDevId);
        if (cloudDev) {
          devStatus = cloudDev.status;
          devBoundUsername = cloudDev.boundUsername;
        }
      } else {
        const localDev = this.devices.get(checkDevId);
        if (localDev) {
          devStatus = localDev.status;
          devBoundUsername = localDev.boundUsername;
        }
      }
    }

    let lockReason: string | null = null;
    if (session && token) {
      if (cloud.initialized) {
        const lockCheck = await verifyPreLoginLocks(session.user, {
          ...identity,
          deviceId: checkDevId,
        });
        if (!lockCheck.allowed) {
          lockReason = lockCheck.reason || LOGIN_REJECT_MESSAGE;
          this.sessions.delete(token);
          this.saveSessions();
          session = null;
        }
      } else if (session.user !== OWNER_AUTH_USER) {
        if (!this.allowedUsers.includes(session.user) || this.blockedUsers.has(session.user)) {
          lockReason = `Username "${session.user}" dikunci atau tidak diizinkan oleh owner (gan).`;
          this.sessions.delete(token);
          this.saveSessions();
          session = null;
        } else if (this.deviceLockEnabled && !this.bypassDeviceUsers.has(session.user)) {
          const checkDev = checkDevId ? this.devices.get(checkDevId) : undefined;
          if (!checkDev || checkDev.status !== 'approved') {
            lockReason =
              checkDev?.status === 'blocked'
                ? `Perangkat "${checkDevId}" diblokir oleh owner (gan).`
                : `Perangkat "${checkDevId}" masih menunggu persetujuan owner (gan).`;
            this.sessions.delete(token);
            this.saveSessions();
            session = null;
          } else if (checkDev.boundUsername && checkDev.boundUsername !== session.user) {
            lockReason = `Perangkat "${checkDevId}" dikunci khusus untuk username "${checkDev.boundUsername}".`;
            this.sessions.delete(token);
            this.saveSessions();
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
      allowedUsers: effectiveUsers,
      deviceLockEnabled: cloud.initialized ? cloud.deviceLockEnabled : this.deviceLockEnabled,
      cloudLockInitialized: cloud.initialized,
      deviceStatus: devStatus,
      deviceBoundUsername: devBoundUsername,
      lockReason,
    };
  }

  public getStatus(token: string | null): AuthStatusResponse {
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
    deviceInput?: Partial<ClientDeviceIdentity>
  ) {
    if (Date.now() < this.blockedUntil) {
      throw new Error(LOGIN_REJECT_MESSAGE);
    }
    if (typeof usernameRaw !== 'string' || typeof passwordRaw !== 'string') {
      this.fails += 1;
      throw new Error(LOGIN_REJECT_MESSAGE);
    }
    const username = usernameRaw.trim().toLowerCase();
    const fallbackIdentity = getClientDeviceIdentity();
    const identity: ClientDeviceIdentity = {
      deviceId:
        typeof deviceInput?.deviceId === 'string' && deviceInput.deviceId.trim()
          ? deviceInput.deviceId.trim().toLowerCase()
          : fallbackIdentity.deviceId,
      label:
        typeof deviceInput?.label === 'string' && deviceInput.label.trim()
          ? deviceInput.label.trim().slice(0, 120)
          : fallbackIdentity.label,
      platform:
        deviceInput?.platform === 'android-apk' || deviceInput?.platform === 'web'
          ? deviceInput.platform
          : fallbackIdentity.platform,
    };

    const preCheck = await verifyPreLoginLocks(username, identity);
    if (!preCheck.allowed) {
      throw new Error(preCheck.reason || LOGIN_REJECT_MESSAGE);
    }

    const isOwnerLogin = username === OWNER_AUTH_USER;
    if (!preCheck.cloudInitialized) {
      if (
        (!isOwnerLogin && (!this.allowedUsers.includes(username) || this.blockedUsers.has(username))) ||
        passwordRaw.length === 0
      ) {
        this.fails += 1;
        if (this.fails >= 5) this.blockedUntil = Date.now() + 60_000;
        throw new Error(
          !isOwnerLogin && passwordRaw.length > 0
            ? `Username "${username}" dikunci atau tidak diizinkan oleh owner (gan).`
            : LOGIN_REJECT_MESSAGE
        );
      }

      if (!isOwnerLogin && this.deviceLockEnabled && !this.bypassDeviceUsers.has(username)) {
        if (!DEVICE_ID_PATTERN.test(identity.deviceId)) {
          this.fails += 1;
          throw new Error('ID Perangkat tidak valid atau tidak terbaca.');
        }
        const existingDev = this.devices.get(identity.deviceId);
        if (existingDev) {
          if (existingDev.status === 'blocked') {
            this.fails += 1;
            throw new Error(`Perangkat "${identity.deviceId}" diblokir oleh owner (gan).`);
          }
          if (existingDev.status === 'pending') {
            throw new Error(`Perangkat "${identity.deviceId}" masih menunggu persetujuan owner (gan).`);
          }
          if (existingDev.boundUsername && existingDev.boundUsername !== username) {
            this.fails += 1;
            throw new Error(
              `Perangkat "${identity.deviceId}" dikunci khusus untuk username "${existingDev.boundUsername}".`
            );
          }
        }
      }
    } else if (passwordRaw.length === 0) {
      this.fails += 1;
      if (this.fails >= 5) this.blockedUntil = Date.now() + 60_000;
      throw new Error(LOGIN_REJECT_MESSAGE);
    }

    const ok = await this.verifyMig33Login(username, passwordRaw);
    if (!ok) {
      this.fails += 1;
      if (this.fails >= 5) this.blockedUntil = Date.now() + 60_000;
      throw new Error(LOGIN_REJECT_MESSAGE);
    }

    const postCheck = await enforcePostLoginDeviceLock(username, identity);
    if (!postCheck.allowed) {
      throw new Error(postCheck.reason || LOGIN_REJECT_MESSAGE);
    }

    if (!preCheck.cloudInitialized && DEVICE_ID_PATTERN.test(identity.deviceId)) {
      if (isOwnerLogin) {
        const existingOwnerDev = this.devices.get(identity.deviceId);
        if (!existingOwnerDev || existingOwnerDev.status !== 'approved') {
          this.devices.set(identity.deviceId, {
            deviceId: identity.deviceId,
            label: identity.label,
            platform: identity.platform,
            requestedUsername: OWNER_AUTH_USER,
            boundUsername: existingOwnerDev?.boundUsername || OWNER_AUTH_USER,
            status: 'approved',
            updatedAtMs: Date.now(),
          });
          this.saveDevices();
        }
      } else if (this.deviceLockEnabled && !this.bypassDeviceUsers.has(username)) {
        let devDoc = this.devices.get(identity.deviceId);
        if (!devDoc) {
          devDoc = {
            deviceId: identity.deviceId,
            label: identity.label,
            platform: identity.platform,
            requestedUsername: username,
            boundUsername: '',
            status: 'pending',
            updatedAtMs: Date.now(),
          };
          this.devices.set(identity.deviceId, devDoc);
          this.saveDevices();
          throw new Error(
            `Perangkat baru menunggu persetujuan owner (gan). Minta gan menyetujui ID ini di menu LOCK: ${identity.deviceId}`
          );
        }
        if (devDoc.status !== 'approved') {
          throw new Error(
            devDoc.status === 'blocked'
              ? `Perangkat "${identity.deviceId}" telah diblokir oleh owner (gan).`
              : `Perangkat "${identity.deviceId}" masih menunggu persetujuan owner (gan).`
          );
        }
        if (devDoc.boundUsername && devDoc.boundUsername !== username) {
          throw new Error(
            `Perangkat "${identity.deviceId}" dikunci khusus untuk username "${devDoc.boundUsername}".`
          );
        }
      }
    }

    this.fails = 0;
    this.blockedUntil = 0;
    const token = randomToken();
    this.sessions.set(token, {
      user: username,
      expiresAt: Date.now() + AUTH_SESSION_TTL_MS,
      ...(DEVICE_ID_PATTERN.test(identity.deviceId) ? { deviceId: identity.deviceId } : {}),
    });
    this.saveSessions();
    return { ok: true, token, user: username, isOwner: isOwnerLogin };
  }

  public logout(token: string | null): void {
    if (token) {
      this.sessions.delete(token);
      this.saveSessions();
    }
  }

  public getDeviceLockEnabled(): boolean {
    return this.deviceLockEnabled;
  }

  public setDeviceLockEnabled(enabled: boolean): boolean {
    this.deviceLockEnabled = enabled;
    this.saveAllowlist();
    return this.deviceLockEnabled;
  }

  public listManagedUsers(): ManagedUserAccessRow[] {
    const now = Date.now();
    return this.allowedUsers.map((username) => {
      let activeSessions = 0;
      for (const s of this.sessions.values()) {
        if (s.user === username && s.expiresAt > now) activeSessions += 1;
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
    if (typeof usernameRaw !== 'string') throw new Error('Username tidak valid.');
    const uname = usernameRaw.trim().toLowerCase();
    if (!USERNAME_PATTERN.test(uname)) {
      throw new Error('Username harus 2-32 karakter (huruf kecil, angka, titik, _ atau -).');
    }
    if (this.allowedUsers.includes(uname)) {
      throw new Error('Username sudah terdaftar di daftar lock.');
    }
    this.allowedUsers = [...this.allowedUsers, uname];
    this.blockedUsers.delete(uname);
    this.saveAllowlist();
    return this.listManagedUsers();
  }

  public removeManagedUser(usernameRaw: unknown): ManagedUserAccessRow[] {
    if (typeof usernameRaw !== 'string') throw new Error('Username tidak valid.');
    const uname = usernameRaw.trim().toLowerCase();
    if (uname === OWNER_AUTH_USER) throw new Error('Akun owner (gan) tidak dapat dihapus.');
    if (!this.allowedUsers.includes(uname)) throw new Error('Username tidak ditemukan di daftar lock.');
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
    if (typeof params.username !== 'string') throw new Error('Username tidak valid.');
    const uname = params.username.trim().toLowerCase();
    if (!this.allowedUsers.includes(uname)) throw new Error('Username tidak termasuk daftar yang diizinkan.');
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

let singletonAuth: LocalAuthManager | null = null;
let singletonEngine: MigBotEngine | null = null;
let activeLocalSessionUser: AllowedAuthUser | null = null;
const localJournalUpdateListeners = new Set<() => void>();

function notifyLocalJournalUpdated(): void {
  for (const listener of localJournalUpdateListeners) {
    try {
      listener();
    } catch {
      // ignore
    }
  }
}

export function subscribeLocalJournalUpdates(listener: () => void): () => void {
  localJournalUpdateListeners.add(listener);
  return () => {
    localJournalUpdateListeners.delete(listener);
  };
}

function loadLocalJournalEntries(): TeamJournalEntry[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(TEAM_JOURNAL_STORAGE_KEY);
    if (!raw) return [];
    return sanitizeTeamJournalEntries(JSON.parse(raw) as unknown);
  } catch {
    return [];
  }
}

function saveLocalJournalEntries(entries: TeamJournalEntry[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(TEAM_JOURNAL_STORAGE_KEY, JSON.stringify(entries));
  } catch {
    // ignore storage quota errors
  }
}

function loadLocalJournalVisibility(): Record<string, JournalVisibility> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(JOURNAL_VISIBILITY_STORAGE_KEY);
    if (!raw) return {};
    return sanitizeJournalVisibilityMap(JSON.parse(raw) as unknown);
  } catch {
    return {};
  }
}

function saveLocalJournalVisibility(map: Record<string, JournalVisibility>): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(JOURNAL_VISIBILITY_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage quota errors
  }
}

function upsertLocalJournalFromReport(username: string, report: DuelAnalysisReport): void {
  const cleanUser = username.trim().toLowerCase() || 'unknown';
  const entries = loadLocalJournalEntries();
  const targetId = `${cleanUser}:${report.sessionId}`;
  const idx = entries.findIndex((e) => e.id === targetId);
  const prev = idx >= 0 ? entries[idx] : undefined;
  const next = buildTeamJournalEntryFromReport(cleanUser, report, prev);
  if (idx >= 0) {
    entries[idx] = next;
  } else {
    entries.unshift(next);
  }
  entries.sort((a, b) => (b.endedAtMs || b.recordedAtMs) - (a.endedAtMs || a.recordedAtMs));
  if (entries.length > MAX_TEAM_JOURNAL_ENTRIES) {
    entries.length = MAX_TEAM_JOURNAL_ENTRIES;
  }
  saveLocalJournalEntries(entries);
  notifyLocalJournalUpdated();
}

function getLocalAuth(): LocalAuthManager {
  if (!singletonAuth) singletonAuth = new LocalAuthManager();
  return singletonAuth;
}

export function getLocalEngine(): MigBotEngine {
  if (!singletonEngine) {
    singletonEngine = new MigBotEngine(createRelaySocket);
    singletonEngine.subscribeDuelFinalized((report) => {
      if (activeLocalSessionUser) {
        upsertLocalJournalFromReport(activeLocalSessionUser, report);
      }
    });
  }
  return singletonEngine;
}

export function subscribeLocalEngine(listener: (snapshot: EngineSnapshot) => void): () => void {
  const engine = getLocalEngine();
  const unsub = engine.subscribeSnapshot(listener);
  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    const onResume = () => {
      if (document.visibilityState === 'visible') {
        engine.onHostVisibilityResume();
      }
    };
    document.addEventListener('visibilitychange', onResume);
    window.addEventListener('pageshow', onResume);
    return () => {
      document.removeEventListener('visibilitychange', onResume);
      window.removeEventListener('pageshow', onResume);
      unsub();
    };
  }
  return unsub;
}

export async function localApiRequest<T = unknown>(
  url: string,
  method: 'GET' | 'POST' | 'DELETE',
  body: unknown,
  authToken: string | null,
  onUnauthorized?: () => void
): Promise<T> {
  const auth = getLocalAuth();
  const engine = getLocalEngine();
  const rec = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;

  const parsedUrl = new URL(url, 'http://localhost');
  const pathname = parsedUrl.pathname;

  if (pathname === '/api/health' && method === 'GET') {
    return { ok: true, mode: 'apk-localhost' } as T;
  }
  if (pathname === '/api/auth/status' && method === 'GET') {
    const status = await auth.getStatusAsync(authToken, parsedUrl.searchParams.get('deviceId'));
    if (status.authenticated && status.user) {
      activeLocalSessionUser = status.user;
    }
    return status as T;
  }
  if (pathname === '/api/auth/login' && method === 'POST') {
    const res = await auth.login(rec.username, rec.password, {
      deviceId: typeof rec.deviceId === 'string' ? rec.deviceId : undefined,
      label: typeof rec.deviceLabel === 'string' ? rec.deviceLabel : undefined,
      platform:
        rec.platform === 'android-apk' || rec.platform === 'web' ? rec.platform : undefined,
    });
    activeLocalSessionUser = res.user;
    return res as T;
  }
  if (pathname === '/api/auth/logout' && method === 'POST') {
    engine.disconnectAll();
    engine.logoutBank();
    activeLocalSessionUser = null;
    auth.logout(authToken);
    return { ok: true } as T;
  }

  const session = auth.verifyToken(authToken);
  if (!session) {
    onUnauthorized?.();
    throw new Error(LOGIN_REJECT_MESSAGE);
  }
  activeLocalSessionUser = session.user;

  const enrichLocalUsers = (rows: ManagedUserAccessRow[]): ManagedUserAccessRow[] => {
    const summary = engine.getSquadSocketSummary();
    return rows.map((row) =>
      row.username === session.user
        ? {
            ...row,
            loggedInSquadCount: summary.readyCount,
            connectingSquadCount: summary.connectingCount,
            totalSquadBots: summary.totalBots,
            squadUsernames: summary.readyUsernames,
            bankBotActive: summary.bankBotActive,
            bankUsername: summary.bankUsername,
          }
        : {
            ...row,
            loggedInSquadCount: 0,
            connectingSquadCount: 0,
            totalSquadBots: 0,
            squadUsernames: [],
            bankBotActive: false,
            bankUsername: null,
          }
    );
  };

  if (pathname === '/api/auth/users' && method === 'GET') {
    if (session.user !== OWNER_AUTH_USER) {
      throw new Error('Hanya owner (gan) yang dapat mengakses menu ini.');
    }
    return {
      ok: true,
      users: enrichLocalUsers(auth.listManagedUsers()),
      devices: auth.listManagedDevices(),
      deviceLockEnabled: auth.getDeviceLockEnabled(),
    } as T;
  }
  if (pathname === '/api/auth/lock-settings' && method === 'POST') {
    if (session.user !== OWNER_AUTH_USER) {
      throw new Error('Hanya owner (gan) yang dapat mengubah pengaturan lock.');
    }
    const enabled = rec.deviceLockEnabled !== false;
    return { ok: true, deviceLockEnabled: auth.setDeviceLockEnabled(enabled) } as T;
  }
  if (pathname === '/api/auth/devices/approve' && method === 'POST') {
    if (session.user !== OWNER_AUTH_USER) {
      throw new Error('Hanya owner (gan) yang dapat menyetujui perangkat.');
    }
    const devices = auth.approveOrAddDevice({
      deviceId: rec.deviceId,
      label: rec.label,
      platform: rec.platform,
      boundUsername: rec.boundUsername,
    });
    return { ok: true, devices } as T;
  }
  if (pathname === '/api/auth/devices/status' && method === 'POST') {
    if (session.user !== OWNER_AUTH_USER) {
      throw new Error('Hanya owner (gan) yang dapat mengubah status perangkat.');
    }
    const devices = auth.updateDeviceStatus({
      deviceId: rec.deviceId,
      status: rec.status,
      boundUsername: rec.boundUsername,
    });
    return { ok: true, devices } as T;
  }
  if (pathname === '/api/auth/devices/delete' && method === 'POST') {
    if (session.user !== OWNER_AUTH_USER) {
      throw new Error('Hanya owner (gan) yang dapat menghapus perangkat.');
    }
    const devices = auth.deleteDevice(rec.deviceId);
    return { ok: true, devices } as T;
  }
  if (pathname === '/api/auth/users/add' && method === 'POST') {
    if (session.user !== OWNER_AUTH_USER) {
      throw new Error('Hanya admin/owner (gan) yang dapat menambahkan username.');
    }
    const users = enrichLocalUsers(auth.addManagedUser(rec.username));
    return { ok: true, users, allowedUsers: users.map((u) => u.username) } as T;
  }
  if (pathname === '/api/auth/users/remove' && method === 'POST') {
    if (session.user !== OWNER_AUTH_USER) {
      throw new Error('Hanya admin/owner (gan) yang dapat menghapus username.');
    }
    const users = enrichLocalUsers(auth.removeManagedUser(rec.username));
    return {
      ok: true,
      users,
      devices: auth.listManagedDevices(),
      allowedUsers: users.map((u) => u.username),
    } as T;
  }
  if (pathname === '/api/auth/users/update' && method === 'POST') {
    if (session.user !== OWNER_AUTH_USER) {
      throw new Error('Hanya owner (gan) yang dapat mengubah akses.');
    }
    const users = enrichLocalUsers(
      auth.updateManagedUser({
        username: rec.username,
        enabled: rec.enabled,
        bypassDeviceLock: rec.bypassDeviceLock,
      })
    );
    return { ok: true, users } as T;
  }
  if (pathname === '/api/auth/users/sync' && method === 'POST') {
    if (session.user !== OWNER_AUTH_USER) {
      throw new Error('Hanya owner (gan) yang dapat menyinkronkan akses.');
    }
    const users = enrichLocalUsers(auth.syncManagedUsers(rec.users));
    return { ok: true, users, allowedUsers: users.map((u) => u.username) } as T;
  }
  if (pathname === '/api/auth/users/clear-squad' && method === 'POST') {
    if (session.user !== OWNER_AUTH_USER) {
      throw new Error('Hanya owner (gan) yang dapat melakukan clear squad.');
    }
    if (typeof rec.username !== 'string') {
      throw new Error('Username target tidak valid.');
    }
    const uname = rec.username.trim().toLowerCase();
    if (!USERNAME_PATTERN.test(uname)) {
      throw new Error('Format username tidak valid.');
    }
    let clearedBots = 0;
    let clearedEngines = 0;
    if (uname === session.user) {
      clearedBots = engine.clearSquadWebSockets(
        `WebSocket squad & bank @${uname} di-logout oleh admin (${OWNER_AUTH_USER}).`
      );
      if (clearedBots > 0) clearedEngines = 1;
    }
    const users = enrichLocalUsers(auth.listManagedUsers());
    return { ok: true, username: uname, clearedBots, clearedEngines, users } as T;
  }

  if (pathname === '/api/state' && method === 'GET') {
    return engine.getSnapshot() as T;
  }
  if (pathname === '/api/troops/login-all' && method === 'POST') {
    const slots = rec.slots as Array<{ slotIndex: number; username: string; password: string }>;
    if (!Array.isArray(slots)) throw new Error('Data slot troop tidak valid.');
    const bots = engine.syncTroopSlotsAndLogin(slots, rec.connectNow !== false);
    return { ok: true, count: bots.length, bots, snapshot: engine.getSnapshot() } as T;
  }
  if (pathname === '/api/bots' && method === 'POST') {
    const bot = engine.addBot(
      String(rec.username ?? ''),
      String(rec.password ?? ''),
      rec.connectNow !== false,
      typeof rec.slotIndex === 'number' ? rec.slotIndex : null
    );
    return { ok: true, bot, snapshot: engine.getSnapshot() } as T;
  }
  if (pathname === '/api/bots/connect-all' && method === 'POST') {
    engine.connectAll();
    return { ok: true, snapshot: engine.getSnapshot() } as T;
  }
  if (pathname === '/api/bots/disconnect-all' && method === 'POST') {
    engine.disconnectAll();
    return { ok: true, snapshot: engine.getSnapshot() } as T;
  }
  if (pathname === '/api/bots/ping' && method === 'POST') {
    if (typeof rec.botId === 'string' && rec.botId) {
      engine.pingBot(rec.botId);
      return { ok: true, count: 1 } as T;
    }
    const count = engine.pingAll();
    return { ok: true, count } as T;
  }
  const botConnectMatch = /^\/api\/bots\/([^/]+)\/connect$/.exec(pathname);
  if (botConnectMatch && method === 'POST') {
    engine.connectBot(decodeURIComponent(botConnectMatch[1]));
    return { ok: true, snapshot: engine.getSnapshot() } as T;
  }
  const botDisconnectMatch = /^\/api\/bots\/([^/]+)\/disconnect$/.exec(pathname);
  if (botDisconnectMatch && method === 'POST') {
    engine.disconnectBot(decodeURIComponent(botDisconnectMatch[1]));
    return { ok: true, snapshot: engine.getSnapshot() } as T;
  }
  const botDeleteMatch = /^\/api\/bots\/([^/]+)$/.exec(pathname);
  if (botDeleteMatch && method === 'DELETE') {
    engine.removeBot(decodeURIComponent(botDeleteMatch[1]));
    return { ok: true, snapshot: engine.getSnapshot() } as T;
  }

  if (pathname === '/api/bank/login' && method === 'POST') {
    const bank = engine.loginBank(String(rec.username ?? ''), String(rec.password ?? ''));
    return { ok: true, bank, snapshot: engine.getSnapshot() } as T;
  }
  if (pathname === '/api/bank/logout' && method === 'POST') {
    engine.logoutBank();
    return { ok: true, snapshot: engine.getSnapshot() } as T;
  }

  if (pathname === '/api/rooms/join' && method === 'POST') {
    const room = String(rec.room ?? '');
    if (typeof rec.botId === 'string' && rec.botId) {
      if (!room) throw new Error('Nama room wajib diisi.');
      engine.joinRoom(rec.botId, room);
      return { ok: true, dispatched: 1, snapshot: engine.getSnapshot() } as T;
    }
    const dispatched = engine.joinRoomAll(room);
    return { ok: true, dispatched, snapshot: engine.getSnapshot() } as T;
  }
  if (pathname === '/api/rooms/leave' && method === 'POST') {
    const room = String(rec.room ?? '');
    if (typeof rec.botId === 'string' && rec.botId) {
      if (!room) throw new Error('Nama room wajib diisi.');
      engine.leaveRoom(rec.botId, room);
      return { ok: true, dispatched: 1, snapshot: engine.getSnapshot() } as T;
    }
    const dispatched = engine.leaveRoomAll(room);
    return { ok: true, dispatched, snapshot: engine.getSnapshot() } as T;
  }
  if (pathname === '/api/rooms/participants' && method === 'POST') {
    const room = String(rec.room ?? '');
    engine.fetchParticipants(
      room,
      typeof rec.botId === 'string' ? rec.botId : undefined,
      rec.autoDetectTargets === true
    );
    return { ok: true, snapshot: engine.getSnapshot() } as T;
  }
  if (pathname === '/api/rooms/message' && method === 'POST') {
    if (typeof rec.botId !== 'string' || !rec.botId) throw new Error('Pilih bot pengirim.');
    engine.sendRoomMessage(rec.botId, String(rec.room ?? ''), String(rec.message ?? ''));
    return { ok: true } as T;
  }

  if (pathname === '/api/duel/kick-all' && method === 'POST') {
    const result = await engine.startKickAll(rec as Partial<DuelKickSettings>);
    return { ok: true, ...result, snapshot: engine.getSnapshot() } as T;
  }
  if (pathname === '/api/duel/stop' && method === 'POST') {
    engine.stopKickAll();
    return { ok: true, snapshot: engine.getSnapshot() } as T;
  }
  if (pathname === '/api/duel/config' && method === 'POST') {
    const updated = engine.updateDuelConfig(rec as Partial<DuelKickSettings>);
    return { ok: true, duelConfig: updated, snapshot: engine.getSnapshot() } as T;
  }
  if (pathname === '/api/duel/countdown/reset' && method === 'POST') {
    engine.resetKickCountdown();
    return { ok: true, snapshot: engine.getSnapshot() } as T;
  }
  if (pathname === '/api/duel/countdown/trigger' && method === 'POST') {
    const triggered = engine.checkAndTriggerCountdownKick(
      typeof rec.timerKickAllMs === 'number' ? rec.timerKickAllMs : undefined
    );
    return { ok: true, triggered } as T;
  }
  if (pathname === '/api/duel/targets/unkick' && method === 'POST') {
    if (typeof rec.username === 'string' && rec.username) {
      engine.unmarkTargetKicked(rec.username);
    }
    return { ok: true, snapshot: engine.getSnapshot() } as T;
  }
  if (pathname === '/api/duel/suicide/reset' && method === 'POST') {
    const suicideState = engine.resetSuicideTracker();
    return { ok: true, suicideState, snapshot: engine.getSnapshot() } as T;
  }
  if (pathname === '/api/duel/suicide/trigger' && method === 'POST') {
    const parsedSlot: 1 | 2 = rec.slot === 2 ? 2 : 1;
    const uname = typeof rec.username === 'string' ? rec.username : undefined;
    const result = engine.triggerManualSelfKickSlot(parsedSlot, uname);
    return { ok: true, ...result, snapshot: engine.getSnapshot() } as T;
  }

  if (pathname === '/api/wallet/balance' && method === 'POST') {
    if (typeof rec.botId === 'string' && rec.botId) {
      engine.fetchWalletBalance(rec.botId);
    } else {
      engine.fetchAllBalances();
    }
    return { ok: true } as T;
  }
  if (pathname === '/api/wallet/transfer' && method === 'POST') {
    if (typeof rec.botId !== 'string' || !rec.botId) throw new Error('Pilih akun pengirim.');
    const usedKey = engine.transferWallet({
      botId: rec.botId,
      toUsername: String(rec.toUsername ?? ''),
      amountMilliCr: Number(rec.amountMilliCr),
      pin: String(rec.pin ?? ''),
      idempotencyKey: typeof rec.idempotencyKey === 'string' ? rec.idempotencyKey : undefined,
    });
    return { ok: true, idempotencyKey: usedKey } as T;
  }

  if (pathname === '/api/flat/run' && method === 'POST') {
    await engine.runFlatTopup({ pin: String(rec.pin ?? ''), targetCr: Number(rec.targetCr) });
    return { ok: true } as T;
  }
  if (pathname === '/api/flat/even-out' && method === 'POST') {
    await engine.runEvenOutBalance({ pinTroop: String(rec.pinTroop ?? '') });
    return { ok: true } as T;
  }

  if (pathname === '/api/raw' && method === 'POST') {
    if (typeof rec.botId !== 'string' || !rec.botId) throw new Error('Pilih bot terlebih dahulu.');
    if (!rec.payload || typeof rec.payload !== 'object') throw new Error('Payload JSON tidak valid.');
    engine.sendRawFrame(rec.botId, rec.payload as Record<string, unknown>);
    return { ok: true } as T;
  }
  if (pathname === '/api/logs/clear' && method === 'POST') {
    engine.clearLogs();
    return { ok: true } as T;
  }
  if (pathname === '/api/stats/reset' && method === 'POST') {
    engine.resetStats();
    return { ok: true } as T;
  }

  if (pathname === '/api/journal' && method === 'GET') {
    const knownUsers = auth.listManagedUsers().map((u) => u.username);
    return computeScopedTeamJournalResponse(
      loadLocalJournalEntries(),
      knownUsers,
      session.user,
      OWNER_AUTH_USER,
      loadLocalJournalVisibility()
    ) as T;
  }
  if (pathname === '/api/journal/visibility' && method === 'POST') {
    const vis = rec.visibility;
    if (vis !== 'public' && vis !== 'private') {
      throw new Error('Status visibilitas jurnal harus public atau private.');
    }
    const visMap = loadLocalJournalVisibility();
    visMap[session.user] = vis;
    saveLocalJournalVisibility(visMap);
    notifyLocalJournalUpdated();
    return { ok: true, visibility: vis } as T;
  }
  if (pathname === '/api/journal/note' && method === 'POST') {
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    const note = typeof rec.note === 'string' ? rec.note.trim().slice(0, 240) : '';
    if (!id) throw new Error('ID pertandingan tidak valid.');
    const entries = loadLocalJournalEntries();
    const idx = entries.findIndex((e) => e.id === id);
    if (idx < 0) throw new Error('Catatan pertandingan tidak ditemukan.');
    const visMap = loadLocalJournalVisibility();
    const targetOwner = entries[idx].username;
    const isTargetPrivate =
      resolveUserJournalVisibility(targetOwner, visMap, OWNER_AUTH_USER) === 'private';
    if (targetOwner !== session.user && (session.user !== OWNER_AUTH_USER || isTargetPrivate)) {
      throw new Error('Anda hanya dapat mengubah catatan pertandingan milik Anda sendiri.');
    }
    const updated: TeamJournalEntry = {
      ...entries[idx],
      note: note || undefined,
      updatedAtMs: Date.now(),
    };
    entries[idx] = updated;
    saveLocalJournalEntries(entries);
    notifyLocalJournalUpdated();
    return { ok: true, entry: updated } as T;
  }
  const journalDeleteMatch = /^\/api\/journal\/([^/]+)$/.exec(pathname);
  if (journalDeleteMatch && method === 'DELETE') {
    const id = decodeURIComponent(journalDeleteMatch[1] || '').trim();
    const entries = loadLocalJournalEntries();
    const idx = entries.findIndex((e) => e.id === id);
    if (idx < 0) throw new Error('Riwayat pertandingan tidak ditemukan.');
    const visMap = loadLocalJournalVisibility();
    const targetOwner = entries[idx].username;
    const isTargetPrivate =
      resolveUserJournalVisibility(targetOwner, visMap, OWNER_AUTH_USER) === 'private';
    if (targetOwner !== session.user && (session.user !== OWNER_AUTH_USER || isTargetPrivate)) {
      throw new Error('Hanya owner (gan) atau pemilik data yang dapat menghapus riwayat ini.');
    }
    entries.splice(idx, 1);
    saveLocalJournalEntries(entries);
    notifyLocalJournalUpdated();
    return { ok: true } as T;
  }
  if (pathname === '/api/journal/clear' && method === 'POST') {
    const targetUser =
      typeof rec.username === 'string' ? rec.username.trim().toLowerCase() : '';
    const entries = loadLocalJournalEntries();
    const visMap = loadLocalJournalVisibility();
    if (session.user !== OWNER_AUTH_USER) {
      if (targetUser && targetUser !== session.user) {
        throw new Error('Anda hanya dapat menghapus riwayat pertandingan milik Anda sendiri.');
      }
      const next = entries.filter((e) => e.username !== session.user);
      const removed = entries.length - next.length;
      if (removed > 0) {
        saveLocalJournalEntries(next);
        notifyLocalJournalUpdated();
      }
      return { ok: true, removed } as T;
    }
    if (
      targetUser &&
      targetUser !== session.user &&
      resolveUserJournalVisibility(targetUser, visMap, OWNER_AUTH_USER) === 'private'
    ) {
      throw new Error('Journal user ini bersifat privat.');
    }
    const next = targetUser
      ? entries.filter((e) => e.username !== targetUser)
      : entries.filter(
          (e) =>
            e.username !== session.user &&
            resolveUserJournalVisibility(e.username, visMap, OWNER_AUTH_USER) === 'private'
        );
    const removed = entries.length - next.length;
    if (removed > 0) {
      saveLocalJournalEntries(next);
      notifyLocalJournalUpdated();
    }
    return { ok: true, removed } as T;
  }

  throw new Error(`Endpoint lokal tidak dikenal: ${url}`);
}
