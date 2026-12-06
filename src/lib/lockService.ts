import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
  type Unsubscribe,
} from 'firebase/firestore';
import {
  GoogleAuthProvider,
  signInWithCredential,
  signInWithPopup,
  signOut,
} from 'firebase/auth';
import {
  auth,
  db,
  FIREBASE_ADMIN_EMAIL,
  FIREBASE_PROJECT_ID,
  googleProvider,
  handleFirestoreError,
  OperationType,
} from './firebase';
import type { ClientDeviceIdentity, ClientPlatform } from './deviceIdentity';

export const DEFAULT_LOCK_USERS: readonly string[] = [
  'janda',
  'cunong',
  'ciu',
  'gan',
  'socket',
  'arya',
  'din',
];
export const OWNER_MIG_USER = 'gan';
export const USERNAME_PATTERN = /^[a-z0-9._-]{2,32}$/;
export const DEVICE_ID_PATTERN = /^[a-z0-9_-]{8,64}$/;
export const CLOUD_USERS_CACHE_KEY = 'migsock_cloud_allowed_users_v2';

export function syncCachedAllowedUsers(users: readonly string[]): void {
  if (typeof window === 'undefined') return;
  try {
    const clean = Array.from(
      new Set(
        [...users, OWNER_MIG_USER]
          .map((u) => u.trim().toLowerCase())
          .filter((u) => USERNAME_PATTERN.test(u))
      )
    );
    if (clean.length > 0) {
      window.localStorage.setItem(CLOUD_USERS_CACHE_KEY, JSON.stringify(clean));
    }
  } catch {
    // ignore storage errors
  }
}

export type DeviceLockStatus = 'pending' | 'approved' | 'blocked';

export interface GlobalLockConfigRecord {
  initialized: boolean;
  allowedUsers: string[];
  deviceLockEnabled: boolean;
}

export interface CloudLockUserRecord {
  username: string;
  enabled: boolean;
  bypassDeviceLock: boolean;
}

export interface CloudLockDeviceRecord {
  deviceId: string;
  label: string;
  platform: ClientPlatform;
  requestedUsername: string;
  boundUsername: string;
  status: DeviceLockStatus;
  updatedAtMs: number;
}

export interface LockVerificationResult {
  allowed: boolean;
  reason?: string;
  deviceStatus?: DeviceLockStatus | 'unregistered';
  cloudInitialized: boolean;
}

function extractTimestampMs(val: unknown): number {
  if (!val) return 0;
  if (typeof val === 'object' && val !== null && 'toMillis' in val) {
    const fn = (val as { toMillis?: () => number }).toMillis;
    if (typeof fn === 'function') return fn.call(val);
  }
  return 0;
}

export function isFirebaseAdminSignedIn(): boolean {
  const user = auth.currentUser;
  return Boolean(
    user &&
      user.emailVerified &&
      user.email?.toLowerCase() === FIREBASE_ADMIN_EMAIL.toLowerCase()
  );
}

let pendingConsumePromise: Promise<{ email: string; uid: string } | null> | null = null;

export async function consumePendingApkAdminToken(): Promise<{ email: string; uid: string } | null> {
  if (pendingConsumePromise) {
    return pendingConsumePromise;
  }
  pendingConsumePromise = (async () => {
    try {
      const res = await fetch('/api/apk-admin-token', { cache: 'no-store' });
      if (!res.ok) return null;
      const data = (await res.json()) as {
        ok?: boolean;
        hasToken?: boolean;
        idToken?: string;
        accessToken?: string;
      };
      if (!data.hasToken || (!data.idToken && !data.accessToken)) {
        return null;
      }
      const credential = GoogleAuthProvider.credential(
        data.idToken || null,
        data.accessToken || null
      );
      const cred = await signInWithCredential(auth, credential);
      const email = cred.user.email?.toLowerCase() ?? '';
      if (!cred.user.emailVerified || email !== FIREBASE_ADMIN_EMAIL.toLowerCase()) {
        await signOut(auth);
        throw new Error(
          `Akun Google "${email || 'tidak dikenal'}" bukan admin (${FIREBASE_ADMIN_EMAIL}).`
        );
      }
      return { email, uid: cred.user.uid };
    } catch (err) {
      if (err instanceof Error && err.message.includes('bukan admin')) {
        throw err;
      }
      return null;
    } finally {
      pendingConsumePromise = null;
    }
  })();
  return pendingConsumePromise;
}

export async function signInGoogleForApkBridge(): Promise<{ email: string }> {
  const cred = await signInWithPopup(auth, googleProvider);
  const email = cred.user.email?.toLowerCase() ?? '';
  if (!cred.user.emailVerified || email !== FIREBASE_ADMIN_EMAIL.toLowerCase()) {
    await signOut(auth);
    throw new Error(
      `Akun Google "${email || 'tidak dikenal'}" bukan admin (${FIREBASE_ADMIN_EMAIL}).`
    );
  }
  const oauthCred = GoogleAuthProvider.credentialFromResult(cred);
  const idToken = oauthCred?.idToken ?? '';
  const accessToken = oauthCred?.accessToken ?? '';
  if (!idToken && !accessToken) {
    throw new Error('Token OAuth Google tidak diterima. Silakan coba ulang.');
  }
  const postRes = await fetch('/api/apk-admin-token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken, accessToken }),
  });
  if (!postRes.ok) {
    throw new Error('Gagal mengirim token login ke aplikasi MigSock APK.');
  }
  return { email };
}

