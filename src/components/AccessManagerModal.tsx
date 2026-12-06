import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  X,
  Shield,
  Check,
  Ban,
  Loader2,
  UserPlus,
  Trash2,
  Smartphone,
  Users,
  LogIn,
  LogOut,
  CheckCircle2,
  RefreshCw,
  AlertTriangle,
  Copy,
} from 'lucide-react';
import { onAuthStateChanged, type User as FirebaseUser } from 'firebase/auth';
import type { AllowedAuthUser, ManagedUserAccessRow } from '../types';
import type { UiThemeTokens } from '../lib/themes';
import { apiRequest } from '../lib/api';
import { auth, FIREBASE_ADMIN_EMAIL } from '../lib/firebase';
import { getClientDeviceIdentity } from '../lib/deviceIdentity';
import {
  adminAddLockUser,
  adminApplyUserList,
  adminApproveDevice,
  adminDeleteDevice,
  adminFetchAllLockData,
  adminRemoveLockUser,
  adminSetDeviceLockEnabled,
  adminSetDeviceStatus,
  adminUpdateLockUser,
  DEFAULT_LOCK_USERS,
  ensureCloudLockSeeded,
  isFirebaseAdminSignedIn,
  OWNER_MIG_USER,
  signInFirebaseAdmin,
  signOutFirebaseAdmin,
  syncCachedAllowedUsers,
  type CloudLockDeviceRecord,
  type CloudLockUserRecord,
} from '../lib/lockService';

interface AccessManagerModalProps {
  open: boolean;
  onClose: () => void;
  theme: UiThemeTokens;
  hasAppSession?: boolean;
  fallbackAllowedUsers?: AllowedAuthUser[];
  onAllowlistChanged: (allowedUsers: AllowedAuthUser[]) => void;
  onNotify: (type: 'success' | 'error', message: string) => void;
}

type ModalTab = 'users' | 'devices';

