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
  CheckCircle2,
  RefreshCw,
  LogOut,
} from 'lucide-react';
import type {
  AllowedAuthUser,
  ManagedDeviceLockRow,
  ManagedUserAccessRow,
} from '../types';
import type { UiThemeTokens } from '../lib/themes';
import { apiRequest } from '../lib/api';
import { getClientDeviceIdentity } from '../lib/deviceIdentity';
import {
  DEFAULT_LOCK_USERS,
  OWNER_MIG_USER,
  syncCachedAllowedUsers,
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
  onAllowlistChanged,
  onNotify,
}) => {
  const currentDevice = useMemo(() => getClientDeviceIdentity(), []);
  const [activeTab, setActiveTab] = useState<ModalTab>('users');

  const [users, setUsers] = useState<ManagedUserAccessRow[]>([]);
  const [devices, setDevices] = useState<ManagedDeviceLockRow[]>([]);
  const [deviceLockEnabled, setDeviceLockEnabled] = useState(true);

  const [newUsername, setNewUsername] = useState('');
  const [manualDeviceId, setManualDeviceId] = useState('');
  const [manualDeviceLabel, setManualDeviceLabel] = useState('');
  const [manualDeviceUser, setManualDeviceUser] = useState('');
  const [deviceBoundDrafts, setDeviceBoundDrafts] = useState<Record<string, string>>({});

  const [loading, setLoading] = useState(false);
  const [adding, setAdding] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const onAllowlistChangedRef = useRef(onAllowlistChanged);
  const onNotifyRef = useRef(onNotify);
  const busyRef = useRef(false);
  useEffect(() => {
    onAllowlistChangedRef.current = onAllowlistChanged;
  }, [onAllowlistChanged]);
  useEffect(() => {
    onNotifyRef.current = onNotify;
  }, [onNotify]);
  useEffect(() => {
    busyRef.current = adding || busyKey !== null;
  }, [adding, busyKey]);

  const loadAllData = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await apiRequest<{
        ok: boolean;
        users: ManagedUserAccessRow[];
        devices?: ManagedDeviceLockRow[];
        deviceLockEnabled?: boolean;
      }>('/api/auth/users', 'GET');
      const nextUsers = res.users ?? [];
      const nextDevices = res.devices ?? [];
      setUsers(nextUsers);
      setDevices(nextDevices);
      if (typeof res.deviceLockEnabled === 'boolean') {
        setDeviceLockEnabled(res.deviceLockEnabled);
      }
      setDeviceBoundDrafts((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const d of nextDevices) {
          if (next[d.deviceId] === undefined) {
            next[d.deviceId] = d.status === 'pending' ? d.requestedUsername : d.boundUsername;
            changed = true;
          }
        }
        return changed ? next : prev;
      });
      const names = nextUsers.map((u) => u.username);
      if (names.length > 0) {
        syncCachedAllowedUsers(names);
        onAllowlistChangedRef.current(names);
      }
    } catch (err) {
      if (!silent) {
        onNotifyRef.current('error', (err as Error).message);
      }
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void loadAllData(false);
    const timer = window.setInterval(() => {
      if (!busyRef.current) {
        void loadAllData(true);
      }
    }, 4500);
    return () => window.clearInterval(timer);
  }, [open, loadAllData]);

  if (!open) return null;

  const effectiveUsernames = users.map((u) => u.username);
  const pendingDevicesCount = devices.filter((d) => d.status === 'pending').length;
  const currentDeviceRecord = devices.find((d) => d.deviceId === currentDevice.deviceId);
  const anyUserActionBusy = adding || busyKey !== null;

  async function handleToggleGlobalDeviceLock() {
    if (anyUserActionBusy) return;
    setBusyKey('global-device-lock');
    try {
      const next = !deviceLockEnabled;
      const res = await apiRequest<{ ok: boolean; deviceLockEnabled: boolean }>(
        '/api/auth/lock-settings',
        'POST',
        { deviceLockEnabled: next }
      );
      setDeviceLockEnabled(res.deviceLockEnabled);
      onNotify('success', `Device Lock global ${res.deviceLockEnabled ? 'DIAKTIFKAN' : 'DINONAKTIFKAN'}.`);
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusyKey(null);
    }
  }

  async function handleAddUser(e: React.FormEvent) {
    e.preventDefault();
    if (anyUserActionBusy) return;
    const clean = newUsername.trim().toLowerCase();
    if (!clean) return;
    setAdding(true);
    try {
      const res = await apiRequest<{
        ok: boolean;
        users: ManagedUserAccessRow[];
        allowedUsers: AllowedAuthUser[];
      }>('/api/auth/users/add', 'POST', { username: clean });
      setUsers(res.users);
      syncCachedAllowedUsers(res.allowedUsers);
      onAllowlistChanged(res.allowedUsers);
      setNewUsername('');
      onNotify('success', `Username "${clean}" ditambahkan ke daftar lock.`);
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setAdding(false);
    }
  }

  async function handleToggleUserEnabled(username: string, currentEnabled: boolean) {
    if (anyUserActionBusy) return;
    setBusyKey(`user:${username}`);
    try {
      const res = await apiRequest<{
        ok: boolean;
        users: ManagedUserAccessRow[];
      }>('/api/auth/users/update', 'POST', {
        username,
        enabled: !currentEnabled,
      });
      setUsers(res.users);
      onNotify('success', `Akses "${username}" ${!currentEnabled ? 'diaktifkan' : 'diblokir'}.`);
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusyKey(null);
    }
  }

  async function handleToggleUserBypassDevice(username: string, currentBypass: boolean) {
    if (anyUserActionBusy) return;
    setBusyKey(`bypass:${username}`);
    try {
      const res = await apiRequest<{
        ok: boolean;
        users: ManagedUserAccessRow[];
      }>('/api/auth/users/update', 'POST', {
        username,
        bypassDeviceLock: !currentBypass,
      });
      setUsers(res.users);
      onNotify(
        'success',
        `"${username}" ${!currentBypass ? 'bebas dari Device Lock' : 'wajib lolos Device Lock'}.`
      );
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusyKey(null);
    }
  }

  async function handleRemoveUser(username: string) {
    if (anyUserActionBusy) return;
    setBusyKey(`del:${username}`);
    try {
      const res = await apiRequest<{
        ok: boolean;
        users: ManagedUserAccessRow[];
        devices?: ManagedDeviceLockRow[];
        allowedUsers: AllowedAuthUser[];
      }>('/api/auth/users/remove', 'POST', { username });
      setUsers(res.users);
      if (res.devices) setDevices(res.devices);
      syncCachedAllowedUsers(res.allowedUsers);
      onAllowlistChanged(res.allowedUsers);
      onNotify('success', `Username "${username}" dihapus dari daftar lock.`);
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusyKey(null);
    }
  }

  async function handleClearUserSquad(username: string) {
    if (anyUserActionBusy) return;
    setBusyKey(`clear:${username}`);
    try {
      const res = await apiRequest<{
        ok: boolean;
        username: string;
        clearedBots: number;
        clearedEngines: number;
        users: ManagedUserAccessRow[];
      }>('/api/auth/users/clear-squad', 'POST', { username });
      setUsers(res.users);
      onNotify(
        'success',
        res.clearedBots > 0
          ? `${res.clearedBots} WebSocket (squad/bank) @${username} berhasil di-logout (CLEAR).`
          : `WebSocket squad & bank @${username} sudah bersih (0 aktif).`
      );
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusyKey(null);
    }
  }

  async function handleApplyDefaultList() {
    if (anyUserActionBusy) return;
    setBusyKey('apply-default-list');
    try {
      const res = await apiRequest<{
        ok: boolean;
        users: ManagedUserAccessRow[];
        allowedUsers: AllowedAuthUser[];
      }>('/api/auth/users/sync', 'POST', { users: DEFAULT_LOCK_USERS });
      setUsers(res.users);
      syncCachedAllowedUsers(res.allowedUsers);
      onAllowlistChanged(res.allowedUsers);
      onNotify('success', `Locked list disinkronkan ke: ${res.allowedUsers.join(', ')}.`);
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusyKey(null);
    }
  }

  async function handleApproveCurrentDevice() {
    if (anyUserActionBusy) return;
    setBusyKey('approve-self');
    try {
      const res = await apiRequest<{ ok: boolean; devices: ManagedDeviceLockRow[] }>(
        '/api/auth/devices/approve',
        'POST',
        {
          deviceId: currentDevice.deviceId,
          label: currentDevice.label,
          platform: currentDevice.platform,
          boundUsername: OWNER_MIG_USER,
        }
      );
      setDevices(res.devices);
      onNotify('success', `Perangkat ini (${currentDevice.deviceId}) disetujui.`);
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusyKey(null);
    }
  }

  async function handleManualAddDevice(e: React.FormEvent) {
    e.preventDefault();
    if (anyUserActionBusy || !manualDeviceId.trim()) return;
    setBusyKey('manual-dev');
    try {
      const cleanId = manualDeviceId.trim().toLowerCase();
      const platform = cleanId.startsWith('apk-') ? 'android-apk' : 'web';
      const bound = manualDeviceUser.trim().toLowerCase();
      const res = await apiRequest<{ ok: boolean; devices: ManagedDeviceLockRow[] }>(
        '/api/auth/devices/approve',
        'POST',
        {
          deviceId: cleanId,
          label: manualDeviceLabel.trim() || (platform === 'android-apk' ? 'Android APK' : 'Web Device'),
          platform,
          boundUsername: bound,
        }
      );
      setDevices(res.devices);
      setManualDeviceId('');
      setManualDeviceLabel('');
      setManualDeviceUser('');
      onNotify('success', `Perangkat "${cleanId}" ditambahkan & disetujui.`);
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusyKey(null);
    }
  }

  async function handleApproveDeviceRow(dev: ManagedDeviceLockRow) {
    if (anyUserActionBusy) return;
    setBusyKey(`dev:${dev.deviceId}`);
    try {
      const bound = (deviceBoundDrafts[dev.deviceId] ?? dev.requestedUsername ?? '').trim().toLowerCase();
      const res = await apiRequest<{ ok: boolean; devices: ManagedDeviceLockRow[] }>(
        '/api/auth/devices/status',
        'POST',
        {
          deviceId: dev.deviceId,
          status: 'approved',
          boundUsername: bound,
        }
      );
      setDevices(res.devices);
      onNotify(
        'success',
        `Perangkat "${dev.deviceId}" disetujui (${bound ? `khusus @${bound}` : 'semua user aktif'}).`
      );
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusyKey(null);
    }
  }

  async function handleBlockDeviceRow(dev: ManagedDeviceLockRow) {
    if (anyUserActionBusy) return;
    setBusyKey(`dev:${dev.deviceId}`);
    try {
      const res = await apiRequest<{ ok: boolean; devices: ManagedDeviceLockRow[] }>(
        '/api/auth/devices/status',
        'POST',
        {
          deviceId: dev.deviceId,
          status: 'blocked',
        }
      );
      setDevices(res.devices);
      onNotify('success', `Perangkat "${dev.deviceId}" diblokir.`);
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusyKey(null);
    }
  }

  async function handleDeleteDeviceRow(dev: ManagedDeviceLockRow) {
    if (anyUserActionBusy) return;
    setBusyKey(`dev:${dev.deviceId}`);
    try {
      const res = await apiRequest<{ ok: boolean; devices: ManagedDeviceLockRow[] }>(
        '/api/auth/devices/delete',
        'POST',
        { deviceId: dev.deviceId }
      );
      setDevices(res.devices);
      onNotify('success', `Perangkat "${dev.deviceId}" dihapus.`);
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
        <div className={`flex shrink-0 items-center justify-between border-b px-4 sm:px-5 py-3.5 sm:py-4 ${theme.cardBorder}`}>
          <div className="flex items-center gap-2 min-w-0">
            <Shield className={`h-4 w-4 shrink-0 ${theme.isDark ? 'text-[#D6F943]' : 'text-emerald-700'}`} />
            <h2 className="truncate text-xs sm:text-sm font-extrabold tracking-wider uppercase">
              Kelola Lock Akses &amp; Perangkat (gan)
            </h2>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => void loadAllData()}
              disabled={loading}
              aria-label="Muat ulang daftar izin"
              className={`rounded-lg p-1.5 ${
                theme.isDark
                  ? 'text-slate-400 hover:bg-slate-800 hover:text-white'
                  : 'text-slate-500 hover:bg-slate-100 hover:text-slate-900'
              }`}
            >
              <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              onClick={onClose}
              className={`rounded-lg p-1.5 ${
                theme.isDark
                  ? 'text-slate-400 hover:bg-slate-800 hover:text-white'
                  : 'text-slate-500 hover:bg-slate-100 hover:text-slate-900'
              }`}
              aria-label="Tutup kontrol akses"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-3.5">
          {/* Direct Server Lock Admin Banner (No Google / AI Studio Login Required) */}
          <div
            className={`rounded-xl border p-3 space-y-2 ${
              theme.isDark
                ? 'border-emerald-500/35 bg-emerald-950/25'
                : 'border-emerald-300 bg-emerald-50'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div
                className={`flex items-center gap-1.5 text-[11px] font-extrabold uppercase tracking-wider ${
                  theme.isDark ? 'text-emerald-300' : 'text-emerald-800'
                }`}
              >
                <CheckCircle2
                  className={`h-3.5 w-3.5 shrink-0 ${
                    theme.isDark ? 'text-emerald-400' : 'text-emerald-600'
                  }`}
                />
                <span>Lock Server Aktif (Admin @{OWNER_MIG_USER})</span>
              </div>
              <span
                className={`text-[10px] font-mono ${
                  theme.isDark ? 'text-emerald-300/80' : 'text-emerald-700'
                }`}
              >
                Langsung via VPS
              </span>
            </div>

            <div
              className={`flex flex-wrap items-center justify-between gap-2 border-t pt-2 ${
                theme.isDark ? 'border-emerald-500/20' : 'border-emerald-200'
              }`}
            >
              <button
                type="button"
                disabled={anyUserActionBusy}
                onClick={() => void handleToggleGlobalDeviceLock()}
                className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[10px] font-bold uppercase disabled:opacity-45 ${
                  deviceLockEnabled ? theme.emeraldBtn : theme.coralBtn
                }`}
              >
                <Smartphone className="h-3 w-3" />
                <span>Device Lock: {deviceLockEnabled ? 'AKTIF' : 'NONAKTIF'}</span>
              </button>

              {(!currentDeviceRecord || currentDeviceRecord.status !== 'approved') && (
                <button
                  type="button"
                  disabled={anyUserActionBusy}
                  onClick={() => void handleApproveCurrentDevice()}
                  className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[10px] font-bold uppercase disabled:opacity-45 ${theme.limeBtn}`}
                >
                  <Check className="h-3 w-3" />
                  <span>Setujui Perangkat Ini</span>
                </button>
              )}
            </div>
          </div>

          {/* Tabs: USERNAME LOCK | DEVICE LOCK */}
          <div className={`grid grid-cols-2 gap-1.5 rounded-xl border p-1 ${theme.tabBarBg}`}>
            <button
              type="button"
              onClick={() => setActiveTab('users')}
              className={`flex items-center justify-center gap-1.5 rounded-lg py-2 text-[10px] sm:text-[11px] font-extrabold uppercase tracking-wider transition-all ${
                activeTab === 'users' ? theme.limeBtn : theme.tabInactive
              }`}
            >
              <Users className="h-3.5 w-3.5 shrink-0" />
              <span>USERNAME LOCK ({effectiveUsernames.length})</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('devices')}
              className={`flex items-center justify-center gap-1.5 rounded-lg py-2 text-[10px] sm:text-[11px] font-extrabold uppercase tracking-wider transition-all ${
                activeTab === 'devices' ? theme.limeBtn : theme.tabInactive
              }`}
            >
              <Smartphone className="h-3.5 w-3.5 shrink-0" />
              <span>
                DEVICE LOCK ({devices.length}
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

              <div className="flex flex-wrap items-center justify-end gap-2">
                <button
                  type="button"
                  disabled={anyUserActionBusy}
                  onClick={() => void handleApplyDefaultList()}
                  className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[10px] font-bold uppercase shrink-0 disabled:opacity-45 ${theme.darkBtn}`}
                >
                  {busyKey === 'apply-default-list' ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <RefreshCw className={`h-3 w-3 ${theme.isDark ? 'text-[#D6F943]' : 'text-emerald-600'}`} />
                  )}
                  <span>Sync Default (7)</span>
                </button>
              </div>

              <div className="max-h-[45vh] overflow-y-auto space-y-2 pr-0.5">
                {loading ? (
                  <div className={`flex items-center justify-center py-8 text-xs gap-2 ${theme.textMuted}`}>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    <span>Memuat daftar izin...</span>
                  </div>
                ) : (
                  users.map((row) => {
                    const isOwnerRow = row.isOwner || row.username === OWNER_MIG_USER;
                    const bypass = Boolean(row.bypassDeviceLock);
                    const loggedInSquad = row.loggedInSquadCount ?? 0;
                    const connectingSquad = row.connectingSquadCount ?? 0;
                    const totalSquadBots = row.totalSquadBots ?? 0;
                    const squadNames = row.squadUsernames ?? [];
                    const bankBotActive = Boolean(row.bankBotActive);
                    const bankName = row.bankUsername ?? null;
                    const hasSquadSockets =
                      loggedInSquad > 0 ||
                      connectingSquad > 0 ||
                      totalSquadBots > 0 ||
                      bankBotActive;
                    const isClearing = busyKey === `clear:${row.username}`;
                    return (
                      <div
                        key={row.username}
                        className={`flex flex-col gap-2 rounded-xl border px-3.5 py-2.5 ${theme.inputBg} ${theme.cardBorder}`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                            <span className="truncate font-mono text-sm font-bold">{row.username}</span>
                            {isOwnerRow && (
                              <span
                                className={`rounded-md px-2 py-0.5 text-[10px] font-bold uppercase shrink-0 ${
                                  theme.isDark
                                    ? 'bg-sky-500/20 text-sky-300'
                                    : 'bg-sky-100 text-sky-800'
                                }`}
                              >
                                ADMIN
                              </span>
                            )}
                            <span
                              className={`rounded-md px-2 py-0.5 text-[10px] font-bold uppercase shrink-0 ${
                                row.enabled
                                  ? theme.isDark
                                    ? 'bg-emerald-500/20 text-emerald-300'
                                    : 'bg-emerald-100 text-emerald-800'
                                  : theme.isDark
                                    ? 'bg-rose-500/20 text-rose-300'
                                    : 'bg-rose-100 text-rose-800'
                              }`}
                            >
                              {row.enabled ? 'AKTIF' : 'BLOKIR'}
                            </span>
                            {bypass && (
                              <span
                                className={`rounded-md px-1.5 py-0.5 text-[9px] font-bold uppercase shrink-0 ${
                                  theme.isDark
                                    ? 'bg-amber-500/20 text-amber-300'
                                    : 'bg-amber-100 text-amber-800'
                                }`}
                              >
                                BEBAS HP
                              </span>
                            )}
                            <span
                              title={
                                squadNames.length > 0
                                  ? `ID Squad Login: ${squadNames.join(', ')}`
                                  : 'Belum ada ID squad login'
                              }
                              className={`rounded-md px-2 py-0.5 font-mono text-[10px] font-bold uppercase shrink-0 ${
                                loggedInSquad > 0
                                  ? theme.isDark
                                    ? 'bg-[#D6F943]/20 text-[#D6F943] border border-[#D6F943]/35'
                                    : 'bg-lime-200 text-lime-950 border border-lime-400'
                                  : connectingSquad > 0 || totalSquadBots > 0
                                    ? theme.isDark
                                      ? 'bg-amber-500/20 text-amber-300'
                                      : 'bg-amber-100 text-amber-800'
                                    : theme.isDark
                                      ? 'bg-slate-800/80 text-slate-400'
                                      : 'bg-slate-200/80 text-slate-600'
                              }`}
                            >
                              SQUAD: {loggedInSquad} ID
                              {connectingSquad > 0 ? ` (+${connectingSquad})` : ''}
                            </span>
                            {bankBotActive && (
                              <span
                                className={`rounded-md px-2 py-0.5 font-mono text-[10px] font-bold uppercase shrink-0 ${
                                  theme.isDark
                                    ? 'bg-sky-500/20 text-sky-300 border border-sky-500/35'
                                    : 'bg-sky-100 text-sky-800 border border-sky-300'
                                }`}
                              >
                                BANK{bankName ? `: @${bankName}` : ''}
                              </span>
                            )}
                          </div>

                          <div className="flex items-center gap-1.5 flex-wrap shrink-0">
                            <button
                              type="button"
                              disabled={anyUserActionBusy || !hasSquadSockets}
                              onClick={() => void handleClearUserSquad(row.username)}
                              title={`Logout seluruh WebSocket squad & bank @${row.username}`}
                              className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[10px] font-extrabold uppercase disabled:opacity-40 ${
                                hasSquadSockets ? theme.coralBtn : theme.darkBtn
                              }`}
                            >
                              {isClearing ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <LogOut className="h-3 w-3" />
                              )}
                              <span>CLEAR</span>
                            </button>
                            {!isOwnerRow && (
                              <>
                                <button
                                  type="button"
                                  disabled={anyUserActionBusy}
                                  onClick={() => void handleToggleUserBypassDevice(row.username, bypass)}
                                  className={`rounded-lg px-2 py-1 text-[9px] font-bold uppercase disabled:opacity-45 ${theme.darkBtn}`}
                                >
                                  {bypass ? 'Wajib HP' : 'Bebas HP'}
                                </button>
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
                                  aria-label={`Hapus ${row.username}`}
                                  className={`inline-flex items-center justify-center rounded-lg p-1.5 disabled:opacity-45 ${theme.darkBtn}`}
                                >
                                  <Trash2 className="h-3.5 w-3.5 text-rose-500" />
                                </button>
                              </>
                            )}
                          </div>
                        </div>

                        {squadNames.length > 0 && (
                          <div
                            className={`truncate font-mono text-[10px] ${
                              theme.isDark ? 'text-emerald-300/85' : 'text-emerald-700'
                            }`}
                          >
                            ID Online: {squadNames.join(', ')}
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              {/* Pre-approve Device Manual Form */}
              <form onSubmit={handleManualAddDevice} className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <input
                  type="text"
                  value={manualDeviceId}
                  onChange={(e) => setManualDeviceId(e.target.value)}
                  placeholder="ID Perangkat (web-...)"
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
                    disabled={anyUserActionBusy || !manualDeviceId.trim()}
                    className={`rounded-xl px-3 py-2 text-[10px] font-extrabold uppercase shrink-0 disabled:opacity-45 ${theme.limeBtn}`}
                  >
                    SETUJUI
                  </button>
                </div>
              </form>

              <div className="max-h-[42vh] overflow-y-auto space-y-2 pr-0.5">
                {devices.length === 0 ? (
                  <div className={`py-8 text-center text-xs ${theme.textMuted}`}>
                    Belum ada perangkat yang terdaftar.
                  </div>
                ) : (
                  devices.map((dev) => {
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
                              <span
                                className={`rounded px-1.5 py-0.5 text-[9px] font-bold uppercase ${
                                  theme.isDark ? 'bg-sky-500/20 text-sky-300' : 'bg-sky-100 text-sky-800'
                                }`}
                              >
                                {dev.platform === 'android-apk' ? 'APK' : 'WEB'}
                              </span>
                              {isSelf && (
                                <span
                                  className={`rounded px-1.5 py-0.5 text-[9px] font-bold uppercase ${
                                    theme.isDark
                                      ? 'bg-[#D6F943]/20 text-[#D6F943]'
                                      : 'bg-lime-200 text-lime-900'
                                  }`}
                                >
                                  INI HP ANDA
                                </span>
                              )}
                            </div>
                            <div className={`mt-0.5 text-[11px] ${theme.textMuted}`}>
                              {dev.label} · Minta akses:{' '}
                              <strong className="font-mono">@{dev.requestedUsername}</strong>
                              {dev.boundUsername && !effectiveUsernames.includes(dev.boundUsername) && (
                                <span className={`ml-1.5 font-semibold ${theme.isDark ? 'text-rose-400' : 'text-rose-600'}`}>
                                  (user @{dev.boundUsername} terhapus)
                                </span>
                              )}
                            </div>
                          </div>

                          <span
                            className={`rounded-md px-2 py-0.5 text-[10px] font-bold uppercase shrink-0 ${
                              dev.status === 'approved'
                                ? theme.isDark
                                  ? 'bg-emerald-500/20 text-emerald-300'
                                  : 'bg-emerald-100 text-emerald-800'
                                : dev.status === 'blocked'
                                  ? theme.isDark
                                    ? 'bg-rose-500/20 text-rose-300'
                                    : 'bg-rose-100 text-rose-800'
                                  : theme.isDark
                                    ? 'bg-amber-500/20 text-amber-300'
                                    : 'bg-amber-100 text-amber-800'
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
                            disabled={anyUserActionBusy}
                            onClick={() => void handleApproveDeviceRow(dev)}
                            className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[10px] font-bold uppercase disabled:opacity-45 ${theme.emeraldBtn}`}
                          >
                            <Check className="h-3 w-3" />
                            <span>{dev.status === 'approved' ? 'Simpan' : 'Setujui'}</span>
                          </button>

                          {dev.status !== 'blocked' && (
                            <button
                              type="button"
                              disabled={anyUserActionBusy}
                              onClick={() => void handleBlockDeviceRow(dev)}
                              className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[10px] font-bold uppercase disabled:opacity-45 ${theme.coralBtn}`}
                            >
                              <Ban className="h-3 w-3" />
                              <span>Blokir</span>
                            </button>
                          )}

                          <button
                            type="button"
                            disabled={anyUserActionBusy}
                            onClick={() => void handleDeleteDeviceRow(dev)}
                            className={`inline-flex items-center justify-center rounded-lg p-1.5 disabled:opacity-45 ${theme.darkBtn}`}
                          >
                            <Trash2 className="h-3.5 w-3.5 text-rose-400" />
                          </button>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