export async function signInFirebaseAdmin(): Promise<{ email: string; uid: string }> {
  if (isFirebaseAdminSignedIn() && auth.currentUser?.email) {
    return { email: auth.currentUser.email.toLowerCase(), uid: auth.currentUser.uid };
  }

  const bridge =
    typeof window !== 'undefined'
      ? (
          window as unknown as {
            MigSockAndroidBridge?: { openExternalAdminAuth?: () => boolean };
          }
        ).MigSockAndroidBridge
      : undefined;

  if (bridge?.openExternalAdminAuth) {
    const preToken = await consumePendingApkAdminToken();
    if (preToken) return preToken;

    const opened = bridge.openExternalAdminAuth();
    if (!opened) {
      throw new Error('Gagal membuka browser Chrome untuk login Admin Google.');
    }

    return await new Promise<{ email: string; uid: string }>((resolve, reject) => {
      let done = false;
      let checking = false;

      const finish = (err: Error | null, res?: { email: string; uid: string }) => {
        if (done) return;
        done = true;
        window.clearInterval(pollTimer);
        window.clearTimeout(timeoutTimer);
        window.removeEventListener('migsock-apk-admin-ready', tryConsume);
        window.removeEventListener('focus', tryConsume);
        document.removeEventListener('visibilitychange', onVis);
        if (err) reject(err);
        else if (res) resolve(res);
      };

      const tryConsume = () => {
        if (done || checking) return;
        if (isFirebaseAdminSignedIn() && auth.currentUser?.email) {
          finish(null, {
            email: auth.currentUser.email.toLowerCase(),
            uid: auth.currentUser.uid,
          });
          return;
        }
        checking = true;
        void consumePendingApkAdminToken()
          .then((tok) => {
            checking = false;
            if (tok) {
              finish(null, tok);
            } else if (isFirebaseAdminSignedIn() && auth.currentUser?.email) {
              finish(null, {
                email: auth.currentUser.email.toLowerCase(),
                uid: auth.currentUser.uid,
              });
            }
          })
          .catch((err) => {
            checking = false;
            finish(err instanceof Error ? err : new Error(String(err)));
          });
      };

      const onVis = () => {
        if (document.visibilityState === 'visible') tryConsume();
      };

      window.addEventListener('migsock-apk-admin-ready', tryConsume);
      window.addEventListener('focus', tryConsume);
      document.addEventListener('visibilitychange', onVis);
      const pollTimer = window.setInterval(tryConsume, 1200);
      const timeoutTimer = window.setTimeout(() => {
        finish(new Error('Waktu login Admin Google di Chrome habis (120 detik). Coba lagi.'));
      }, 120_000);
    });
  }

  try {
    const cred = await signInWithPopup(auth, googleProvider);
    const email = cred.user.email?.toLowerCase() ?? '';
    if (!cred.user.emailVerified || email !== FIREBASE_ADMIN_EMAIL.toLowerCase()) {
      await signOut(auth);
      throw new Error(
        `Akun Google "${email || 'tidak dikenal'}" bukan admin (${FIREBASE_ADMIN_EMAIL}).`
      );
    }
    return { email, uid: cred.user.uid };
  } catch (err) {
    const code =
      typeof err === 'object' && err !== null && 'code' in err
        ? String((err as { code?: unknown }).code ?? '')
        : '';
    if (code === 'auth/unauthorized-domain') {
      const host = typeof window !== 'undefined' ? window.location.hostname : '';
      throw new Error(
        `Domain "${host}" belum diizinkan di Firebase Auth (${FIREBASE_PROJECT_ID}). Tambahkan "${host}" di Firebase Console -> Authentication -> Settings -> Authorized domains.`
      );
    }
    if (code === 'auth/popup-blocked') {
      throw new Error(
        'Popup login Google diblokir oleh browser. Izinkan popup untuk situs ini lalu klik Hubungkan lagi.'
      );
    }
    if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
      throw new Error('Popup login Google ditutup sebelum selesai. Silakan klik Hubungkan lagi.');
    }
    throw err instanceof Error ? err : new Error(String(err));
  }
}

export async function signOutFirebaseAdmin(): Promise<void> {
  await signOut(auth);
}

export async function fetchGlobalLockConfig(fromServer = true): Promise<GlobalLockConfigRecord> {
  const path = 'lock_config/global';
  const ref = doc(db, 'lock_config', 'global');
  try {
    const snap = fromServer ? await getDocFromServer(ref) : await getDoc(ref);
    if (!snap.exists()) {
      return {
        initialized: false,
        allowedUsers: [...DEFAULT_LOCK_USERS],
        deviceLockEnabled: true,
      };
    }
    const data = snap.data() as {
      allowedUsers?: unknown;
      deviceLockEnabled?: unknown;
    };
    const users = Array.isArray(data.allowedUsers)
      ? data.allowedUsers
          .filter((u): u is string => typeof u === 'string' && USERNAME_PATTERN.test(u.trim().toLowerCase()))
          .map((u) => u.trim().toLowerCase())
      : [...DEFAULT_LOCK_USERS];
    if (!users.includes(OWNER_MIG_USER)) {
      users.push(OWNER_MIG_USER);
    }
    return {
      initialized: true,
      allowedUsers: users.length > 0 ? users : [...DEFAULT_LOCK_USERS],
      deviceLockEnabled: data.deviceLockEnabled !== false,
    };
  } catch (err) {
    if (err instanceof Error && err.message.includes('the client is offline')) {
      return {
        initialized: false,
        allowedUsers: [...DEFAULT_LOCK_USERS],
        deviceLockEnabled: true,
      };
    }
    if (err instanceof Error && err.message.toLowerCase().includes('permission')) {
      handleFirestoreError(err, OperationType.GET, path);
    }
    return {
      initialized: false,
      allowedUsers: [...DEFAULT_LOCK_USERS],
      deviceLockEnabled: true,
    };
  }
}

export function subscribeGlobalLockConfig(
  onConfig: (config: GlobalLockConfigRecord) => void
): () => void {
  const ref = doc(db, 'lock_config', 'global');
  return onSnapshot(
    ref,
    (snap) => {
      if (!snap.exists()) {
        onConfig({
          initialized: false,
          allowedUsers: [...DEFAULT_LOCK_USERS],
          deviceLockEnabled: true,
        });
        return;
      }
      const data = snap.data() as {
        allowedUsers?: unknown;
        deviceLockEnabled?: unknown;
      };
      const users = Array.isArray(data.allowedUsers)
        ? data.allowedUsers
            .filter(
              (u): u is string =>
                typeof u === 'string' && USERNAME_PATTERN.test(u.trim().toLowerCase())
            )
            .map((u) => u.trim().toLowerCase())
        : [...DEFAULT_LOCK_USERS];
      if (!users.includes(OWNER_MIG_USER)) {
        users.push(OWNER_MIG_USER);
      }
      onConfig({
        initialized: true,
        allowedUsers: users.length > 0 ? users : [...DEFAULT_LOCK_USERS],
        deviceLockEnabled: data.deviceLockEnabled !== false,
      });
    },
    (err) => {
      if (err.message.toLowerCase().includes('permission')) {
        handleFirestoreError(err, OperationType.GET, 'lock_config/global');
      }
    }
  );
}

