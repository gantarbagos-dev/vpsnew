import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Lock,
  ShieldCheck,
  KeyRound,
  Eye,
  EyeOff,
  ChevronDown,
  AlertOctagon,
  Loader2,
  Smartphone,
  Copy,
  Check,
  ShieldAlert,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import type { AllowedAuthUser } from '../types';
import type { UiThemeTokens } from '../lib/themes';
import { apiRequest } from '../lib/api';
import { getClientDeviceIdentity } from '../lib/deviceIdentity';
import {
  adminApproveDevice,
  CLOUD_USERS_CACHE_KEY,
  fetchCloudLockDevice,
  fetchGlobalLockConfig,
  OWNER_MIG_USER,
  signInFirebaseAdmin,
  subscribeCloudLockDevice,
  subscribeGlobalLockConfig,
  type DeviceLockStatus,
} from '../lib/lockService';
import { PWAInstallButton } from './PWAInstallButton';
import { ApkDownloadButton } from './ApkDownloadButton';
import { OfflineIndicator } from './OfflineIndicator';

const FIXED_USERS: AllowedAuthUser[] = [
  'janda',
  'cunong',
  'ciu',
  'gan',
  'socket',
  'arya',
  'din',
];

interface LoginGateProps {
  theme: UiThemeTokens;
  allowedUsers: AllowedAuthUser[];
  initialNotice?: string | null;
  onLoginSuccess: (payload: { token: string; user: AllowedAuthUser; isOwner: boolean }) => void;
}

const PROGRESS_STAGES = [
  { pct: 20, label: 'Initiating MIG33 WebSocket...' },
  { pct: 48, label: 'Sending developer.login auth...' },
  { pct: 76, label: 'Verifying Username & Device Lock...' },
  { pct: 94, label: 'Securing console session...' },
];

function readCachedCloudUsers(): string[] | null {
  try {
    const raw = window.localStorage.getItem(CLOUD_USERS_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed) && parsed.length > 0) {
      return parsed.filter((u): u is string => typeof u === 'string' && u.length > 0);
    }
    return null;
  } catch {
    return null;
  }
}

