import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Settings,
  Swords,
  TrendingUp,
  LogOut,
  Shield,
  CheckCircle2,
  AlertCircle,
  Loader2,
  BookOpen,
} from 'lucide-react';
import type { AllowedAuthUser, AuthStatusResponse, UiThemeId } from './types';
import { UI_THEMES } from './lib/themes';
import {
  apiRequest,
  getAuthToken,
  setAuthToken,
  setUnauthorizedHandler,
  useMigEngine,
} from './lib/api';
import { SettingView, type TroopSlotDraft } from './components/SettingView';
import { DuelView } from './components/DuelView';
import { FlatView, type FlatDraft } from './components/FlatView';
import { JournalView } from './components/JournalView';
import { LoginGate } from './components/LoginGate';
import { AccessManagerModal } from './components/AccessManagerModal';
import { OfflineIndicator } from './components/OfflineIndicator';
import { useScreenWakeLock } from './lib/usePWAInstall';
import { getClientDeviceIdentity } from './lib/deviceIdentity';
import {
  consumePendingApkAdminToken,
  signInGoogleForApkBridge,
  watchActiveSessionLocks,
} from './lib/lockService';
import { isApkLocalMode } from './lib/localRuntime';
import { FIREBASE_ADMIN_EMAIL } from './lib/firebase';

class AppErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { errorMessage: string | null }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { errorMessage: null };
  }

  static getDerivedStateFromError(error: Error) {
    return { errorMessage: error?.message || 'Terjadi kesalahan aplikasi.' };
  }

  render() {
    if (this.state.errorMessage) {
      return (
        <div className="min-h-screen flex items-center justify-center bg-[#070B13] px-4 text-slate-100">
          <div className="max-w-md w-full rounded-2xl border border-rose-500/40 bg-[#101727] p-6 space-y-3 text-center">
            <h2 className="text-sm font-extrabold uppercase tracking-wider text-rose-300">
              Terjadi Gangguan Sistem
            </h2>
            <p className="text-xs text-slate-300 break-words">{this.state.errorMessage}</p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="rounded-xl bg-[#D6F943] px-4 py-2 text-xs font-extrabold uppercase text-slate-950"
            >
              Muat Ulang
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

type MainTab = 'setting' | 'duel' | 'flat' | 'journal';

function createDefaultSlots(): TroopSlotDraft[] {
  return Array.from({ length: 10 }, (_, idx) => ({
    slotIndex: idx + 1,
    username: '',
    password: '',
  }));
}

function ApkAdminBridgeScreen() {
  const [busy, setBusy] = useState(false);
  const [doneEmail, setDoneEmail] = useState<string | null>(null);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  async function handleGoogleLogin() {
    if (busy) return;
    setBusy(true);
    setErrMsg(null);
    try {
      const res = await signInGoogleForApkBridge();
      setDoneEmail(res.email);
      setTimeout(() => {
        window.location.href = 'migsocknew://admin-auth';
      }, 350);
    } catch (err) {
      setErrMsg((err as Error).message || 'Gagal login Google Admin.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-[#070B13] px-4 text-slate-100">
      <div className="w-full max-w-sm rounded-3xl border border-sky-500/35 bg-[#101727] p-6 shadow-2xl space-y-5 text-center">
        <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl border border-sky-500/40 bg-[#070D1A]">
          <Shield className="h-7 w-7 text-[#D6F943]" />
        </div>
        <div className="space-y-1">
          <h1 className="text-base font-extrabold uppercase tracking-wider">
            Verifikasi Admin APK
          </h1>
          <p className="text-xs text-slate-300">
            Login Google (<span className="font-mono text-sky-300">{FIREBASE_ADMIN_EMAIL}</span>)
            untuk mengaktifkan akses Admin langsung di APK MigSock.
          </p>
        </div>

        {doneEmail ? (
          <div className="space-y-3">
            <div className="rounded-xl border border-emerald-500/40 bg-emerald-950/40 px-3.5 py-2.5 text-xs text-emerald-200">
              Terhubung sebagai <strong>{doneEmail}</strong>. Mengembalikan ke APK...
            </div>
            <a
              href="migsocknew://admin-auth"
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-[#D6F943] py-3 text-xs font-extrabold uppercase tracking-wider text-slate-950"
            >
              Kembali ke APK MigSock
            </a>
          </div>
        ) : (
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleGoogleLogin()}
            className="flex w-full items-center justify-center gap-2 rounded-xl bg-[#D6F943] py-3 text-xs font-extrabold uppercase tracking-wider text-slate-950 disabled:opacity-50"
          >
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Shield className="h-4 w-4" />}
            <span>{busy ? 'Menghubungkan...' : 'Login Google Admin'}</span>
          </button>
        )}

        {errMsg && (
          <div className="rounded-xl border border-rose-500/40 bg-rose-950/40 px-3 py-2 text-xs text-rose-200 break-words">
            {errMsg}
          </div>
        )}
      </div>
    </div>
  );
}

export default function App() {
  const isApkAdminBridge =
    typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).get('apk_admin_auth') === '1';

  return (
    <AppErrorBoundary>
      {isApkAdminBridge ? <ApkAdminBridgeScreen /> : <MigSockAppInner />}
    </AppErrorBoundary>
  );
}

function MigSockAppInner() {
  const [authToken, setLocalAuthToken] = useState<string | null>(() => getAuthToken());
  const [authUser, setAuthUser] = useState<AllowedAuthUser | null>(null);
  const [isOwner, setIsOwner] = useState(false);
  const [allowedUsers, setAllowedUsers] = useState<AllowedAuthUser[]>([]);
  const [authChecking, setAuthChecking] = useState(true);
  const [accessOpen, setAccessOpen] = useState(false);
  const [lockNotice, setLockNotice] = useState<string | null>(null);

  const isAuthenticated = Boolean(authToken && authUser);
  useScreenWakeLock(isAuthenticated);
  const { snapshot, snapshotReceivedAtPerf, snapshotReceivedAtWall } = useMigEngine(
    isAuthenticated,
    authToken
  );
  const [activeTab, setActiveTab] = useState<MainTab>('setting');
  const [themeId, setThemeId] = useState<UiThemeId>(() => {
    const saved = localStorage.getItem('migsock_ui_theme') as UiThemeId | null;
    return saved && UI_THEMES[saved] ? saved : 'midnight';
  });
  const [slots, setSlots] = useState<TroopSlotDraft[]>(createDefaultSlots);
  const [flatDraft, setFlatDraft] = useState<FlatDraft>({
    bankUsername: '',
    bankPassword: '',
    bankPin: '',
    jumlahFlat: '3',
    pinTroop: '',
  });
  const [toast, setToast] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  const theme = UI_THEMES[themeId];

  const fetchAuthStatus = useCallback(async () => {
    try {
      const identity = getClientDeviceIdentity();
      const status = await apiRequest<AuthStatusResponse>(
        `/api/auth/status?deviceId=${encodeURIComponent(identity.deviceId)}`,
        'GET'
      );
      setAllowedUsers(status.allowedUsers);
      if (status.authenticated && status.user) {
        setLocalAuthToken(getAuthToken());
        setAuthUser(status.user);
        setIsOwner(Boolean(status.isOwner));
      } else {
        setAuthToken(null);
        setLocalAuthToken(null);
        setAuthUser(null);
        setIsOwner(false);
        if (status.lockReason) {
          setLockNotice(status.lockReason);
        }
      }
    } catch {
      // ignore transient check failure
    } finally {
      setAuthChecking(false);
    }
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setAuthToken(null);
      setLocalAuthToken(null);
      setAuthUser(null);
      setIsOwner(false);
      setAccessOpen(false);
      setSlots(createDefaultSlots());
    });
    void fetchAuthStatus();
    const handleAdminReady = () => {
      void consumePendingApkAdminToken();
    };
    window.addEventListener('migsock-apk-admin-ready', handleAdminReady);
    return () => {
      setUnauthorizedHandler(null);
      window.removeEventListener('migsock-apk-admin-ready', handleAdminReady);
    };
  }, [fetchAuthStatus]);

  useEffect(() => {
    if (!isAuthenticated || !authUser) return;
    if (isApkLocalMode()) {
      const identity = getClientDeviceIdentity();
      return watchActiveSessionLocks({
        username: authUser,
        deviceId: identity.deviceId,
        onLocked: (reason) => {
          void (async () => {
            try {
              await apiRequest('/api/bots/disconnect-all', 'POST');
            } catch {
              // ignore
            }
            try {
              await apiRequest('/api/auth/logout', 'POST');
            } catch {
              // ignore
            }
            setAuthToken(null);
            setLocalAuthToken(null);
            setAuthUser(null);
            setIsOwner(false);
            setAccessOpen(false);
            setSlots(createDefaultSlots());
            setLockNotice(reason);
          })();
        },
      });
    }

    let lastAuthCheckAt = Date.now();
    const onFocusOrVis = () => {
      if (document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - lastAuthCheckAt < 5000) return;
      lastAuthCheckAt = now;
      void fetchAuthStatus();
    };
    window.addEventListener('focus', onFocusOrVis);
    document.addEventListener('visibilitychange', onFocusOrVis);
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      lastAuthCheckAt = Date.now();
      void fetchAuthStatus();
    }, 30_000);

    return () => {
      window.removeEventListener('focus', onFocusOrVis);
      document.removeEventListener('visibilitychange', onFocusOrVis);
      window.clearInterval(timer);
    };
  }, [isAuthenticated, authUser, fetchAuthStatus]);

  useEffect(() => {
    const html = document.documentElement;
    if (theme.isDark) {
      html.classList.add('dark');
    } else {
      html.classList.remove('dark');
    }
    localStorage.setItem('migsock_ui_theme', themeId);
  }, [themeId, theme.isDark]);

  const slotsPopulatedRef = useRef(false);
  useEffect(() => {
    slotsPopulatedRef.current = slots.some((s) => s.username.trim().length > 0);
  }, [slots]);

  // Sync slots from already-connected backend bots on initial load
  useEffect(() => {
    if (snapshot.bots.length === 0 || slotsPopulatedRef.current) return;
    setSlots((prev) => {
      const hasAnyInput = prev.some((s) => s.username.trim());
      if (hasAnyInput) return prev;
      const next = createDefaultSlots();
      let changed = false;
      for (const b of snapshot.bots) {
        const idx = (b.slotIndex ?? 1) - 1;
        if (idx >= 0 && idx < 10 && b.username.trim()) {
          next[idx] = { slotIndex: idx + 1, username: b.username, password: next[idx].password };
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [snapshot.bots]);

  useEffect(() => {
    const bankUser = snapshot.bankBot?.username;
    if (!bankUser) return;
    setFlatDraft((prev) => (prev.bankUsername.trim() ? prev : { ...prev, bankUsername: bankUser }));
  }, [snapshot.bankBot?.username]);

  const handleAllowlistChanged = useCallback((nextUsers: AllowedAuthUser[]) => {
    setAllowedUsers((prev) =>
      prev.length === nextUsers.length && prev.every((u, idx) => u === nextUsers[idx])
        ? prev
        : nextUsers
    );
  }, []);

  const handleOpenAccessManager = useCallback(() => {
    setAccessOpen(true);
  }, []);

  const notify = useCallback((type: 'success' | 'error', message: string) => {
    if (type !== 'error') {
      return;
    }
    setToast({ type, message });
    setTimeout(() => {
      setToast((curr) => (curr?.message === message ? null : curr));
    }, 4000);
  }, []);

  async function handleAppLogout() {
    try {
      await apiRequest('/api/bots/disconnect-all', 'POST');
    } catch {
      // ignore
    }
    try {
      await apiRequest('/api/bank/logout', 'POST');
    } catch {
      // ignore
    }
    try {
      await apiRequest('/api/auth/logout', 'POST');
    } catch {
      // ignore
    } finally {
      setSlots(createDefaultSlots());
      setFlatDraft({
        bankUsername: '',
        bankPassword: '',
        bankPin: '',
        jumlahFlat: '3',
        pinTroop: '',
      });
      setAuthToken(null);
      setLocalAuthToken(null);
      setAuthUser(null);
      setIsOwner(false);
      setAccessOpen(false);
      void fetchAuthStatus();
    }
  }

  if (authChecking) {
    return (
      <div className={`min-h-screen flex items-center justify-center ${theme.pageBg}`}>
        <div className={`flex items-center gap-2.5 text-xs font-mono ${theme.textMuted}`}>
          <Loader2 className={`h-4 w-4 animate-spin ${theme.isDark ? 'text-[#D6F943]' : 'text-emerald-600'}`} />
          <span>Checking access lock...</span>
        </div>
      </div>
    );
  }

  if (!isAuthenticated) {
    return (
      <LoginGate
        theme={theme}
        allowedUsers={allowedUsers}
        initialNotice={lockNotice}
        onLoginSuccess={({ token, user, isOwner: ownerFlag }) => {
          setLockNotice(null);
          setAccessOpen(false);
          setAuthToken(token);
          setLocalAuthToken(token);
          setAuthUser(user);
          setIsOwner(ownerFlag);
        }}
      />
    );
  }

  return (
    <div className={`min-h-screen ${theme.pageBg}`}>
      <div className="mx-auto w-full max-w-[1100px] px-3 py-4 sm:px-6 sm:py-6 space-y-4">
        {/* Top Brand Header Card */}
        <header className={`flex items-center justify-between gap-2.5 sm:gap-4 rounded-2xl border px-3 py-2.5 sm:px-4 sm:py-3 ${theme.cardBg} ${theme.cardBorder}`}>
          <div className="flex items-center gap-3 sm:gap-3.5 min-w-0">
            <div className="flex h-14 w-14 sm:h-20 sm:w-20 shrink-0 items-center justify-center rounded-2xl border border-sky-500/30 bg-[#0A111F] p-1 overflow-hidden">
              <img
                src="/assets/aistudio/logo_e4115f8f.webp"
                alt="MigSock Logo"
                className="h-full w-full object-contain"
              />
            </div>
            <div className="min-w-0">
              <div className="font-display text-xl sm:text-2xl font-extrabold tracking-wide leading-tight truncate">
                MigSock
              </div>
              <div
                className={`mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[10px] sm:text-[11px] font-bold tracking-widest uppercase ${
                  theme.isDark ? 'text-[#D6F943]' : 'text-emerald-700'
                }`}
              >
                <span>MIGSOCK TEAM · V2</span>
                <span
                  className={`rounded px-1.5 py-0.5 font-mono text-[10px] lowercase ${
                    theme.isDark ? 'bg-sky-500/20 text-sky-300' : 'bg-sky-100 text-sky-800'
                  }`}
                >
                  @{authUser}
                </span>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {isOwner && (
              <button
                type="button"
                onClick={() => setAccessOpen(true)}
                className={`inline-flex h-11 items-center gap-1.5 rounded-xl border border-sky-500/35 px-3 text-[11px] font-extrabold uppercase tracking-wider transition-colors ${theme.darkBtn}`}
              >
                <Shield className={`h-4 w-4 ${theme.isDark ? 'text-[#D6F943]' : 'text-emerald-700'}`} />
                <span>LOCK</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => void handleAppLogout()}
              className={`inline-flex h-11 items-center gap-1.5 rounded-xl px-3 text-[11px] font-bold uppercase tracking-wider transition-colors ${theme.coralBtn}`}
            >
              <LogOut className="h-4 w-4" />
              <span className="hidden sm:inline">KELUAR</span>
            </button>
          </div>
        </header>

        {/* 4-Tab Segmented Bar: SETTING | DUEL | FLAT | JOURNAL */}
        <nav
          aria-label="Navigasi utama"
          className={`grid grid-cols-4 gap-1 sm:gap-1.5 rounded-2xl border p-1.5 ${theme.tabBarBg}`}
        >
          <button
            type="button"
            onClick={() => setActiveTab('setting')}
            className={`flex items-center justify-center gap-1.5 sm:gap-2 rounded-xl py-3 px-1 text-[11px] sm:text-xs font-bold tracking-wider uppercase transition-colors whitespace-nowrap shrink-0 ${
              activeTab === 'setting' ? theme.limeBtn : theme.tabInactive
            }`}
          >
            <Settings className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
            <span>SETTING</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('duel')}
            className={`flex items-center justify-center gap-1.5 sm:gap-2 rounded-xl py-3 px-1 text-[11px] sm:text-xs font-bold tracking-wider uppercase transition-colors whitespace-nowrap shrink-0 ${
              activeTab === 'duel' ? theme.limeBtn : theme.tabInactive
            }`}
          >
            <Swords className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
            <span>DUEL</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('flat')}
            className={`flex items-center justify-center gap-1.5 sm:gap-2 rounded-xl py-3 px-1 text-[11px] sm:text-xs font-bold tracking-wider uppercase transition-colors whitespace-nowrap shrink-0 ${
              activeTab === 'flat' ? theme.limeBtn : theme.tabInactive
            }`}
          >
            <TrendingUp className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
            <span>FLAT</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('journal')}
            className={`flex items-center justify-center gap-1.5 sm:gap-2 rounded-xl py-3 px-1 text-[11px] sm:text-xs font-bold tracking-wider uppercase transition-colors whitespace-nowrap shrink-0 ${
              activeTab === 'journal' ? theme.limeBtn : theme.tabInactive
            }`}
          >
            <BookOpen className="h-3.5 w-3.5 sm:h-4 sm:w-4" />
            <span>JOURNAL</span>
          </button>
        </nav>

        {/* Main Active Tab Content (kept mounted to preserve drafts & avoid remount lag) */}
        <main>
          <div className={activeTab === 'setting' ? '' : 'hidden'}>
            <SettingView
              isActive={activeTab === 'setting'}
              theme={theme}
              themeId={themeId}
              onChangeTheme={setThemeId}
              slots={slots}
              onChangeSlots={setSlots}
              bots={snapshot.bots}
              onNotify={notify}
              isOwner={isOwner}
              onOpenAccessManager={handleOpenAccessManager}
            />
          </div>

          <div className={activeTab === 'duel' ? '' : 'hidden'}>
            <DuelView
              isActive={activeTab === 'duel'}
              theme={theme}
              snapshot={snapshot}
              snapshotReceivedAtPerf={snapshotReceivedAtPerf}
              snapshotReceivedAtWall={snapshotReceivedAtWall}
              onNotify={notify}
            />
          </div>

          <div className={activeTab === 'flat' ? '' : 'hidden'}>
            <FlatView
              isActive={activeTab === 'flat'}
              theme={theme}
              snapshot={snapshot}
              draft={flatDraft}
              onChangeDraft={setFlatDraft}
              onNotify={notify}
            />
          </div>

          <div className={activeTab === 'journal' ? '' : 'hidden'}>
            <JournalView
              isActive={activeTab === 'journal'}
              theme={theme}
              authUser={authUser || ''}
              isOwner={isOwner}
              onNotify={notify}
            />
          </div>
        </main>
      </div>

      {/* Toast Notification */}
      {toast && (
        <div className="fixed bottom-4 left-4 right-4 sm:left-auto sm:right-4 z-[60] sm:max-w-sm">
          <div
            className={`flex items-start gap-2.5 rounded-xl border px-4 py-3 text-xs shadow-lg ${
              toast.type === 'success'
                ? 'border-emerald-700/80 bg-[#0D1E19] text-emerald-200'
                : 'border-rose-700/80 bg-[#231116] text-rose-200'
            }`}
          >
            {toast.type === 'success' ? (
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
            ) : (
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
            )}
            <span className="leading-relaxed">{toast.message}</span>
          </div>
        </div>
      )}

      {isOwner && (
        <AccessManagerModal
          open={accessOpen}
          onClose={() => setAccessOpen(false)}
          theme={theme}
          onAllowlistChanged={handleAllowlistChanged}
          onNotify={notify}
        />
      )}
      <OfflineIndicator />
    </div>
  );
}