export async function fetchCloudLockUser(username: string): Promise<CloudLockUserRecord | null> {
  const clean = username.trim().toLowerCase();
  if (!USERNAME_PATTERN.test(clean)) return null;
  const path = `lock_users/${clean}`;
  try {
    const snap = await getDocFromServer(doc(db, 'lock_users', clean));
    if (!snap.exists()) return null;
    const data = snap.data() as {
      username?: string;
      enabled?: boolean;
      bypassDeviceLock?: boolean;
    };
    return {
      username: clean,
      enabled: clean === OWNER_MIG_USER ? true : data.enabled === true,
      bypassDeviceLock: data.bypassDeviceLock === true,
    };
  } catch (err) {
    if (err instanceof Error && err.message.toLowerCase().includes('permission')) {
      handleFirestoreError(err, OperationType.GET, path);
    }
    return null;
  }
}

export async function fetchCloudLockDevice(deviceId: string): Promise<CloudLockDeviceRecord | null> {
  const clean = deviceId.trim().toLowerCase();
  if (!DEVICE_ID_PATTERN.test(clean)) return null;
  const path = `lock_devices/${clean}`;
  try {
    const snap = await getDocFromServer(doc(db, 'lock_devices', clean));
    if (!snap.exists()) return null;
    const data = snap.data() as {
      deviceId?: string;
      label?: string;
      platform?: ClientPlatform;
      requestedUsername?: string;
      boundUsername?: string;
      status?: DeviceLockStatus;
      updatedAt?: unknown;
    };
    return {
      deviceId: clean,
      label: typeof data.label === 'string' ? data.label : 'Unknown Device',
      platform: data.platform === 'android-apk' ? 'android-apk' : 'web',
      requestedUsername: typeof data.requestedUsername === 'string' ? data.requestedUsername : '',
      boundUsername: typeof data.boundUsername === 'string' ? data.boundUsername : '',
      status:
        data.status === 'approved' || data.status === 'blocked' || data.status === 'pending'
          ? data.status
          : 'pending',
      updatedAtMs: extractTimestampMs(data.updatedAt),
    };
  } catch (err) {
    if (err instanceof Error && err.message.toLowerCase().includes('permission')) {
      handleFirestoreError(err, OperationType.GET, path);
    }
    return null;
  }
}

export function subscribeCloudLockDevice(
  deviceId: string,
  onDevice: (device: CloudLockDeviceRecord | null) => void
): () => void {
  const clean = deviceId.trim().toLowerCase();
  if (!DEVICE_ID_PATTERN.test(clean)) {
    return () => {};
  }
  const path = `lock_devices/${clean}`;
  return onSnapshot(
    doc(db, 'lock_devices', clean),
    (snap) => {
      if (!snap.exists()) {
        onDevice(null);
        return;
      }
      const data = snap.data() as {
        label?: string;
        platform?: ClientPlatform;
        requestedUsername?: string;
        boundUsername?: string;
        status?: DeviceLockStatus;
        updatedAt?: unknown;
      };
      onDevice({
        deviceId: clean,
        label: typeof data.label === 'string' ? data.label : 'Unknown Device',
        platform: data.platform === 'android-apk' ? 'android-apk' : 'web',
        requestedUsername: typeof data.requestedUsername === 'string' ? data.requestedUsername : '',
        boundUsername: typeof data.boundUsername === 'string' ? data.boundUsername : '',
        status:
          data.status === 'approved' || data.status === 'blocked' || data.status === 'pending'
            ? data.status
            : 'pending',
        updatedAtMs: extractTimestampMs(data.updatedAt),
      });
    },
    (err) => {
      if (err.message.toLowerCase().includes('permission')) {
        handleFirestoreError(err, OperationType.GET, path);
      }
    }
  );
}

export async function registerPendingDeviceIfMissing(
  identity: ClientDeviceIdentity,
  requestedUsername: string
): Promise<CloudLockDeviceRecord> {
  const cleanDeviceId = identity.deviceId.trim().toLowerCase();
  const cleanUser = requestedUsername.trim().toLowerCase();
  const existing = await fetchCloudLockDevice(cleanDeviceId);
  if (existing) {
    return existing;
  }

  const path = `lock_devices/${cleanDeviceId}`;
  try {
    await setDoc(doc(db, 'lock_devices', cleanDeviceId), {
      deviceId: cleanDeviceId,
      label: identity.label.slice(0, 120) || 'MigSock Device',
      platform: identity.platform,
      requestedUsername: cleanUser,
      boundUsername: '',
      status: 'pending',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
      approvedByUid: '',
    });
    return {
      deviceId: cleanDeviceId,
      label: identity.label,
      platform: identity.platform,
      requestedUsername: cleanUser,
      boundUsername: '',
      status: 'pending',
      updatedAtMs: Date.now(),
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, path);
  }
}