export const AccessManagerModal: React.FC<AccessManagerModalProps> = ({
  open,
  onClose,
  theme,
  hasAppSession = true,
  fallbackAllowedUsers,
  onAllowlistChanged,
  onNotify,
}) => {
  const currentDevice = useMemo(() => getClientDeviceIdentity(), []);
  const [activeTab, setActiveTab] = useState<ModalTab>('users');

  const [fbUser, setFbUser] = useState<FirebaseUser | null>(() => auth.currentUser);
  const [fbAuthLoading, setFbAuthLoading] = useState(false);

  const [localUsers, setLocalUsers] = useState<ManagedUserAccessRow[]>([]);
  const [cloudUsers, setCloudUsers] = useState<CloudLockUserRecord[]>([]);
  const [cloudDevices, setCloudDevices] = useState<CloudLockDeviceRecord[]>([]);
  const [deviceLockEnabled, setDeviceLockEnabled] = useState(true);

  const [newUsername, setNewUsername] = useState('');
  const [manualDeviceId, setManualDeviceId] = useState('');
  const [manualDeviceLabel, setManualDeviceLabel] = useState('');
  const [manualDeviceUser, setManualDeviceUser] = useState('');
  const [deviceBoundDrafts, setDeviceBoundDrafts] = useState<Record<string, string>>({});

  const [loading, setLoading] = useState(false);
  const [adding, setAdding] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [cloudError, setCloudError] = useState<string | null>(null);
  const [copiedHost, setCopiedHost] = useState(false);

  const onAllowlistChangedRef = useRef(onAllowlistChanged);
  const onNotifyRef = useRef(onNotify);
  useEffect(() => {
    onAllowlistChangedRef.current = onAllowlistChanged;
  }, [onAllowlistChanged]);
  useEffect(() => {
    onNotifyRef.current = onNotify;
  }, [onNotify]);

  const adminConnected = isFirebaseAdminSignedIn();

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (user) => {
      setFbUser(user);
    });
    return unsub;
  }, []);

  const loadInFlightRef = useRef<Promise<void> | null>(null);

  const loadAllData = useCallback(async () => {
    if (loadInFlightRef.current) {
      return loadInFlightRef.current;
    }

    const promise = (async () => {
      setLoading(true);
      try {
        let fallbackNames: string[] =
          fallbackAllowedUsers && fallbackAllowedUsers.length > 0
            ? [...fallbackAllowedUsers]
            : [...DEFAULT_LOCK_USERS];

        if (hasAppSession) {
          try {
            const localRes = await apiRequest<{ ok: boolean; users: ManagedUserAccessRow[] }>(
              '/api/auth/users',
              'GET'
            );
            setLocalUsers(localRes.users);
            if (localRes.users.length > 0) {
              fallbackNames = localRes.users.map((u) => u.username);
            }
          } catch {
            // Fall back to provided allowlist if local session isn't active yet
            setLocalUsers(
              fallbackNames.map((uname) => ({
                username: uname,
                isOwner: uname === OWNER_MIG_USER,
                enabled: true,
                activeSessions: 0,
              }))
            );
          }
        } else {
          setLocalUsers(
            fallbackNames.map((uname) => ({
              username: uname,
              isOwner: uname === OWNER_MIG_USER,
              enabled: true,
              activeSessions: 0,
            }))
          );
        }

        if (isFirebaseAdminSignedIn()) {
          await ensureCloudLockSeeded(
            fallbackNames.length > 0 ? fallbackNames : [...DEFAULT_LOCK_USERS],
            currentDevice
          );
          const cloud = await adminFetchAllLockData();
          setDeviceLockEnabled(cloud.config.deviceLockEnabled);
          setCloudUsers(cloud.users);
          setCloudDevices(cloud.devices);
          setDeviceBoundDrafts((prev) => {
            let changed = false;
            const next = { ...prev };
            for (const d of cloud.devices) {
              if (next[d.deviceId] === undefined) {
                next[d.deviceId] = d.status === 'pending' ? d.requestedUsername : d.boundUsername;
                changed = true;
              }
            }
            return changed ? next : prev;
          });
          setCloudError(null);
          syncCachedAllowedUsers(cloud.config.allowedUsers);
          onAllowlistChangedRef.current(cloud.config.allowedUsers);
          if (hasAppSession) {
            try {
              const syncRes = await apiRequest<{
                ok: boolean;
                users: ManagedUserAccessRow[];
              }>('/api/auth/users/sync', 'POST', { users: cloud.config.allowedUsers });
              setLocalUsers(syncRes.users);
            } catch {
              // ignore transient local sync mismatch
            }
          }
        }
      } catch (err) {
        const msg = (err as Error).message;
        setCloudError(msg);
        onNotifyRef.current('error', msg);
      } finally {
        setLoading(false);
        loadInFlightRef.current = null;
      }
    })();

    loadInFlightRef.current = promise;
    return promise;
  }, [currentDevice, hasAppSession, fallbackAllowedUsers]);

  useEffect(() => {
    if (!open) return;
    void loadAllData();
  }, [open, fbUser?.uid, loadAllData]);

  if (!open) return null;

  const effectiveUsernames =
    adminConnected && cloudUsers.length > 0
      ? cloudUsers.map((u) => u.username)
      : localUsers.map((u) => u.username);

  const pendingDevicesCount = cloudDevices.filter((d) => d.status === 'pending').length;
  const currentDeviceRecord = cloudDevices.find((d) => d.deviceId === currentDevice.deviceId);

  async function handleConnectGoogleAdmin() {
    setFbAuthLoading(true);
    setCloudError(null);
    try {
      await signInFirebaseAdmin();
      onNotify('success', `Terhubung sebagai Admin Cloud Lock (${FIREBASE_ADMIN_EMAIL}).`);
      await loadAllData();
    } catch (err) {
      const msg = (err as Error).message;
      setCloudError(msg);
      onNotify('error', msg);
    } finally {
      setFbAuthLoading(false);
    }
  }

  async function handleDisconnectGoogleAdmin() {
    await signOutFirebaseAdmin();
    onNotify('success', 'Sesi Admin Google diputus.');
  }

  async function handleToggleGlobalDeviceLock() {
    if (!adminConnected) return;
    setBusyKey('global-device-lock');
    try {
      const next = !deviceLockEnabled;
      await adminSetDeviceLockEnabled(next);
      setDeviceLockEnabled(next);
      onNotify('success', `Device Lock global ${next ? 'DIAKTIFKAN' : 'DINONAKTIFKAN'}.`);
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusyKey(null);
    }
  }

  const anyUserActionBusy = adding || busyKey !== null;

  async function ensureCloudAdminForSync(): Promise<boolean> {
    if (!isFirebaseAdminSignedIn()) {
      await signInFirebaseAdmin();
    }
    const fallbackNames = localUsers.map((u) => u.username);
    await ensureCloudLockSeeded(
      fallbackNames.length > 0 ? fallbackNames : [...DEFAULT_LOCK_USERS],
      currentDevice
    );
    return isFirebaseAdminSignedIn();
  }

  async function handleAddUser(e: React.FormEvent) {
    e.preventDefault();
    if (anyUserActionBusy) return;
    const clean = newUsername.trim().toLowerCase();
    if (!clean) return;
    setAdding(true);
    setCloudError(null);
    try {
      await ensureCloudAdminForSync();
      const nextAllowed = await adminAddLockUser(clean);
      syncCachedAllowedUsers(nextAllowed);
      onAllowlistChanged(nextAllowed);
      if (hasAppSession) {
        try {
          const res = await apiRequest<{
            ok: boolean;
            users: ManagedUserAccessRow[];
            allowedUsers: AllowedAuthUser[];
          }>('/api/auth/users/sync', 'POST', { users: nextAllowed });
          setLocalUsers(res.users);
        } catch {
          // Ignore transient local sync error
        }
      }
      setNewUsername('');
      onNotify(
        'success',
        `Username "${clean}" ditambahkan & langsung tersinkron ke database (tanpa update APK).`
      );
      await loadAllData();
    } catch (err) {
      const msg = (err as Error).message;
      setCloudError(msg);
      onNotify('error', msg);
    } finally {
      setAdding(false);
    }
  }

  async function handleToggleUserEnabled(username: string, currentEnabled: boolean) {
    if (anyUserActionBusy) return;
    setBusyKey(`user:${username}`);
    setCloudError(null);
    try {
      await ensureCloudAdminForSync();
      await adminUpdateLockUser(username, { enabled: !currentEnabled });
      if (hasAppSession) {
        try {
          const res = await apiRequest<{
            ok: boolean;
            users: ManagedUserAccessRow[];
            allowedUsers: AllowedAuthUser[];
          }>('/api/auth/users/update', 'POST', {
            username,
            enabled: !currentEnabled,
          });
          setLocalUsers(res.users);
        } catch {
          // Ignore if user only exists in cloud
        }
      }
      onNotify('success', `Akses "${username}" ${!currentEnabled ? 'diaktifkan' : 'diblokir'}.`);
      await loadAllData();
    } catch (err) {
      const msg = (err as Error).message;
      setCloudError(msg);
      onNotify('error', msg);
    } finally {
      setBusyKey(null);
    }
  }

  async function handleToggleUserBypassDevice(username: string, currentBypass: boolean) {
    if (!adminConnected || anyUserActionBusy) return;
    setBusyKey(`bypass:${username}`);
    setCloudError(null);
    try {
      await adminUpdateLockUser(username, { bypassDeviceLock: !currentBypass });
      onNotify(
        'success',
        `"${username}" ${!currentBypass ? 'bebas dari Device Lock' : 'wajib lolos Device Lock'}.`
      );
      await loadAllData();
    } catch (err) {
      const msg = (err as Error).message;
      setCloudError(msg);
      onNotify('error', msg);
    } finally {
      setBusyKey(null);
    }
  }

  async function handleRemoveUser(username: string) {
    if (anyUserActionBusy) return;
    setBusyKey(`del:${username}`);
    setCloudError(null);
    try {
      await ensureCloudAdminForSync();
      const { allowedUsers: nextAllowed, deletedDeviceIds } = await adminRemoveLockUser(username);
      syncCachedAllowedUsers(nextAllowed);
      onAllowlistChanged(nextAllowed);
      if (deletedDeviceIds.length > 0) {
        setDeviceBoundDrafts((prev) => {
          const next = { ...prev };
          for (const id of deletedDeviceIds) {
            delete next[id];
          }
          return next;
        });
      }
      if (hasAppSession) {
        try {
          const res = await apiRequest<{
            ok: boolean;
            users: ManagedUserAccessRow[];
            allowedUsers: AllowedAuthUser[];
          }>('/api/auth/users/sync', 'POST', { users: nextAllowed });
          setLocalUsers(res.users);
        } catch {
          // Ignore transient local sync error
        }
      }
      onNotify(
        'success',
        deletedDeviceIds.length > 0
          ? `Username "${username}" & ${deletedDeviceIds.length} lock device terkait dihapus. Perangkat tersebut kini dapat dilock ulang dengan username lain.`
          : `Username "${username}" dihapus dari daftar lock.`
      );
      await loadAllData();
    } catch (err) {
      const msg = (err as Error).message;
      setCloudError(msg);
      onNotify('error', msg);
    } finally {
      setBusyKey(null);
    }
  }

  async function handleApplyDefaultList() {
    if (anyUserActionBusy) return;
    setBusyKey('apply-default-list');
    setCloudError(null);
    try {
      await ensureCloudAdminForSync();
      const res = await adminApplyUserList(DEFAULT_LOCK_USERS);
      syncCachedAllowedUsers(res.allowedUsers);
      onAllowlistChanged(res.allowedUsers);
      if (hasAppSession) {
        try {
          const syncRes = await apiRequest<{
            ok: boolean;
            users: ManagedUserAccessRow[];
          }>('/api/auth/users/sync', 'POST', { users: res.allowedUsers });
          setLocalUsers(syncRes.users);
        } catch {
          // Ignore transient local sync error
        }
      }
      if (res.deletedDeviceIds.length > 0) {
        setDeviceBoundDrafts((prev) => {
          const next = { ...prev };
          for (const id of res.deletedDeviceIds) {
            delete next[id];
          }
          return next;
        });
      }
      onNotify(
        'success',
        `Locked list disinkronkan ke: ${res.allowedUsers.join(', ')}${
          res.deletedDeviceIds.length > 0
            ? ` (${res.deletedDeviceIds.length} lock device lama ikut dihapus)`
            : ''
        }.`
      );
      await loadAllData();
    } catch (err) {
      const msg = (err as Error).message;
      setCloudError(msg);
      onNotify('error', msg);
    } finally {
      setBusyKey(null);
    }
  }

  async function handleApproveCurrentDevice() {
    if (!adminConnected) return;
    setBusyKey('approve-self');
    try {
      await adminApproveDevice(
        currentDevice.deviceId,
        currentDevice.label,
        currentDevice.platform,
        OWNER_MIG_USER,
        OWNER_MIG_USER
      );
      onNotify('success', `Perangkat ini (${currentDevice.deviceId}) disetujui.`);
      await loadAllData();
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusyKey(null);
    }
  }

  async function handleManualAddDevice(e: React.FormEvent) {
    e.preventDefault();
    if (!adminConnected || !manualDeviceId.trim()) return;
    setBusyKey('manual-dev');
    try {
      const cleanId = manualDeviceId.trim().toLowerCase();
      const platform = cleanId.startsWith('apk-') ? 'android-apk' : 'web';
      const bound = manualDeviceUser.trim().toLowerCase();
      await adminApproveDevice(
        cleanId,
        manualDeviceLabel.trim() || (platform === 'android-apk' ? 'Android APK' : 'Web Device'),
        platform,
        bound || OWNER_MIG_USER,
        bound
      );
      setManualDeviceId('');
      setManualDeviceLabel('');
      setManualDeviceUser('');
      onNotify('success', `Perangkat "${cleanId}" ditambahkan & disetujui.`);
      await loadAllData();
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusyKey(null);
    }
  }

  async function handleApproveDeviceRow(dev: CloudLockDeviceRecord) {
    if (!adminConnected) return;
    setBusyKey(`dev:${dev.deviceId}`);
    try {
      const bound = (deviceBoundDrafts[dev.deviceId] ?? dev.requestedUsername ?? '').trim().toLowerCase();
      await adminSetDeviceStatus(dev.deviceId, 'approved', bound);
      onNotify(
        'success',
        `Perangkat "${dev.deviceId}" disetujui (${bound ? `khusus @${bound}` : 'semua user aktif'}).`
      );
      await loadAllData();
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusyKey(null);
    }
  }

  async function handleBlockDeviceRow(dev: CloudLockDeviceRecord) {
    if (!adminConnected) return;
    setBusyKey(`dev:${dev.deviceId}`);
    try {
      await adminSetDeviceStatus(dev.deviceId, 'blocked');
      onNotify('success', `Perangkat "${dev.deviceId}" diblokir.`);
      await loadAllData();
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusyKey(null);
    }
  }

  async function handleDeleteDeviceRow(dev: CloudLockDeviceRecord) {
    if (!adminConnected) return;
    setBusyKey(`dev:${dev.deviceId}`);
    try {
      await adminDeleteDevice(dev.deviceId);
      onNotify('success', `Perangkat "${dev.deviceId}" dihapus.`);
      await loadAllData();
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusyKey(null);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-3 sm:p-4 backdrop-blur-xs">
      <div
        className={`flex max-h-[92vh] w-full max-w-lg flex-col rounded-2xl border shadow-2xl overflow-hidden ${theme.cardBg} ${theme.cardBorder}`}
      >
        <div className={`flex shrink-0 items-center justify-between border-b px-5 py-4 ${theme.cardBorder}`}>
          <div className="flex items-center gap-2">
            <Shield className="h-4 w-4 text-[#D6F943]" />
            <h2 className="text-sm font-extrabold tracking-wider uppercase">
              Kelola Lock Akses &amp; Perangkat (gan)
            </h2>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => void loadAllData()}
              disabled={loading}
              className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white"
              title="Refresh data lock"
            >
              <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white"
              aria-label="Tutup kontrol akses"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-3.5">
          {/* Cloud Lock Sync Admin Banner */}
          <div
            className={`rounded-xl border p-3 space-y-2 ${
              adminConnected
                ? 'border-emerald-500/35 bg-emerald-950/25'
                : 'border-amber-500/40 bg-amber-950/25'
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-[11px] font-extrabold uppercase tracking-wider">
                  {adminConnected ? (
                    <>
                      <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
                      <span className="text-emerald-300 truncate">
                        Cloud Lock Sync Aktif ({fbUser?.email})
                      </span>
                    </>
                  ) : (
                    <>
                      <Shield className="h-3.5 w-3.5 text-amber-400 shrink-0" />
                      <span className="text-amber-200">
                        Hubungkan Admin Google untuk Sync ke Semua APK
                      </span>
                    </>
                  )}
                </div>
                {!adminConnected && (
                  <p className="mt-0.5 text-[10px] text-amber-200/80">
                    Login Google ({FIREBASE_ADMIN_EMAIL}) diperlukan agar persetujuan Username &amp;
                    Device HP berlaku di semua APK localhost.
                  </p>
                )}
              </div>

              {adminConnected ? (
                <button
                  type="button"
                  onClick={() => void handleDisconnectGoogleAdmin()}
                  className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[10px] font-bold uppercase shrink-0 ${theme.darkBtn}`}
                >
                  <LogOut className="h-3 w-3" />
                  <span>Putus</span>
                </button>
              ) : (
                <button
                  type="button"
                  disabled={fbAuthLoading}
                  onClick={() => void handleConnectGoogleAdmin()}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[10px] font-extrabold uppercase shrink-0 ${theme.limeBtn}`}
                >
                  {fbAuthLoading ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <LogIn className="h-3 w-3" />
                  )}
                  <span>Hubungkan</span>
                </button>
              )}
            </div>

            {cloudError && (
              <div className="rounded-xl border border-rose-500/45 bg-rose-950/45 px-3 py-2 text-[11px] text-rose-200 space-y-1.5">
                <div className="flex items-start gap-2">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
                  <span className="break-words leading-relaxed">{cloudError}</span>
                </div>
                {cloudError.includes('Authorized domains') && typeof window !== 'undefined' && (
                  <div className="flex items-center justify-between gap-2 rounded-lg border border-rose-500/30 bg-black/30 px-2.5 py-1.5">
                    <code className="truncate font-mono text-[10px] text-rose-100">
                      {window.location.hostname}
                    </code>
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard.writeText(window.location.hostname);
                        setCopiedHost(true);
                        setTimeout(() => setCopiedHost(false), 1800);
                      }}
                      className="inline-flex items-center gap-1 rounded bg-rose-500/25 px-2 py-0.5 text-[10px] font-bold text-rose-100 hover:bg-rose-500/40 shrink-0"
                    >
                      {copiedHost ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                      <span>{copiedHost ? 'Disalin' : 'Salin Domain'}</span>
                    </button>
                  </div>
                )}
              </div>
            )}

            {adminConnected && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-emerald-500/20 pt-2">
                <button
                  type="button"
                  disabled={busyKey === 'global-device-lock'}
                  onClick={() => void handleToggleGlobalDeviceLock()}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[10px] font-bold uppercase ${
                    deviceLockEnabled ? theme.emeraldBtn : theme.coralBtn
                  }`}
                >
                  <Smartphone className="h-3 w-3" />
                  <span>Device Lock: {deviceLockEnabled ? 'AKTIF' : 'NONAKTIF'}</span>
                </button>

                {(!currentDeviceRecord || currentDeviceRecord.status !== 'approved') && (
                  <button
                    type="button"
                    disabled={busyKey === 'approve-self'}
                    onClick={() => void handleApproveCurrentDevice()}
                    className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[10px] font-bold uppercase ${theme.limeBtn}`}
                  >
                    <Check className="h-3 w-3" />
                    <span>Setujui Perangkat Ini</span>
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Tabs: USERNAME LOCK | DEVICE LOCK */}
          <div className={`grid grid-cols-2 gap-1.5 rounded-xl border p-1 ${theme.tabBarBg}`}>
            <button
              type="button"
              onClick={() => setActiveTab('users')}
              className={`flex items-center justify-center gap-1.5 rounded-lg py-2 text-[11px] font-extrabold uppercase tracking-wider transition-all ${
                activeTab === 'users' ? theme.limeBtn : theme.tabInactive
              }`}
            >
              <Users className="h-3.5 w-3.5" />
              <span>USERNAME LOCK ({effectiveUsernames.length})</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('devices')}
              className={`flex items-center justify-center gap-1.5 rounded-lg py-2 text-[11px] font-extrabold uppercase tracking-wider transition-all ${
                activeTab === 'devices' ? theme.limeBtn : theme.tabInactive
              }`}
            >
              <Smartphone className="h-3.5 w-3.5" />
              <span>
                DEVICE LOCK ({cloudDevices.length}
                {pendingDevicesCount > 0 ? ` · ${pendingDevicesCount} BARU` : ''})
              </span>
            </button>
          </div>

          {activeTab === 'users' ? (
            <div className="space-y-3">
              <form onSubmit={handleAddUser} className="flex items-center gap-2">
                <input
                  type="text"
                  value={newUsername}
                  onChange={(e) => setNewUsername(e.target.value)}
                  placeholder="Tambah username MIG33 baru..."
                  className={`min-w-0 flex-1 rounded-xl border px-3 py-2 text-xs font-mono focus:outline-none focus:border-sky-500 ${theme.inputBg} ${theme.inputBorder}`}
                />
                <button
                  type="submit"
                  disabled={anyUserActionBusy || !newUsername.trim()}
                  className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-[11px] font-extrabold uppercase tracking-wider shrink-0 disabled:opacity-45 ${theme.limeBtn}`}
                >
                  {adding ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <UserPlus className="h-3.5 w-3.5" />
                  )}
                  <span>TAMBAH</span>
                </button>
              </form>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <p
                  className={`text-[10px] font-medium flex-1 min-w-[200px] ${
                    adminConnected ? 'text-emerald-300/90' : 'text-amber-300/90'
                  }`}
                >
                  {adminConnected
                    ? 'Sinkronisasi Database Aktif: tambah/hapus username langsung sync ke semua web & APK tanpa update APK. Hapus username otomatis menghapus lock device terkait.'
                    : 'Klik TAMBAH / Hapus akan menghubungkan Admin Google agar langsung tersinkron ke database & semua APK tanpa update APK.'}
                </p>
                <button
                  type="button"
                  disabled={anyUserActionBusy}
                  onClick={() => void handleApplyDefaultList()}
                  title="Sinkronkan daftar lock menjadi: janda, cunong, ciu, gan, socket, arya, din"
                  className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[10px] font-bold uppercase shrink-0 disabled:opacity-45 ${theme.darkBtn}`}
                >
                  {busyKey === 'apply-default-list' ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <RefreshCw className="h-3 w-3 text-[#D6F943]" />
                  )}
                  <span>Sync Default (7)</span>
                </button>
              </div>

              <div className="max-h-[45vh] overflow-y-auto space-y-2 pr-0.5">
                {loading ? (
                  <div className="flex items-center justify-center py-8 text-xs text-slate-400 gap-2">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    <span>Memuat daftar izin...</span>
                  </div>
                ) : adminConnected && cloudUsers.length > 0 ? (
                  cloudUsers.map((row) => {
                    const isOwnerRow = row.username === OWNER_MIG_USER;
                    return (
                      <div
                        key={row.username}
                        className={`flex items-center justify-between gap-2 rounded-xl border px-3.5 py-2.5 ${theme.inputBg} ${theme.cardBorder}`}
                      >
                        <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                          <span className="truncate font-mono text-sm font-bold">{row.username}</span>
                          {isOwnerRow && (
                            <span className="rounded-md bg-sky-500/20 px-2 py-0.5 text-[10px] font-bold uppercase text-sky-300 shrink-0">
                              ADMIN
                            </span>
                          )}
                          <span
                            className={`rounded-md px-2 py-0.5 text-[10px] font-bold uppercase shrink-0 ${
                              row.enabled
                                ? 'bg-emerald-500/20 text-emerald-300'
                                : 'bg-rose-500/20 text-rose-300'
                            }`}
                          >
                            {row.enabled ? 'AKTIF' : 'BLOKIR'}
                          </span>
                          {row.bypassDeviceLock && (
                            <span className="rounded-md bg-amber-500/20 px-1.5 py-0.5 text-[9px] font-bold uppercase text-amber-300 shrink-0">
                              BEBAS HP
                            </span>
                          )}
                        </div>

                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            disabled={anyUserActionBusy}
                            onClick={() =>
                              void handleToggleUserBypassDevice(row.username, row.bypassDeviceLock)
                            }
                            title="Izinkan login dari perangkat mana saja tanpa approval HP"
                            className={`rounded-lg px-2 py-1 text-[9px] font-bold uppercase disabled:opacity-45 ${theme.darkBtn}`}
                          >
                            {row.bypassDeviceLock ? 'Wajib HP' : 'Bebas HP'}
                          </button>

                          {!isOwnerRow && (
                            <>
                              <button
                                type="button"
                                disabled={anyUserActionBusy}
                                onClick={() => void handleToggleUserEnabled(row.username, row.enabled)}
                                className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[10px] font-bold uppercase disabled:opacity-45 ${
                                  row.enabled ? theme.coralBtn : theme.emeraldBtn
                                }`}
                              >
                                {row.enabled ? (
                                  <Ban className="h-3 w-3" />
                                ) : (
                                  <Check className="h-3 w-3" />
                                )}
                                <span>{row.enabled ? 'Blokir' : 'Izinkan'}</span>
                              </button>
                              <button
                                type="button"
                                disabled={anyUserActionBusy}
                                onClick={() => void handleRemoveUser(row.username)}
                                title={`Hapus ${row.username}`}
                                className={`inline-flex items-center justify-center rounded-lg p-1.5 disabled:opacity-45 ${theme.darkBtn}`}
                              >
                                <Trash2 className="h-3.5 w-3.5 text-rose-400" />
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                    );
                  })
                ) : (
                  localUsers.map((row) => (
                    <div
                      key={row.username}
                      className={`flex items-center justify-between gap-2 rounded-xl border px-3.5 py-2.5 ${theme.inputBg} ${theme.cardBorder}`}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="truncate font-mono text-sm font-bold">{row.username}</span>
                        {row.isOwner && (
                          <span className="rounded-md bg-sky-500/20 px-2 py-0.5 text-[10px] font-bold uppercase text-sky-300 shrink-0">
                            ADMIN
                          </span>
                        )}
                        <span
                          className={`rounded-md px-2 py-0.5 text-[10px] font-bold uppercase shrink-0 ${
                            row.enabled
                              ? 'bg-emerald-500/20 text-emerald-300'
                              : 'bg-rose-500/20 text-rose-300'
                          }`}
                        >
                          {row.enabled ? 'AKTIF' : 'BLOKIR'}
                        </span>
                      </div>

                      {!row.isOwner && (
                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            disabled={anyUserActionBusy}
                            onClick={() => void handleToggleUserEnabled(row.username, row.enabled)}
                            className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[10px] font-bold uppercase disabled:opacity-45 ${
                              row.enabled ? theme.coralBtn : theme.emeraldBtn
                            }`}
                          >
                            {row.enabled ? <Ban className="h-3 w-3" /> : <Check className="h-3 w-3" />}
                            <span>{row.enabled ? 'Blokir' : 'Izinkan'}</span>
                          </button>
                          <button
                            type="button"
                            disabled={anyUserActionBusy}
                            onClick={() => void handleRemoveUser(row.username)}
                            title={`Hapus ${row.username}`}
                            className={`inline-flex items-center justify-center rounded-lg p-1.5 disabled:opacity-45 ${theme.darkBtn}`}
                          >
                            <Trash2 className="h-3.5 w-3.5 text-rose-400" />
                          </button>
                        </div>
                      )}
                    </div>
                  ))
                )}
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              {!adminConnected ? (
                <div className="rounded-xl border border-amber-500/35 bg-amber-950/20 p-4 text-center text-xs text-amber-200">
                  Hubungkan akun Admin Google ({FIREBASE_ADMIN_EMAIL}) di atas untuk melihat daftar
                  perangkat HP &amp; menyetujui permintaan masuk.
                </div>
              ) : (
                <>
                  {/* Pre-approve Device Manual Form */}
                  <form onSubmit={handleManualAddDevice} className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    <input
                      type="text"
                      value={manualDeviceId}
                      onChange={(e) => setManualDeviceId(e.target.value)}
                      placeholder="ID Perangkat (apk-...)"
                      className={`rounded-xl border px-2.5 py-2 text-[11px] font-mono focus:outline-none focus:border-sky-500 ${theme.inputBg} ${theme.inputBorder}`}
                    />
                    <input
                      type="text"
                      value={manualDeviceLabel}
                      onChange={(e) => setManualDeviceLabel(e.target.value)}
                      placeholder="Nama HP / Label"
                      className={`rounded-xl border px-2.5 py-2 text-[11px] focus:outline-none focus:border-sky-500 ${theme.inputBg} ${theme.inputBorder}`}
                    />
                    <div className="flex gap-1.5">
                      <select
                        value={manualDeviceUser}
                        onChange={(e) => setManualDeviceUser(e.target.value)}
                        className={`min-w-0 flex-1 rounded-xl border px-2 py-2 text-[11px] font-mono ${theme.inputBg} ${theme.inputBorder}`}
                      >
                        <option value="">Semua User</option>
                        {effectiveUsernames.map((u) => (
                          <option key={u} value={u}>
                            @{u}
                          </option>
                        ))}
                      </select>
                      <button
                        type="submit"
                        disabled={busyKey === 'manual-dev' || !manualDeviceId.trim()}
                        className={`rounded-xl px-3 py-2 text-[10px] font-extrabold uppercase shrink-0 disabled:opacity-45 ${theme.limeBtn}`}
                      >
                        SETUJUI
                      </button>
                    </div>
                  </form>

                  <div className="max-h-[42vh] overflow-y-auto space-y-2 pr-0.5">
                    {cloudDevices.length === 0 ? (
                      <div className={`py-8 text-center text-xs ${theme.textMuted}`}>
                        Belum ada perangkat yang terdaftar.
                      </div>
                    ) : (
                      cloudDevices.map((dev) => {
                        const draftBound =
                          deviceBoundDrafts[dev.deviceId] ??
                          (dev.status === 'pending' ? dev.requestedUsername : dev.boundUsername);
                        const isSelf = dev.deviceId === currentDevice.deviceId;
                        return (
                          <div
                            key={dev.deviceId}
                            className={`rounded-xl border p-3 space-y-2 ${theme.inputBg} ${theme.cardBorder}`}
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0">
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  <span className="font-mono text-xs font-bold break-all">
                                    {dev.deviceId}
                                  </span>
                                  <span className="rounded bg-sky-500/20 px-1.5 py-0.5 text-[9px] font-bold uppercase text-sky-300">
                                    {dev.platform === 'android-apk' ? 'APK' : 'WEB'}
                                  </span>
                                  {isSelf && (
                                    <span className="rounded bg-[#D6F943]/20 px-1.5 py-0.5 text-[9px] font-bold uppercase text-[#D6F943]">
                                      INI HP ANDA
                                    </span>
                                  )}
                                </div>
                                <div className={`mt-0.5 text-[11px] ${theme.textMuted}`}>
                                  {dev.label} · Minta akses: <strong className="font-mono">@{dev.requestedUsername}</strong>
                                  {dev.boundUsername && !effectiveUsernames.includes(dev.boundUsername) && (
                                    <span className="ml-1.5 text-rose-400 font-semibold">
                                      (user @{dev.boundUsername} terhapus)
                                    </span>
                                  )}
                                </div>
                              </div>

                              <span
                                className={`rounded-md px-2 py-0.5 text-[10px] font-bold uppercase shrink-0 ${
                                  dev.status === 'approved'
                                    ? 'bg-emerald-500/20 text-emerald-300'
                                    : dev.status === 'blocked'
                                      ? 'bg-rose-500/20 text-rose-300'
                                      : 'bg-amber-500/20 text-amber-300'
                                }`}
                              >
                                {dev.status === 'approved'
                                  ? 'DISETUJUI'
                                  : dev.status === 'blocked'
                                    ? 'BLOKIR'
                                    : 'PENDING'}
                              </span>
                            </div>

                            <div className="flex flex-wrap items-center gap-2">
                              <select
                                value={draftBound}
                                onChange={(e) =>
                                  setDeviceBoundDrafts((prev) => ({
                                    ...prev,
                                    [dev.deviceId]: e.target.value,
                                  }))
                                }
                                className={`min-w-0 flex-1 rounded-lg border px-2 py-1.5 text-[11px] font-mono ${theme.cardBg} ${theme.inputBorder}`}
                              >
                                <option value="">Semua Username Aktif</option>
                                {effectiveUsernames.map((u) => (
                                  <option key={u} value={u}>
                                    Kunci ke @{u}
                                  </option>
                                ))}
                              </select>

                              <button
                                type="button"
                                disabled={busyKey === `dev:${dev.deviceId}`}
                                onClick={() => void handleApproveDeviceRow(dev)}
                                className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[10px] font-bold uppercase ${theme.emeraldBtn}`}
                              >
                                <Check className="h-3 w-3" />
                                <span>{dev.status === 'approved' ? 'Simpan' : 'Setujui'}</span>
                              </button>

                              {dev.status !== 'blocked' && (
                                <button
                                  type="button"
                                  disabled={busyKey === `dev:${dev.deviceId}`}
                                  onClick={() => void handleBlockDeviceRow(dev)}
                                  className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[10px] font-bold uppercase ${theme.coralBtn}`}
                                >
                                  <Ban className="h-3 w-3" />
                                  <span>Blokir</span>
                                </button>
                              )}

                              <button
                                type="button"
                                disabled={busyKey === `dev:${dev.deviceId}`}
                                onClick={() => void handleDeleteDeviceRow(dev)}
                                title={`Hapus ${dev.deviceId}`}
                                className={`inline-flex items-center justify-center rounded-lg p-1.5 ${theme.darkBtn}`}
                              >
                                <Trash2 className="h-3.5 w-3.5 text-rose-400" />
                              </button>
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