export const LoginGate: React.FC<LoginGateProps> = ({
  theme,
  allowedUsers,
  initialNotice = null,
  onLoginSuccess,
}) => {
  const deviceIdentity = useMemo(() => getClientDeviceIdentity(), []);
  const [cloudUsers, setCloudUsers] = useState<string[] | null>(() => readCachedCloudUsers());
  const [syncingList, setSyncingList] = useState(false);
  const [deviceLockActive, setDeviceLockActive] = useState(true);
  const [deviceStatus, setDeviceStatus] = useState<DeviceLockStatus | 'unregistered'>('unregistered');
  const [boundUsername, setBoundUsername] = useState<string>('');
  const [copiedId, setCopiedId] = useState(false);

  const userList = useMemo(
    () =>
      cloudUsers && cloudUsers.length > 0
        ? cloudUsers
        : allowedUsers.length > 0
          ? allowedUsers
          : FIXED_USERS,
    [cloudUsers, allowedUsers]
  );

  const [username, setUsername] = useState<AllowedAuthUser>(userList[0]);
  const [comboOpen, setComboOpen] = useState(false);
  const [comboQuery, setComboQuery] = useState('');
  const [highlightIndex, setHighlightIndex] = useState(0);
  const comboContainerRef = useRef<HTMLDivElement | null>(null);
  const comboSearchRef = useRef<HTMLInputElement | null>(null);

  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [approvingOwner, setApprovingOwner] = useState(false);
  const [progress, setProgress] = useState(0);
  const [stageLabel, setStageLabel] = useState('');
  const [errorMessage, setErrorMessage] = useState<string | null>(initialNotice);
  const progressTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const filteredUsers = useMemo(() => {
    const q = comboQuery.trim().toLowerCase();
    if (!q) return userList;
    return userList.filter((u) => u.toLowerCase().includes(q));
  }, [userList, comboQuery]);

  useEffect(() => {
    if (initialNotice) {
      setErrorMessage(initialNotice);
    }
  }, [initialNotice]);

  useEffect(() => {
    if (!comboOpen) return;
    const handleOutside = (ev: MouseEvent) => {
      if (
        comboContainerRef.current &&
        !comboContainerRef.current.contains(ev.target as Node)
      ) {
        setComboOpen(false);
      }
    };
    const handleEsc = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        setComboOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleEsc);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleEsc);
    };
  }, [comboOpen]);

  useEffect(() => {
    if (comboOpen) {
      const idx = userList.indexOf(username);
      setHighlightIndex(idx >= 0 ? idx : 0);
      setTimeout(() => comboSearchRef.current?.focus(), 20);
    } else {
      setComboQuery('');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [comboOpen]);

  useEffect(() => {
    let active = true;
    try {
      window.localStorage.removeItem('migsock_cloud_allowed_users_v1');
    } catch {
      // ignore
    }

    const applyCloudConfig = (cfg: {
      initialized: boolean;
      allowedUsers: string[];
      deviceLockEnabled: boolean;
    }) => {
      if (!active || !cfg.initialized) return;
      setCloudUsers((prev) =>
        prev &&
        prev.length === cfg.allowedUsers.length &&
        prev.every((v, idx) => v === cfg.allowedUsers[idx])
          ? prev
          : cfg.allowedUsers
      );
      setDeviceLockActive((prev) =>
        prev === cfg.deviceLockEnabled ? prev : cfg.deviceLockEnabled
      );
      try {
        window.localStorage.setItem(CLOUD_USERS_CACHE_KEY, JSON.stringify(cfg.allowedUsers));
      } catch {
        // ignore
      }
    };

    const applyDeviceState = (
      dev: { status: DeviceLockStatus; boundUsername: string } | null
    ) => {
      if (!active) return;
      if (dev) {
        setDeviceStatus((prev) => (prev === dev.status ? prev : dev.status));
        setBoundUsername((prev) => (prev === dev.boundUsername ? prev : dev.boundUsername));
      } else {
        setDeviceStatus((prev) => (prev === 'unregistered' ? prev : 'unregistered'));
        setBoundUsername((prev) => (prev === '' ? prev : ''));
      }
    };

    const unsubConfig = subscribeGlobalLockConfig(applyCloudConfig);

    const unsubDevice = subscribeCloudLockDevice(deviceIdentity.deviceId, applyDeviceState);

    void (async () => {
      try {
        const [cfg, dev] = await Promise.all([
          fetchGlobalLockConfig(true),
          fetchCloudLockDevice(deviceIdentity.deviceId),
        ]);
        applyCloudConfig(cfg);
        applyDeviceState(dev);
      } catch {
        // fallback to server/local list
      }
    })();
    return () => {
      active = false;
      unsubConfig();
      unsubDevice();
    };
  }, [deviceIdentity.deviceId]);

  useEffect(() => {
    setUsername((prev) =>
      userList.length > 0 && !userList.includes(prev) ? userList[0] : prev
    );
  }, [userList]);

  useEffect(() => {
    return () => {
      if (progressTimerRef.current) clearInterval(progressTimerRef.current);
    };
  }, []);

  async function refreshDeviceState() {
    setSyncingList(true);
    try {
      const [cfg, dev] = await Promise.all([
        fetchGlobalLockConfig(true),
        fetchCloudLockDevice(deviceIdentity.deviceId),
      ]);
      if (cfg.initialized) {
        setCloudUsers(cfg.allowedUsers);
        setDeviceLockActive(cfg.deviceLockEnabled);
        try {
          window.localStorage.setItem(CLOUD_USERS_CACHE_KEY, JSON.stringify(cfg.allowedUsers));
        } catch {
          // ignore
        }
      }
      if (dev) {
        setDeviceStatus(dev.status);
        setBoundUsername(dev.boundUsername);
      } else {
        setDeviceStatus('unregistered');
        setBoundUsername('');
      }
    } catch {
      // ignore
    } finally {
      setSyncingList(false);
    }
  }

  async function handleCopyDeviceId() {
    try {
      await navigator.clipboard.writeText(deviceIdentity.deviceId);
      setCopiedId(true);
      setTimeout(() => setCopiedId(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  }

  async function handleOwnerSelfApprove() {
    if (approvingOwner) return;
    setApprovingOwner(true);
    try {
      await signInFirebaseAdmin();
      await adminApproveDevice(
        deviceIdentity.deviceId,
        deviceIdentity.label,
        deviceIdentity.platform,
        OWNER_MIG_USER,
        OWNER_MIG_USER
      );
      setDeviceStatus('approved');
      setBoundUsername(OWNER_MIG_USER);
      setErrorMessage(null);
    } catch (err) {
      setErrorMessage((err as Error).message || 'Gagal menyetujui perangkat via Admin Google.');
    } finally {
      setApprovingOwner(false);
    }
  }

  async function handleLoginSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting) return;

    setErrorMessage(null);
    setSubmitting(true);
    setProgress(PROGRESS_STAGES[0].pct);
    setStageLabel(PROGRESS_STAGES[0].label);

    let step = 0;
    progressTimerRef.current = setInterval(() => {
      step += 1;
      if (step < PROGRESS_STAGES.length) {
        setProgress(PROGRESS_STAGES[step].pct);
        setStageLabel(PROGRESS_STAGES[step].label);
      }
    }, 320);

    try {
      const [res] = await Promise.all([
        apiRequest<{ ok: boolean; token: string; user: AllowedAuthUser; isOwner: boolean }>(
          '/api/auth/login',
          'POST',
          {
            username,
            password,
            deviceId: deviceIdentity.deviceId,
            deviceLabel: deviceIdentity.label,
            platform: deviceIdentity.platform,
          }
        ),
        new Promise((resolve) => setTimeout(resolve, 900)),
      ]);

      if (progressTimerRef.current) {
        clearInterval(progressTimerRef.current);
        progressTimerRef.current = null;
      }
      setProgress(100);
      setStageLabel('Session ready. Opening MigSock...');
      setTimeout(() => {
        setSubmitting(false);
        onLoginSuccess({ token: res.token, user: res.user, isOwner: res.isOwner });
      }, 180);
    } catch (err) {
      if (progressTimerRef.current) {
        clearInterval(progressTimerRef.current);
        progressTimerRef.current = null;
      }
      setProgress(0);
      setStageLabel('');
      setSubmitting(false);
      setPassword('');
      setErrorMessage((err as Error).message || 'Akses login ditolak, silahkan hubungi gantar');
      void refreshDeviceState();
    }
  }

  const deviceStatusBadge =
    deviceStatus === 'approved'
      ? {
          text: boundUsername ? `DISETUJUI (${boundUsername})` : 'DISETUJUI (SEMUA USER)',
          cls: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35',
        }
      : deviceStatus === 'blocked'
        ? {
            text: 'DIBLOKIR',
            cls: 'bg-rose-500/15 text-rose-300 border-rose-500/35',
          }
        : deviceStatus === 'pending'
          ? {
              text: 'MENUNGGU PERSETUJUAN',
              cls: 'bg-amber-500/15 text-amber-300 border-amber-500/35',
            }
          : {
              text: 'BELUM TERDAFTAR',
              cls: 'bg-slate-500/15 text-slate-300 border-slate-600/50',
            };

  return (
    <div
      className={`min-h-screen flex items-center justify-center px-4 py-8 transition-colors ${theme.pageBg}`}
    >
      <div className="w-full max-w-md space-y-5">
        <div
          className={`rounded-3xl border p-6 sm:p-8 shadow-2xl space-y-6 ${theme.cardBg} ${theme.cardBorder}`}
        >
          {/* Logo Header */}
          <div className="flex flex-col items-center text-center space-y-3">
            <div className="relative flex h-28 w-28 sm:h-32 sm:w-32 items-center justify-center rounded-3xl border border-sky-500/40 bg-[#070D1A] p-2 shadow-[0_0_35px_rgba(56,189,248,0.2)] overflow-hidden">
              <img
                src="/assets/aistudio/logo_e4115f8f.webp"
                alt="MigSock Logo"
                className="h-full w-full object-contain drop-shadow-[0_4px_14px_rgba(56,189,248,0.4)]"
              />
            </div>
            <div>
              <h1 className="font-display text-2xl sm:text-3xl font-extrabold tracking-wide">
                MigSock
              </h1>
              <div className="mt-1 inline-flex items-center gap-1.5 text-[11px] font-bold tracking-widest uppercase text-[#D6F943]">
                <ShieldCheck className="h-3.5 w-3.5" />
                <span>MIGSOCK TEAM AUTH</span>
              </div>
            </div>
          </div>

          <form onSubmit={handleLoginSubmit} className="space-y-4">
            {/* Modern Locked Combo List Username */}
            <div ref={comboContainerRef} className="relative">
              <div className="mb-1.5 flex items-center justify-between text-[11px] font-bold tracking-wider uppercase">
                <label htmlFor="migsock-username-trigger" className={theme.textMuted}>
                  Username Mig33
                </label>
                <div className="flex items-center gap-2 text-[10px]">
                  <span className="inline-flex items-center gap-1 text-sky-400">
                    <Lock className="h-3 w-3" />
                    <span>{userList.length} Akun</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => void refreshDeviceState()}
                    disabled={syncingList}
                    title="Sinkronkan ulang daftar username dari database"
                    className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-sky-400 transition-colors hover:bg-sky-500/15 disabled:opacity-50"
                  >
                    <RefreshCw className={`h-3 w-3 ${syncingList ? 'animate-spin' : ''}`} />
                    <span className="text-[10px] font-semibold">Sync</span>
                  </button>
                </div>
              </div>

              <button
                id="migsock-username-trigger"
                type="button"
                role="combobox"
                aria-expanded={comboOpen}
                aria-haspopup="listbox"
                aria-controls="migsock-username-listbox"
                disabled={submitting}
                onClick={() => setComboOpen((o) => !o)}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
                    if (!comboOpen) {
                      e.preventDefault();
                      setComboOpen(true);
                    }
                  }
                }}
                className={`group flex min-h-[50px] w-full items-center justify-between gap-3 rounded-xl border px-3 py-2 text-left transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500/60 disabled:opacity-50 ${
                  comboOpen
                    ? 'border-sky-500 ring-2 ring-sky-500/20'
                    : `${theme.inputBorder} hover:border-sky-500/60`
                } ${theme.inputBg}`}
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <div
                    className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg font-display text-xs font-extrabold uppercase transition-colors ${
                      username === OWNER_MIG_USER
                        ? 'bg-[#D6F943] text-slate-950'
                        : theme.isDark
                          ? 'bg-sky-500/15 text-sky-300 border border-sky-500/30'
                          : 'bg-sky-100 text-sky-700 border border-sky-200'
                    }`}
                  >
                    {username.slice(0, 1)}
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate font-mono text-sm font-bold tracking-tight">
                        @{username}
                      </span>
                      <span className={`text-[11px] font-medium ${theme.textMuted}`}>
                        · {username === OWNER_MIG_USER ? 'Owner' : 'Locked ID'}
                      </span>
                    </div>
                  </div>
                </div>

                <ChevronDown
                  className={`h-4 w-4 shrink-0 transition-transform duration-150 ${
                    comboOpen ? 'rotate-180 text-sky-400' : 'text-slate-400 group-hover:text-sky-400'
                  }`}
                />
              </button>

              {comboOpen && (
                <div
                  className={`absolute left-0 right-0 top-full z-30 mt-2 overflow-hidden rounded-2xl border shadow-2xl ${theme.cardBg} ${theme.cardBorder}`}
                >
                  {/* Search Filter */}
                  <div className={`border-b px-2.5 py-2 ${theme.cardBorder}`}>
                    <div className="relative flex items-center">
                      <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-slate-400" />
                      <input
                        ref={comboSearchRef}
                        type="text"
                        value={comboQuery}
                        onChange={(e) => {
                          setComboQuery(e.target.value);
                          setHighlightIndex(0);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'ArrowDown') {
                            e.preventDefault();
                            setHighlightIndex((i) =>
                              filteredUsers.length > 0 ? (i + 1) % filteredUsers.length : 0
                            );
                          } else if (e.key === 'ArrowUp') {
                            e.preventDefault();
                            setHighlightIndex((i) =>
                              filteredUsers.length > 0
                                ? (i - 1 + filteredUsers.length) % filteredUsers.length
                                : 0
                            );
                          } else if (e.key === 'Enter') {
                            e.preventDefault();
                            const picked = filteredUsers[highlightIndex];
                            if (picked) {
                              setUsername(picked as AllowedAuthUser);
                              setErrorMessage(null);
                              setComboOpen(false);
                            }
                          }
                        }}
                        placeholder="Cari username..."
                        className={`w-full rounded-lg border py-1.5 pl-8 pr-7 text-xs font-mono focus:outline-none focus:border-sky-500 ${theme.inputBg} ${theme.inputBorder}`}
                      />
                      {comboQuery && (
                        <button
                          type="button"
                          onClick={() => setComboQuery('')}
                          aria-label="Hapus pencarian"
                          className="absolute right-2 rounded p-0.5 text-slate-400 hover:text-slate-200"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Option List */}
                  <ul
                    id="migsock-username-listbox"
                    role="listbox"
                    aria-label="Daftar Username Mig33"
                    className="max-h-56 overflow-y-auto p-1.5 space-y-1"
                  >
                    {filteredUsers.length === 0 ? (
                      <li className={`px-3 py-4 text-center text-xs ${theme.textMuted}`}>
                        Username tidak ditemukan di locked list.
                      </li>
                    ) : (
                      filteredUsers.map((u, idx) => {
                        const selected = u === username;
                        const highlighted = idx === highlightIndex;
                        const isOwnerItem = u === OWNER_MIG_USER;
                        return (
                          <li key={u} role="option" aria-selected={selected}>
                            <button
                              type="button"
                              onMouseEnter={() => setHighlightIndex(idx)}
                              onClick={() => {
                                setUsername(u as AllowedAuthUser);
                                setErrorMessage(null);
                                setComboOpen(false);
                              }}
                              className={`flex min-h-[44px] w-full items-center justify-between gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors duration-100 ${
                                selected
                                  ? theme.isDark
                                    ? 'bg-sky-500/20 text-white'
                                    : 'bg-sky-50 text-slate-950'
                                  : highlighted
                                    ? theme.isDark
                                      ? 'bg-slate-800/70 text-slate-100'
                                      : 'bg-slate-100 text-slate-900'
                                    : `${theme.textPrimary} ${
                                        theme.isDark ? 'hover:bg-slate-800/50' : 'hover:bg-slate-50'
                                      }`
                              }`}
                            >
                              <div className="flex min-w-0 items-center gap-2.5">
                                <span
                                  className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg font-display text-[11px] font-extrabold uppercase ${
                                    isOwnerItem
                                      ? 'bg-[#D6F943] text-slate-950'
                                      : selected
                                        ? 'bg-sky-500 text-white'
                                        : theme.isDark
                                          ? 'bg-slate-800 text-slate-300'
                                          : 'bg-slate-200 text-slate-700'
                                  }`}
                                >
                                  {u.slice(0, 1)}
                                </span>
                                <span className="truncate font-mono text-[13px] font-bold">
                                  @{u}
                                </span>
                                <span className={`text-[11px] ${theme.textMuted}`}>
                                  {isOwnerItem ? '· Admin' : ''}
                                </span>
                              </div>
                              {selected && (
                                <Check className="h-4 w-4 shrink-0 text-[#D6F943] dark:text-[#D6F943]" />
                              )}
                            </button>
                          </li>
                        );
                      })
                    )}
                  </ul>

                  <div
                    className={`flex items-center justify-between border-t px-3 py-2 text-[10px] ${theme.cardBorder} ${theme.textMuted}`}
                  >
                    <span className="tabular-nums">
                      {userList.length} akun terkunci · Live Database
                    </span>
                    <button
                      type="button"
                      onClick={() => void refreshDeviceState()}
                      disabled={syncingList}
                      className="inline-flex items-center gap-1 font-semibold text-sky-400 hover:underline disabled:opacity-50"
                    >
                      <RefreshCw className={`h-2.5 w-2.5 ${syncingList ? 'animate-spin' : ''}`} />
                      <span>Muat ulang</span>
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Password Input */}
            <div>
              <label
                htmlFor="migsock-password"
                className={`mb-1.5 block text-[11px] font-bold tracking-wider uppercase ${theme.textMuted}`}
              >
                PASSWORD
              </label>
              <div className="relative">
                <KeyRound className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                <input
                  id="migsock-password"
                  name="migsock-access-pw"
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  disabled={submitting}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    if (errorMessage) setErrorMessage(null);
                  }}
                  placeholder=""
                  autoComplete="off"
                  required
                  className={`w-full rounded-xl border pl-10 pr-11 py-3 text-sm font-mono focus:outline-none focus:border-sky-500 ${theme.inputBg} ${theme.inputBorder}`}
                />
                <button
                  type="button"
                  tabIndex={-1}
                  onClick={() => setShowPassword((s) => !s)}
                  className="absolute right-3 top-1/2 -translate-y-1/2 rounded-lg p-1 text-slate-400 hover:text-slate-200"
                  aria-label={showPassword ? 'Sembunyikan password' : 'Tampilkan password'}
                >
                  {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </div>

            {/* Initiating Loading Progress Bar */}
            {submitting && (
              <div
                className={`rounded-2xl border border-sky-500/35 p-3.5 space-y-2 ${theme.inputBg}`}
              >
                <div className="flex items-center justify-between text-[11px] font-mono">
                  <span className="flex items-center gap-1.5 text-sky-300 font-semibold">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-[#D6F943]" />
                    {stageLabel || 'Initiating...'}
                  </span>
                  <span className="font-bold text-[#D6F943] tabular-nums">{progress}%</span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-slate-800">
                  <div
                    className="h-full rounded-full bg-gradient-to-r from-sky-400 to-[#D6F943] transition-all duration-200 ease-out"
                    style={{ width: `${progress}%` }}
                  />
                </div>
              </div>
            )}

            {/* Rejected Error Message */}
            {errorMessage && (
              <div
                role="alert"
                className="space-y-2 rounded-2xl border border-rose-500/50 bg-rose-950/45 px-3.5 py-3 text-xs font-semibold text-rose-200"
              >
                <div className="flex items-start gap-2.5">
                  <AlertOctagon className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                  <span className="break-words">{errorMessage}</span>
                </div>
                {username === OWNER_MIG_USER && deviceStatus !== 'approved' && (
                  <button
                    type="button"
                    disabled={approvingOwner}
                    onClick={() => void handleOwnerSelfApprove()}
                    className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-sky-500/40 bg-sky-950/60 px-3 py-2 text-[11px] font-bold uppercase tracking-wider text-sky-200 hover:bg-sky-900/60"
                  >
                    {approvingOwner ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <ShieldAlert className="h-3.5 w-3.5 text-sky-400" />
                    )}
                    <span>Owner (gan)? Setujui Perangkat Ini via Google</span>
                  </button>
                )}
              </div>
            )}

            {/* Login Submit Button */}
            <button
              type="submit"
              disabled={submitting || !password}
              className={`flex w-full items-center justify-center gap-2 rounded-xl py-3.5 text-xs font-extrabold tracking-wider uppercase transition-all disabled:opacity-45 ${theme.limeBtn}`}
            >
              {submitting ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>INITIATING ({progress}%)</span>
                </>
              ) : (
                <>
                  <Lock className="h-4 w-4" />
                  <span>LOGIN</span>
                </>
              )}
            </button>
          </form>

          {/* Compact Device Lock Info Box */}
          {deviceLockActive && (
            <div
              className={`rounded-2xl border px-3.5 py-2.5 text-[11px] space-y-1.5 ${theme.inputBg} ${theme.cardBorder}`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className={`inline-flex items-center gap-1.5 font-bold uppercase tracking-wider ${theme.textMuted}`}>
                  <Smartphone className="h-3.5 w-3.5 text-sky-400" />
                  <span>DEVICE ID</span>
                </span>
                <span
                  className={`rounded-md border px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider ${deviceStatusBadge.cls}`}
                >
                  {deviceStatusBadge.text}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <code className="truncate font-mono text-[11px] text-slate-200 select-all">
                  {deviceIdentity.deviceId}
                </code>
                <button
                  type="button"
                  onClick={() => void handleCopyDeviceId()}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900/70 px-2 py-1 text-[10px] font-bold uppercase text-slate-300 hover:text-white shrink-0"
                >
                  {copiedId ? (
                    <>
                      <Check className="h-3 w-3 text-emerald-400" />
                      <span>Disalin</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3 w-3" />
                      <span>Salin</span>
                    </>
                  )}
                </button>
              </div>
            </div>
          )}

          <div className="space-y-2.5 pt-1">
            <ApkDownloadButton theme={theme} fullWidth />
            <PWAInstallButton theme={theme} fullWidth />
          </div>
        </div>
      </div>
      <OfflineIndicator />
    </div>
  );
};