export async function verifyPreLoginLocks(
  usernameRaw: string,
  identity: ClientDeviceIdentity
): Promise<LockVerificationResult> {
  const username = usernameRaw.trim().toLowerCase();
  if (!USERNAME_PATTERN.test(username)) {
    return {
      allowed: false,
      reason: 'Akses login ditolak, silahkan hubungi gantar',
      cloudInitialized: false,
    };
  }

  const globalCfg = await fetchGlobalLockConfig(true);
  if (!globalCfg.initialized) {
    // Cloud lock not initialized yet by owner: allow owner & default allowlist until seeded
    if (!globalCfg.allowedUsers.includes(username)) {
      return {
        allowed: false,
        reason: 'Akses login ditolak, silahkan hubungi gantar',
        cloudInitialized: false,
      };
    }
    return { allowed: true, cloudInitialized: false };
  }

  // 1. Username Lock Check
  const userDoc = await fetchCloudLockUser(username);
  const isOwnerUser = username === OWNER_MIG_USER;
  if (!isOwnerUser && (!userDoc || !userDoc.enabled || !globalCfg.allowedUsers.includes(username))) {
    return {
      allowed: false,
      reason: `Username "${username}" dikunci atau tidak diizinkan oleh owner (gan).`,
      cloudInitialized: true,
    };
  }

  // 2. Device Lock Check (if enabled globally and not bypassed for this user)
  const bypassLock = userDoc?.bypassDeviceLock === true;
  if (globalCfg.deviceLockEnabled && !bypassLock) {
    const devDoc = await fetchCloudLockDevice(identity.deviceId);
    if (!devDoc) {
      return {
        allowed: true, // Proceed to MIG33 auth first, then register pending device cleanly
        deviceStatus: 'unregistered',
        cloudInitialized: true,
      };
    }
    if (devDoc.status === 'blocked') {
      return {
        allowed: false,
        reason: `Perangkat "${identity.deviceId}" diblokir oleh owner (gan).`,
        deviceStatus: 'blocked',
        cloudInitialized: true,
      };
    }
    if (devDoc.status === 'pending') {
      return {
        allowed: false,
        reason: `Perangkat "${identity.deviceId}" masih menunggu persetujuan owner (gan).`,
        deviceStatus: 'pending',
        cloudInitialized: true,
      };
    }
    if (devDoc.boundUsername && devDoc.boundUsername !== username) {
      return {
        allowed: false,
        reason: `Perangkat "${identity.deviceId}" dikunci khusus untuk username "${devDoc.boundUsername}".`,
        deviceStatus: 'approved',
        cloudInitialized: true,
      };
    }
  }

  return {
    allowed: true,
    deviceStatus: 'approved',
    cloudInitialized: true,
  };
}

export async function enforcePostLoginDeviceLock(
  usernameRaw: string,
  identity: ClientDeviceIdentity
): Promise<LockVerificationResult> {
  const username = usernameRaw.trim().toLowerCase();
  const globalCfg = await fetchGlobalLockConfig(true);
  if (!globalCfg.initialized) {
    return { allowed: true, cloudInitialized: false };
  }

  const userDoc = await fetchCloudLockUser(username);
  const isOwnerUser = username === OWNER_MIG_USER;
  if (!isOwnerUser && (!userDoc || !userDoc.enabled)) {
    return {
      allowed: false,
      reason: `Username "${username}" dikunci oleh owner (gan).`,
      cloudInitialized: true,
    };
  }

  if (!globalCfg.deviceLockEnabled || userDoc?.bypassDeviceLock === true) {
    return { allowed: true, cloudInitialized: true };
  }

  // If the signed-in Firebase Admin itself is logging in, ensure current device can be auto-approved if needed
  if (isFirebaseAdminSignedIn() && username === OWNER_MIG_USER) {
    const existing = await fetchCloudLockDevice(identity.deviceId);
    if (!existing) {
      await adminApproveDevice(identity.deviceId, identity.label, identity.platform, username, OWNER_MIG_USER);
      return { allowed: true, deviceStatus: 'approved', cloudInitialized: true };
    }
  }

  const devDoc = await registerPendingDeviceIfMissing(identity, username);
  if (devDoc.status === 'pending') {
    return {
      allowed: false,
      reason: `Perangkat baru menunggu persetujuan owner (gan). Kirim ID Perangkat ini ke gan: ${identity.deviceId}`,
      deviceStatus: 'pending',
      cloudInitialized: true,
    };
  }
  if (devDoc.status === 'blocked') {
    return {
      allowed: false,
      reason: `Perangkat "${identity.deviceId}" telah diblokir oleh owner (gan).`,
      deviceStatus: 'blocked',
      cloudInitialized: true,
    };
  }
  if (devDoc.boundUsername && devDoc.boundUsername !== username) {
    return {
      allowed: false,
      reason: `Perangkat "${identity.deviceId}" dikunci khusus untuk username "${devDoc.boundUsername}".`,
      deviceStatus: 'approved',
      cloudInitialized: true,
    };
  }

  return { allowed: true, deviceStatus: 'approved', cloudInitialized: true };
}

