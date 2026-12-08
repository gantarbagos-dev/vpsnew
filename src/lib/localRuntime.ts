import {
  MigBotEngine,
  SOCKET_OPEN,
  type EngineSocket,
} from '../engine/migBotEngine';
import type {
  AllowedAuthUser,
  AuthStatusResponse,
  DuelKickSettings,
  EngineSnapshot,
  ManagedUserAccessRow,
} from '../types';
import {
  enforcePostLoginDeviceLock,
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
const LOGIN_REJECT_MESSAGE = 'Akses login ditolak, silahkan hubungi gantar';
const ALLOWLIST_STORAGE_KEY = 'migsock_local_allowlist_v1';
const SESSIONS_STORAGE_KEY = 'migsock_local_sessions_v1';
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
}

class LocalAuthManager {
  private allowedUsers: string[] = [...DEFAULT_ALLOWED_AUTH_USERS];
  private blockedUsers = new Set<string>();
  private sessions = new Map<string, { user: AllowedAuthUser; expiresAt: number }>();
  private fails = 0;
  private blockedUntil = 0;

  constructor() {
    this.loadAllowlist();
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
          const entry = item as { token: string; user: string; expiresAt: number };
          const normUser = entry.user.trim().toLowerCase();
          if (entry.token.length >= 16 && USERNAME_PATTERN.test(normUser) && entry.expiresAt > now) {
            this.sessions.set(entry.token, { user: normUser, expiresAt: entry.expiresAt });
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
      const rows: Array<{ token: string; user: AllowedAuthUser; expiresAt: number }> = [];
      for (const [token, s] of this.sessions.entries()) {
        if (s.expiresAt > now) {
          rows.push({ token, user: s.user, expiresAt: s.expiresAt });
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
    } catch {
      this.allowedUsers = [...DEFAULT_ALLOWED_AUTH_USERS];
      this.blockedUsers.clear();
    }
  }

  private saveAllowlist(): void {
    try {
      const payload: PersistedAllowlistStore = {
        users: [...this.allowedUsers],
        blocked: Array.from(this.blockedUsers),
      };
      window.localStorage.setItem(ALLOWLIST_STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // ignore storage errors
    }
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

  public verifyToken(token: string | null | undefined): { user: AllowedAuthUser; expiresAt: number } | null {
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

  public async getStatusAsync(token: string | null): Promise<AuthStatusResponse> {
    let session = this.verifyToken(token);
    const cloud = await fetchGlobalLockConfig(true);
    const effectiveUsers = cloud.initialized ? cloud.allowedUsers : [...this.allowedUsers];
    if (cloud.initialized) {
      this.allowedUsers = [...cloud.allowedUsers];
      this.saveAllowlist();
    }

    let lockReason: string | null = null;
    if (session && token) {
      if (cloud.initialized) {
        const identity = getClientDeviceIdentity();
        const lockCheck = await verifyPreLoginLocks(session.user, identity);
        if (!lockCheck.allowed) {
          lockReason = lockCheck.reason || LOGIN_REJECT_MESSAGE;
          this.sessions.delete(token);
          this.saveSessions();
          session = null;
        }
      } else if (
        session.user !== OWNER_AUTH_USER &&
        (!this.allowedUsers.includes(session.user) || this.blockedUsers.has(session.user))
      ) {
        lockReason = `Username "${session.user}" dikunci atau tidak diizinkan oleh owner (gan).`;
        this.sessions.delete(token);
        this.saveSessions();
        session = null;
      }

      if (session) {
        session.expiresAt = Date.now() + AUTH_SESSION_TTL_MS;
        this.saveSessions();
      }
    }

    return {
      ok: true,
      authenticated: Boolean(session),
      user: session ? session.user : null,
      isOwner: session?.user === OWNER_AUTH_USER,
      allowedUsers: effectiveUsers,
      deviceLockEnabled: cloud.deviceLockEnabled,
      cloudLockInitialized: cloud.initialized,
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

    if (!preCheck.cloudInitialized) {
      if (
        !this.allowedUsers.includes(username) ||
        this.blockedUsers.has(username) ||
        passwordRaw.length === 0
      ) {
        this.fails += 1;
        if (this.fails >= 5) this.blockedUntil = Date.now() + 60_000;
        throw new Error(LOGIN_REJECT_MESSAGE);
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

    this.fails = 0;
    this.blockedUntil = 0;
    const token = randomToken();
    this.sessions.set(token, {
      user: username,
      expiresAt: Date.now() + AUTH_SESSION_TTL_MS,
    });
    this.saveSessions();
    return { ok: true, token, user: username, isOwner: username === OWNER_AUTH_USER };
  }

  public logout(token: string | null): void {
    if (token) {
      this.sessions.delete(token);
      this.saveSessions();
    }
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
        activeSessions,
      };
    });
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
    let revoked = false;
    for (const [k, s] of this.sessions.entries()) {
      if (s.user === uname) {
        this.sessions.delete(k);
        revoked = true;
      }
    }
    if (revoked) this.saveSessions();
    this.saveAllowlist();
    return this.listManagedUsers();
  }

  public updateManagedUser(usernameRaw: unknown, enabledRaw: unknown): ManagedUserAccessRow[] {
    if (typeof usernameRaw !== 'string') throw new Error('Username tidak valid.');
    const uname = usernameRaw.trim().toLowerCase();
    if (!this.allowedUsers.includes(uname)) throw new Error('Username tidak termasuk daftar yang diizinkan.');
    if (uname === OWNER_AUTH_USER) throw new Error('Akun owner (gan) tidak dapat diblokir.');
    if (enabledRaw === true) {
      this.blockedUsers.delete(uname);
    } else {
      this.blockedUsers.add(uname);
      let revoked = false;
      for (const [k, s] of this.sessions.entries()) {
        if (s.user === uname) {
          this.sessions.delete(k);
          revoked = true;
        }
      }
      if (revoked) this.saveSessions();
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
    let revoked = false;
    for (const prevUser of this.allowedUsers) {
      if (!nextSet.has(prevUser) && prevUser !== OWNER_AUTH_USER) {
        this.blockedUsers.delete(prevUser);
        for (const [k, s] of this.sessions.entries()) {
          if (s.user === prevUser) {
            this.sessions.delete(k);
            revoked = true;
          }
        }
      }
    }
    if (revoked) this.saveSessions();

    this.allowedUsers = cleanUsers;
    this.saveAllowlist();
    return this.listManagedUsers();
  }
}

let singletonAuth: LocalAuthManager | null = null;
let singletonEngine: MigBotEngine | null = null;

function getLocalAuth(): LocalAuthManager {
  if (!singletonAuth) singletonAuth = new LocalAuthManager();
  return singletonAuth;
}

export function getLocalEngine(): MigBotEngine {
  if (!singletonEngine) singletonEngine = new MigBotEngine(createRelaySocket);
  return singletonEngine;
}

export function subscribeLocalEngine(listener: (snapshot: EngineSnapshot) => void): () => void {
  return getLocalEngine().subscribeSnapshot(listener);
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

  if (url === '/api/health' && method === 'GET') {
    return { ok: true, mode: 'apk-localhost' } as T;
  }
  if (url.startsWith('/api/auth/status') && method === 'GET') {
    return (await auth.getStatusAsync(authToken)) as T;
  }
  if (url === '/api/auth/login' && method === 'POST') {
    return (await auth.login(rec.username, rec.password, {
      deviceId: typeof rec.deviceId === 'string' ? rec.deviceId : undefined,
      label: typeof rec.deviceLabel === 'string' ? rec.deviceLabel : undefined,
      platform:
        rec.platform === 'android-apk' || rec.platform === 'web' ? rec.platform : undefined,
    })) as T;
  }
  if (url === '/api/auth/logout' && method === 'POST') {
    engine.disconnectAll();
    engine.logoutBank();
    auth.logout(authToken);
    return { ok: true } as T;
  }

  const session = auth.verifyToken(authToken);
  if (!session) {
    onUnauthorized?.();
    throw new Error(LOGIN_REJECT_MESSAGE);
  }

  if (url === '/api/auth/users' && method === 'GET') {
    if (session.user !== OWNER_AUTH_USER) {
      throw new Error('Hanya owner (gan) yang dapat mengakses menu ini.');
    }
    return { ok: true, users: auth.listManagedUsers() } as T;
  }
  if (url === '/api/auth/users/add' && method === 'POST') {
    if (session.user !== OWNER_AUTH_USER) {
      throw new Error('Hanya admin/owner (gan) yang dapat menambahkan username.');
    }
    const users = auth.addManagedUser(rec.username);
    return { ok: true, users, allowedUsers: users.map((u) => u.username) } as T;
  }
  if (url === '/api/auth/users/remove' && method === 'POST') {
    if (session.user !== OWNER_AUTH_USER) {
      throw new Error('Hanya admin/owner (gan) yang dapat menghapus username.');
    }
    const users = auth.removeManagedUser(rec.username);
    return { ok: true, users, allowedUsers: users.map((u) => u.username) } as T;
  }
  if (url === '/api/auth/users/update' && method === 'POST') {
    if (session.user !== OWNER_AUTH_USER) {
      throw new Error('Hanya owner (gan) yang dapat mengubah akses.');
    }
    const users = auth.updateManagedUser(rec.username, rec.enabled);
    return { ok: true, users } as T;
  }
  if (url === '/api/auth/users/sync' && method === 'POST') {
    if (session.user !== OWNER_AUTH_USER) {
      throw new Error('Hanya owner (gan) yang dapat menyinkronkan akses.');
    }
    const users = auth.syncManagedUsers(rec.users);
    return { ok: true, users, allowedUsers: users.map((u) => u.username) } as T;
  }

  if (url === '/api/state' && method === 'GET') {
    return engine.getSnapshot() as T;
  }
  if (url === '/api/troops/login-all' && method === 'POST') {
    const slots = rec.slots as Array<{ slotIndex: number; username: string; password: string }>;
    if (!Array.isArray(slots)) throw new Error('Data slot troop tidak valid.');
    const bots = engine.syncTroopSlotsAndLogin(slots, rec.connectNow !== false);
    return { ok: true, count: bots.length, bots, snapshot: engine.getSnapshot() } as T;
  }
  if (url === '/api/bots' && method === 'POST') {
    const bot = engine.addBot(
      String(rec.username ?? ''),
      String(rec.password ?? ''),
      rec.connectNow !== false,
      typeof rec.slotIndex === 'number' ? rec.slotIndex : null
    );
    return { ok: true, bot, snapshot: engine.getSnapshot() } as T;
  }
  if (url === '/api/bots/connect-all' && method === 'POST') {
    engine.connectAll();
    return { ok: true, snapshot: engine.getSnapshot() } as T;
  }
  if (url === '/api/bots/disconnect-all' && method === 'POST') {
    engine.disconnectAll();
    return { ok: true, snapshot: engine.getSnapshot() } as T;
  }
  if (url === '/api/bots/ping' && method === 'POST') {
    if (typeof rec.botId === 'string' && rec.botId) {
      engine.pingBot(rec.botId);
      return { ok: true, count: 1 } as T;
    }
    const count = engine.pingAll();
    return { ok: true, count } as T;
  }
  const botConnectMatch = /^\/api\/bots\/([^/]+)\/connect$/.exec(url);
  if (botConnectMatch && method === 'POST') {
    engine.connectBot(decodeURIComponent(botConnectMatch[1]));
    return { ok: true, snapshot: engine.getSnapshot() } as T;
  }
  const botDisconnectMatch = /^\/api\/bots\/([^/]+)\/disconnect$/.exec(url);
  if (botDisconnectMatch && method === 'POST') {
    engine.disconnectBot(decodeURIComponent(botDisconnectMatch[1]));
    return { ok: true, snapshot: engine.getSnapshot() } as T;
  }
  const botDeleteMatch = /^\/api\/bots\/([^/]+)$/.exec(url);
  if (botDeleteMatch && method === 'DELETE') {
    engine.removeBot(decodeURIComponent(botDeleteMatch[1]));
    return { ok: true, snapshot: engine.getSnapshot() } as T;
  }

  if (url === '/api/bank/login' && method === 'POST') {
    const bank = engine.loginBank(String(rec.username ?? ''), String(rec.password ?? ''));
    return { ok: true, bank, snapshot: engine.getSnapshot() } as T;
  }
  if (url === '/api/bank/logout' && method === 'POST') {
    engine.logoutBank();
    return { ok: true, snapshot: engine.getSnapshot() } as T;
  }

  if (url === '/api/rooms/join' && method === 'POST') {
    const room = String(rec.room ?? '');
    if (typeof rec.botId === 'string' && rec.botId) {
      if (!room) throw new Error('Nama room wajib diisi.');
      engine.joinRoom(rec.botId, room);
      return { ok: true, dispatched: 1, snapshot: engine.getSnapshot() } as T;
    }
    const dispatched = engine.joinRoomAll(room);
    return { ok: true, dispatched, snapshot: engine.getSnapshot() } as T;
  }
  if (url === '/api/rooms/leave' && method === 'POST') {
    const room = String(rec.room ?? '');
    if (typeof rec.botId === 'string' && rec.botId) {
      if (!room) throw new Error('Nama room wajib diisi.');
      engine.leaveRoom(rec.botId, room);
      return { ok: true, dispatched: 1, snapshot: engine.getSnapshot() } as T;
    }
    const dispatched = engine.leaveRoomAll(room);
    return { ok: true, dispatched, snapshot: engine.getSnapshot() } as T;
  }
  if (url === '/api/rooms/participants' && method === 'POST') {
    const room = String(rec.room ?? '');
    engine.fetchParticipants(
      room,
      typeof rec.botId === 'string' ? rec.botId : undefined,
      rec.autoDetectTargets === true
    );
    return { ok: true, snapshot: engine.getSnapshot() } as T;
  }
  if (url === '/api/rooms/message' && method === 'POST') {
    if (typeof rec.botId !== 'string' || !rec.botId) throw new Error('Pilih bot pengirim.');
    engine.sendRoomMessage(rec.botId, String(rec.room ?? ''), String(rec.message ?? ''));
    return { ok: true } as T;
  }

  if (url === '/api/duel/kick-all' && method === 'POST') {
    const result = await engine.startKickAll(rec as Partial<DuelKickSettings>);
    return { ok: true, ...result, snapshot: engine.getSnapshot() } as T;
  }
  if (url === '/api/duel/stop' && method === 'POST') {
    engine.stopKickAll();
    return { ok: true, snapshot: engine.getSnapshot() } as T;
  }
  if (url === '/api/duel/config' && method === 'POST') {
    const updated = engine.updateDuelConfig(rec as Partial<DuelKickSettings>);
    return { ok: true, duelConfig: updated, snapshot: engine.getSnapshot() } as T;
  }
  if (url === '/api/duel/countdown/reset' && method === 'POST') {
    engine.resetKickCountdown();
    return { ok: true, snapshot: engine.getSnapshot() } as T;
  }
  if (url === '/api/duel/countdown/trigger' && method === 'POST') {
    const triggered = engine.checkAndTriggerCountdownKick(
      typeof rec.timerKickAllMs === 'number' ? rec.timerKickAllMs : undefined
    );
    return { ok: true, triggered } as T;
  }
  if (url === '/api/duel/targets/unkick' && method === 'POST') {
    if (typeof rec.username === 'string' && rec.username) {
      engine.unmarkTargetKicked(rec.username);
    }
    return { ok: true, snapshot: engine.getSnapshot() } as T;
  }

  if (url === '/api/wallet/balance' && method === 'POST') {
    if (typeof rec.botId === 'string' && rec.botId) {
      engine.fetchWalletBalance(rec.botId);
    } else {
      engine.fetchAllBalances();
    }
    return { ok: true } as T;
  }
  if (url === '/api/wallet/transfer' && method === 'POST') {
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

  if (url === '/api/flat/run' && method === 'POST') {
    await engine.runFlatTopup({ pin: String(rec.pin ?? ''), targetCr: Number(rec.targetCr) });
    return { ok: true } as T;
  }
  if (url === '/api/flat/even-out' && method === 'POST') {
    await engine.runEvenOutBalance({ pinTroop: String(rec.pinTroop ?? '') });
    return { ok: true } as T;
  }

  if (url === '/api/raw' && method === 'POST') {
    if (typeof rec.botId !== 'string' || !rec.botId) throw new Error('Pilih bot terlebih dahulu.');
    if (!rec.payload || typeof rec.payload !== 'object') throw new Error('Payload JSON tidak valid.');
    engine.sendRawFrame(rec.botId, rec.payload as Record<string, unknown>);
    return { ok: true } as T;
  }
  if (url === '/api/logs/clear' && method === 'POST') {
    engine.clearLogs();
    return { ok: true } as T;
  }
  if (url === '/api/stats/reset' && method === 'POST') {
    engine.resetStats();
    return { ok: true } as T;
  }

  throw new Error(`Endpoint lokal tidak dikenal: ${url}`);
}