export function watchActiveSessionLocks(params: {
  username: string;
  deviceId: string;
  onLocked: (reason: string) => void;
}): () => void {
  const cleanUser = params.username.trim().toLowerCase();
  const cleanDevice = params.deviceId.trim().toLowerCase();

  let globalInitialized = false;
  let deviceLockEnabled = true;
  let allowedUsersSet: Set<string> | null = null;
  let userState: CloudLockUserRecord | null | undefined = undefined;
  let deviceState: CloudLockDeviceRecord | null | undefined = undefined;
  let triggered = false;

  const evaluate = () => {
    if (triggered || !globalInitialized) return;
    if (
      cleanUser !== OWNER_MIG_USER &&
      allowedUsersSet !== null &&
      !allowedUsersSet.has(cleanUser)
    ) {
      triggered = true;
      params.onLocked(`Akses username "${cleanUser}" dihapus dari daftar lock oleh owner (gan).`);
      return;
    }
    if (userState === null || (userState && !userState.enabled)) {
      triggered = true;
      params.onLocked(`Akses username "${cleanUser}" dicabut atau diblokir oleh owner (gan).`);
      return;
    }
    if (deviceLockEnabled && userState && !userState.bypassDeviceLock && deviceState !== undefined) {
      if (deviceState === null) {
        triggered = true;
        params.onLocked(`Persetujuan perangkat "${cleanDevice}" dihapus oleh owner (gan).`);
        return;
      }
      if (deviceState.status !== 'approved') {
        triggered = true;
        params.onLocked(
          deviceState.status === 'blocked'
            ? `Perangkat "${cleanDevice}" diblokir oleh owner (gan).`
            : `Perangkat "${cleanDevice}" belum disetujui owner (gan).`
        );
        return;
      }
      if (deviceState.boundUsername && deviceState.boundUsername !== cleanUser) {
        triggered = true;
        params.onLocked(
          `Perangkat "${cleanDevice}" dikunci khusus untuk username "${deviceState.boundUsername}".`
        );
      }
    }
  };

  const unsubs: Unsubscribe[] = [];

  unsubs.push(
    onSnapshot(
      doc(db, 'lock_config', 'global'),
      (snap) => {
        if (!snap.exists()) {
          globalInitialized = false;
          allowedUsersSet = null;
          return;
        }
        const data = snap.data() as {
          deviceLockEnabled?: boolean;
          allowedUsers?: unknown;
        };
        globalInitialized = true;
        deviceLockEnabled = data.deviceLockEnabled !== false;
        if (Array.isArray(data.allowedUsers)) {
          const normalized = data.allowedUsers
            .filter((u): u is string => typeof u === 'string' && USERNAME_PATTERN.test(u.trim().toLowerCase()))
            .map((u) => u.trim().toLowerCase());
          normalized.push(OWNER_MIG_USER);
          allowedUsersSet = new Set(normalized);
          syncCachedAllowedUsers(normalized);
        }
        evaluate();
      },
      (err) => {
        if (err.message.toLowerCase().includes('permission')) {
          handleFirestoreError(err, OperationType.GET, 'lock_config/global');
        }
      }
    )
  );

  if (USERNAME_PATTERN.test(cleanUser)) {
    unsubs.push(
      onSnapshot(
        doc(db, 'lock_users', cleanUser),
        (snap) => {
          if (!snap.exists()) {
            userState = null;
          } else {
            const data = snap.data() as { enabled?: boolean; bypassDeviceLock?: boolean };
            userState = {
              username: cleanUser,
              enabled: cleanUser === OWNER_MIG_USER ? true : data.enabled === true,
              bypassDeviceLock: data.bypassDeviceLock === true,
            };
          }
          evaluate();
        },
        (err) => {
          if (err.message.toLowerCase().includes('permission')) {
            handleFirestoreError(err, OperationType.GET, `lock_users/${cleanUser}`);
          }
        }
      )
    );
  }

  if (DEVICE_ID_PATTERN.test(cleanDevice)) {
    unsubs.push(
      onSnapshot(
        doc(db, 'lock_devices', cleanDevice),
        (snap) => {
          if (!snap.exists()) {
            deviceState = null;
          } else {
            const data = snap.data() as {
              label?: string;
              platform?: ClientPlatform;
              requestedUsername?: string;
              boundUsername?: string;
              status?: DeviceLockStatus;
              updatedAt?: unknown;
            };
            deviceState = {
              deviceId: cleanDevice,
              label: typeof data.label === 'string' ? data.label : 'Device',
              platform: data.platform === 'android-apk' ? 'android-apk' : 'web',
              requestedUsername:
                typeof data.requestedUsername === 'string' ? data.requestedUsername : '',
              boundUsername: typeof data.boundUsername === 'string' ? data.boundUsername : '',
              status:
                data.status === 'approved' || data.status === 'blocked' || data.status === 'pending'
                  ? data.status
                  : 'pending',
              updatedAtMs: extractTimestampMs(data.updatedAt),
            };
          }
          evaluate();
        },
        (err) => {
          if (err.message.toLowerCase().includes('permission')) {
            handleFirestoreError(err, OperationType.GET, `lock_devices/${cleanDevice}`);
          }
        }
      )
    );
  }

  return () => {
    for (const unsub of unsubs) {
      unsub();
    }
  };
}

// ============================================================================
// Admin Management Operations (Require Verified Admin Google Sign-In)
// ============================================================================

let ensureSeedInFlight: Promise<void> | null = null;

export async function ensureCloudLockSeeded(
  fallbackUsers: string[],
  currentIdentity: ClientDeviceIdentity
): Promise<void> {
  if (!isFirebaseAdminSignedIn() || !auth.currentUser) return;
  if (ensureSeedInFlight) {
    return ensureSeedInFlight;
  }

  ensureSeedInFlight = (async () => {
    const uid = auth.currentUser?.uid;
    if (!uid) return;
    const cfgRef = doc(db, 'lock_config', 'global');
    let cfgSnap;
    try {
      cfgSnap = await getDocFromServer(cfgRef);
    } catch (err) {
      handleFirestoreError(err, OperationType.GET, 'lock_config/global');
    }

    if (cfgSnap.exists()) return;

    const cleanList: string[] = [];
    for (const u of fallbackUsers.length > 0 ? fallbackUsers : [...DEFAULT_LOCK_USERS]) {
      const norm = u.trim().toLowerCase();
      if (USERNAME_PATTERN.test(norm) && !cleanList.includes(norm)) {
        cleanList.push(norm);
      }
    }
    if (!cleanList.includes(OWNER_MIG_USER)) {
      cleanList.push(OWNER_MIG_USER);
    }

    for (const uname of cleanList) {
      const userPath = `lock_users/${uname}`;
      const uRef = doc(db, 'lock_users', uname);
      try {
        const uSnap = await getDocFromServer(uRef);
        if (!uSnap.exists()) {
          await setDoc(uRef, {
            username: uname,
            enabled: true,
            bypassDeviceLock: false,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
            updatedByUid: uid,
          });
        }
      } catch (err) {
        // If another concurrent admin session created this doc in the same moment, verify existence before failing
        let alreadyExists = false;
        try {
          const checkSnap = await getDocFromServer(uRef);
          alreadyExists = checkSnap.exists();
        } catch {
          alreadyExists = false;
        }
        if (!alreadyExists) {
          handleFirestoreError(err, OperationType.WRITE, userPath);
        }
      }
    }

    try {
      await setDoc(cfgRef, {
        allowedUsers: cleanList,
        deviceLockEnabled: true,
        updatedAt: serverTimestamp(),
        updatedByUid: uid,
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, 'lock_config/global');
    }

    // Automatically approve the admin's current device when seeding for the first time
    const devSnap = await fetchCloudLockDevice(currentIdentity.deviceId);
    if (!devSnap) {
      await adminApproveDevice(
        currentIdentity.deviceId,
        currentIdentity.label,
        currentIdentity.platform,
        OWNER_MIG_USER,
        OWNER_MIG_USER
      );
    }
  })().finally(() => {
    ensureSeedInFlight = null;
  });

  return ensureSeedInFlight;
}

export async function adminFetchAllLockData(): Promise<{
  config: GlobalLockConfigRecord;
  users: CloudLockUserRecord[];
  devices: CloudLockDeviceRecord[];
}> {
  if (!isFirebaseAdminSignedIn()) {
    throw new Error(`Hubungkan akun Google admin (${FIREBASE_ADMIN_EMAIL}) terlebih dahulu.`);
  }

  const config = await fetchGlobalLockConfig(true);

  let users: CloudLockUserRecord[] = [];
  try {
    const userSnap = await getDocs(query(collection(db, 'lock_users'), limit(100)));
    users = userSnap.docs.map((d) => {
      const data = d.data() as {
        username?: string;
        enabled?: boolean;
        bypassDeviceLock?: boolean;
      };
      const uname = (data.username || d.id).trim().toLowerCase();
      return {
        username: uname,
        enabled: uname === OWNER_MIG_USER ? true : data.enabled === true,
        bypassDeviceLock: data.bypassDeviceLock === true,
      };
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'lock_users');
  }

  let devices: CloudLockDeviceRecord[] = [];
  try {
    const devSnap = await getDocs(query(collection(db, 'lock_devices'), limit(200)));
    devices = devSnap.docs.map((d) => {
      const data = d.data() as {
        deviceId?: string;
        label?: string;
        platform?: ClientPlatform;
        requestedUsername?: string;
        boundUsername?: string;
        status?: DeviceLockStatus;
        updatedAt?: unknown;
      };
      return {
        deviceId: (data.deviceId || d.id).trim().toLowerCase(),
        label: typeof data.label === 'string' ? data.label : 'Device',
        platform: data.platform === 'android-apk' ? 'android-apk' : 'web',
        requestedUsername:
          typeof data.requestedUsername === 'string' ? data.requestedUsername : OWNER_MIG_USER,
        boundUsername: typeof data.boundUsername === 'string' ? data.boundUsername : '',
        status:
          data.status === 'approved' || data.status === 'blocked' || data.status === 'pending'
            ? data.status
            : 'pending',
        updatedAtMs: extractTimestampMs(data.updatedAt),
      };
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'lock_devices');
  }

  const orderMap = new Map<string, number>();
  config.allowedUsers.forEach((u, idx) => orderMap.set(u, idx));
  users.sort((a, b) => {
    if (a.username === OWNER_MIG_USER && b.username !== OWNER_MIG_USER) return -1;
    if (b.username === OWNER_MIG_USER && a.username !== OWNER_MIG_USER) return 1;
    const idxA = orderMap.get(a.username) ?? Number.MAX_SAFE_INTEGER;
    const idxB = orderMap.get(b.username) ?? Number.MAX_SAFE_INTEGER;
    if (idxA !== idxB) return idxA - idxB;
    return a.username.localeCompare(b.username);
  });

  const rank: Record<DeviceLockStatus, number> = { pending: 0, approved: 1, blocked: 2 };
  devices.sort((a, b) => rank[a.status] - rank[b.status] || b.updatedAtMs - a.updatedAtMs);

  return { config, users, devices };
}

export async function adminSetDeviceLockEnabled(enabled: boolean): Promise<void> {
  if (!isFirebaseAdminSignedIn() || !auth.currentUser) {
    throw new Error(`Hubungkan akun Google admin (${FIREBASE_ADMIN_EMAIL}) terlebih dahulu.`);
  }
  const cfg = await fetchGlobalLockConfig(true);
  const cfgRef = doc(db, 'lock_config', 'global');
  const payload = {
    allowedUsers: cfg.allowedUsers,
    deviceLockEnabled: enabled,
    updatedAt: serverTimestamp(),
    updatedByUid: auth.currentUser.uid,
  };
  try {
    if (cfg.initialized) {
      await updateDoc(cfgRef, payload);
    } else {
      await setDoc(cfgRef, payload);
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, 'lock_config/global');
  }
}

export async function adminAddLockUser(usernameRaw: string): Promise<string[]> {
  if (!isFirebaseAdminSignedIn() || !auth.currentUser) {
    throw new Error(`Hubungkan akun Google admin (${FIREBASE_ADMIN_EMAIL}) terlebih dahulu.`);
  }
  const uname = usernameRaw.trim().toLowerCase();
  if (!USERNAME_PATTERN.test(uname)) {
    throw new Error('Username harus 2-32 karakter (huruf kecil, angka, titik, _ atau -).');
  }
  const uid = auth.currentUser.uid;
  const cfg = await fetchGlobalLockConfig(true);
  const existingUser = await fetchCloudLockUser(uname);
  if (existingUser && cfg.allowedUsers.includes(uname) && existingUser.enabled) {
    throw new Error(`Username "${uname}" sudah ada di daftar lock.`);
  }

  const nextAllowed = Array.from(
    new Set(
      [...cfg.allowedUsers, uname, OWNER_MIG_USER]
        .map((u) => u.trim().toLowerCase())
        .filter((u) => USERNAME_PATTERN.test(u))
    )
  );
  if (nextAllowed.length > 100) {
    throw new Error('Maksimal 100 username dalam daftar lock.');
  }

  const batch = writeBatch(db);
  const userRef = doc(db, 'lock_users', uname);
  if (!existingUser) {
    batch.set(userRef, {
      username: uname,
      enabled: true,
      bypassDeviceLock: false,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
      updatedByUid: uid,
    });
  } else if (!existingUser.enabled) {
    batch.update(userRef, {
      enabled: true,
      updatedAt: serverTimestamp(),
      updatedByUid: uid,
    });
  }

  const cfgRef = doc(db, 'lock_config', 'global');
  const cfgPayload = {
    allowedUsers: nextAllowed,
    deviceLockEnabled: cfg.deviceLockEnabled,
    updatedAt: serverTimestamp(),
    updatedByUid: uid,
  };
  if (cfg.initialized) {
    batch.update(cfgRef, cfgPayload);
  } else {
    batch.set(cfgRef, cfgPayload);
  }

  try {
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `lock_users/${uname}`);
  }
  syncCachedAllowedUsers(nextAllowed);
  return nextAllowed;
}

export async function adminUpdateLockUser(
  usernameRaw: string,
  patch: { enabled?: boolean; bypassDeviceLock?: boolean }
): Promise<void> {
  if (!isFirebaseAdminSignedIn() || !auth.currentUser) {
    throw new Error(`Hubungkan akun Google admin (${FIREBASE_ADMIN_EMAIL}) terlebih dahulu.`);
  }
  const uname = usernameRaw.trim().toLowerCase();
  if (uname === OWNER_MIG_USER && patch.enabled === false) {
    throw new Error('Akun owner (gan) tidak dapat diblokir.');
  }
  const current = await fetchCloudLockUser(uname);
  if (!current) {
    throw new Error('Username tidak ditemukan di database lock.');
  }
  try {
    await updateDoc(doc(db, 'lock_users', uname), {
      enabled: uname === OWNER_MIG_USER ? true : (patch.enabled ?? current.enabled),
      bypassDeviceLock: patch.bypassDeviceLock ?? current.bypassDeviceLock,
      updatedAt: serverTimestamp(),
      updatedByUid: auth.currentUser.uid,
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `lock_users/${uname}`);
  }
}

async function collectDevicesForRemovedUsernames(usernames: Set<string>): Promise<
  Array<{ id: string; ref: ReturnType<typeof doc> }>
> {
  if (usernames.size === 0) return [];
  let devSnap;
  try {
    devSnap = await getDocs(query(collection(db, 'lock_devices'), limit(200)));
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'lock_devices');
  }

  const matched: Array<{ id: string; ref: ReturnType<typeof doc> }> = [];
  for (const d of devSnap.docs) {
    const data = d.data() as {
      deviceId?: string;
      boundUsername?: string;
      requestedUsername?: string;
    };
    const devId = (data.deviceId || d.id).trim().toLowerCase();
    const bound = (data.boundUsername || '').trim().toLowerCase();
    const requested = (data.requestedUsername || '').trim().toLowerCase();
    const shouldDelete =
      (bound && usernames.has(bound)) || (!bound && requested && usernames.has(requested));
    if (shouldDelete && DEVICE_ID_PATTERN.test(d.id)) {
      matched.push({ id: devId, ref: d.ref });
    }
  }
  return matched;
}

async function deleteDevicesForRemovedUsernames(usernames: Set<string>): Promise<string[]> {
  const matched = await collectDevicesForRemovedUsernames(usernames);
  const deletedDeviceIds: string[] = [];
  for (const item of matched) {
    try {
      await deleteDoc(item.ref);
      deletedDeviceIds.push(item.id);
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, `lock_devices/${item.id}`);
    }
  }
  return deletedDeviceIds;
}

export async function adminRemoveLockUser(usernameRaw: string): Promise<{
  allowedUsers: string[];
  deletedDeviceIds: string[];
}> {
  if (!isFirebaseAdminSignedIn() || !auth.currentUser) {
    throw new Error(`Hubungkan akun Google admin (${FIREBASE_ADMIN_EMAIL}) terlebih dahulu.`);
  }
  const uname = usernameRaw.trim().toLowerCase();
  if (!USERNAME_PATTERN.test(uname)) {
    throw new Error('Format username tidak valid.');
  }
  if (uname === OWNER_MIG_USER) {
    throw new Error('Akun owner (gan) tidak dapat dihapus.');
  }
  const uid = auth.currentUser.uid;
  const cfg = await fetchGlobalLockConfig(true);
  const nextAllowed = Array.from(
    new Set(
      cfg.allowedUsers
        .map((u) => u.trim().toLowerCase())
        .filter((u) => u !== uname && USERNAME_PATTERN.test(u))
    )
  );
  if (!nextAllowed.includes(OWNER_MIG_USER)) {
    nextAllowed.push(OWNER_MIG_USER);
  }

  const matchedDevices = await collectDevicesForRemovedUsernames(new Set([uname]));

  const batch = writeBatch(db);
  batch.delete(doc(db, 'lock_users', uname));

  const cfgRef = doc(db, 'lock_config', 'global');
  const cfgPayload = {
    allowedUsers: nextAllowed,
    deviceLockEnabled: cfg.deviceLockEnabled,
    updatedAt: serverTimestamp(),
    updatedByUid: uid,
  };
  if (cfg.initialized) {
    batch.update(cfgRef, cfgPayload);
  } else {
    batch.set(cfgRef, cfgPayload);
  }

  for (const dev of matchedDevices) {
    batch.delete(dev.ref);
  }

  try {
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `lock_users/${uname}`);
  }

  syncCachedAllowedUsers(nextAllowed);
  return {
    allowedUsers: nextAllowed,
    deletedDeviceIds: matchedDevices.map((d) => d.id),
  };
}

export async function adminApplyUserList(targetUsersRaw: readonly string[]): Promise<{
  allowedUsers: string[];
  removedUsers: string[];
  deletedDeviceIds: string[];
}> {
  if (!isFirebaseAdminSignedIn() || !auth.currentUser) {
    throw new Error(`Hubungkan akun Google admin (${FIREBASE_ADMIN_EMAIL}) terlebih dahulu.`);
  }
  const uid = auth.currentUser.uid;
  const cleanTarget: string[] = [];
  for (const raw of targetUsersRaw) {
    const norm = raw.trim().toLowerCase();
    if (USERNAME_PATTERN.test(norm) && !cleanTarget.includes(norm)) {
      cleanTarget.push(norm);
    }
  }
  if (!cleanTarget.includes(OWNER_MIG_USER)) {
    cleanTarget.push(OWNER_MIG_USER);
  }

  const cfg = await fetchGlobalLockConfig(true);
  let existingUserDocs;
  try {
    existingUserDocs = await getDocs(query(collection(db, 'lock_users'), limit(100)));
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, 'lock_users');
  }

  const existingMap = new Map<string, boolean>();
  for (const d of existingUserDocs.docs) {
    const data = d.data() as { username?: string; enabled?: boolean };
    const uname = (data.username || d.id).trim().toLowerCase();
    existingMap.set(uname, data.enabled === true);
  }

  for (const uname of cleanTarget) {
    if (!existingMap.has(uname)) {
      try {
        await setDoc(doc(db, 'lock_users', uname), {
          username: uname,
          enabled: true,
          bypassDeviceLock: false,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
          updatedByUid: uid,
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, `lock_users/${uname}`);
      }
    } else if (!existingMap.get(uname)) {
      try {
        await updateDoc(doc(db, 'lock_users', uname), {
          enabled: true,
          updatedAt: serverTimestamp(),
          updatedByUid: uid,
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `lock_users/${uname}`);
      }
    }
  }

  const targetSet = new Set(cleanTarget);
  const removedUsers: string[] = [];
  for (const existingName of existingMap.keys()) {
    if (!targetSet.has(existingName) && existingName !== OWNER_MIG_USER) {
      try {
        await deleteDoc(doc(db, 'lock_users', existingName));
        removedUsers.push(existingName);
      } catch (err) {
        handleFirestoreError(err, OperationType.DELETE, `lock_users/${existingName}`);
      }
    }
  }
  for (const prevAllowed of cfg.allowedUsers) {
    if (!targetSet.has(prevAllowed) && prevAllowed !== OWNER_MIG_USER && !removedUsers.includes(prevAllowed)) {
      removedUsers.push(prevAllowed);
    }
  }

  try {
    await setDoc(doc(db, 'lock_config', 'global'), {
      allowedUsers: cleanTarget,
      deviceLockEnabled: cfg.deviceLockEnabled,
      updatedAt: serverTimestamp(),
      updatedByUid: uid,
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, 'lock_config/global');
  }

  const deletedDeviceIds = await deleteDevicesForRemovedUsernames(new Set(removedUsers));
  syncCachedAllowedUsers(cleanTarget);
  return { allowedUsers: cleanTarget, removedUsers, deletedDeviceIds };
}

export async function adminApproveDevice(
  deviceIdRaw: string,
  labelRaw: string,
  platform: ClientPlatform,
  requestedUsernameRaw: string,
  boundUsernameRaw: string
): Promise<void> {
  if (!isFirebaseAdminSignedIn() || !auth.currentUser) {
    throw new Error(`Hubungkan akun Google admin (${FIREBASE_ADMIN_EMAIL}) terlebih dahulu.`);
  }
  const deviceId = deviceIdRaw.trim().toLowerCase();
  if (!DEVICE_ID_PATTERN.test(deviceId)) {
    throw new Error('Format Device ID tidak valid (8-64 karakter huruf kecil, angka, _ atau -).');
  }
  const reqUser = USERNAME_PATTERN.test(requestedUsernameRaw.trim().toLowerCase())
    ? requestedUsernameRaw.trim().toLowerCase()
    : OWNER_MIG_USER;
  const boundUser = boundUsernameRaw.trim().toLowerCase();
  if (boundUser && !USERNAME_PATTERN.test(boundUser)) {
    throw new Error('Username tujuan lock device tidak valid.');
  }
  const cleanLabel = (labelRaw.trim() || 'MigSock Device').slice(0, 120);
  const uid = auth.currentUser.uid;
  const ref = doc(db, 'lock_devices', deviceId);
  const existing = await fetchCloudLockDevice(deviceId);

  if (existing) {
    try {
      await updateDoc(ref, {
        label: cleanLabel,
        platform,
        requestedUsername: reqUser,
        boundUsername: boundUser,
        status: 'approved',
        updatedAt: serverTimestamp(),
        approvedByUid: uid,
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `lock_devices/${deviceId}`);
    }
  } else {
    try {
      await setDoc(ref, {
        deviceId,
        label: cleanLabel,
        platform,
        requestedUsername: reqUser,
        boundUsername: boundUser,
        status: 'approved',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
        approvedByUid: uid,
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `lock_devices/${deviceId}`);
    }
  }
}

export async function adminSetDeviceStatus(
  deviceIdRaw: string,
  status: DeviceLockStatus,
  boundUsernameRaw?: string
): Promise<void> {
  if (!isFirebaseAdminSignedIn() || !auth.currentUser) {
    throw new Error(`Hubungkan akun Google admin (${FIREBASE_ADMIN_EMAIL}) terlebih dahulu.`);
  }
  const deviceId = deviceIdRaw.trim().toLowerCase();
  const existing = await fetchCloudLockDevice(deviceId);
  if (!existing) {
    throw new Error('Perangkat tidak ditemukan.');
  }
  const boundUser =
    boundUsernameRaw !== undefined
      ? boundUsernameRaw.trim().toLowerCase()
      : existing.boundUsername;
  if (boundUser && !USERNAME_PATTERN.test(boundUser)) {
    throw new Error('Format username lock tidak valid.');
  }
  try {
    await updateDoc(doc(db, 'lock_devices', deviceId), {
      status,
      boundUsername: boundUser,
      updatedAt: serverTimestamp(),
      approvedByUid: auth.currentUser.uid,
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `lock_devices/${deviceId}`);
  }
}

export async function adminDeleteDevice(deviceIdRaw: string): Promise<void> {
  if (!isFirebaseAdminSignedIn()) {
    throw new Error(`Hubungkan akun Google admin (${FIREBASE_ADMIN_EMAIL}) terlebih dahulu.`);
  }
  const deviceId = deviceIdRaw.trim().toLowerCase();
  try {
    await deleteDoc(doc(db, 'lock_devices', deviceId));
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `lock_devices/${deviceId}`);
  }
}
