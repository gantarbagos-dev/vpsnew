import { useEffect, useRef, useState } from 'react';
import type { EngineSnapshot } from '../types';
import {
  isApkLocalMode,
  localApiRequest,
  subscribeLocalEngine,
  subscribeLocalJournalUpdates,
} from './localRuntime';

const AUTH_TOKEN_STORAGE_KEY = 'migsock_auth_token_v1';

function readStoredAuthToken(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const val = window.localStorage.getItem(AUTH_TOKEN_STORAGE_KEY);
    return val && val.trim().length > 0 ? val.trim() : null;
  } catch {
    return null;
  }
}

let inMemoryAuthToken: string | null = readStoredAuthToken();
let unauthorizedHandler: (() => void) | null = null;

export function setAuthToken(token: string | null): void {
  const clean = token && token.trim().length > 0 ? token.trim() : null;
  inMemoryAuthToken = clean;
  if (typeof window === 'undefined') return;
  try {
    if (clean) {
      window.localStorage.setItem(AUTH_TOKEN_STORAGE_KEY, clean);
    } else {
      window.localStorage.removeItem(AUTH_TOKEN_STORAGE_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

export function getAuthToken(): string | null {
  return inMemoryAuthToken;
}

export function setUnauthorizedHandler(fn: (() => void) | null): void {
  unauthorizedHandler = fn;
}

type SnapshotListener = (snapshot: EngineSnapshot) => void;
const snapshotListeners = new Set<SnapshotListener>();

type PostActionSyncListener = (durationMs: number) => void;
const postActionSyncListeners = new Set<PostActionSyncListener>();

type JournalUpdateListener = () => void;
const journalUpdateListeners = new Set<JournalUpdateListener>();

export function subscribeJournalUpdates(listener: JournalUpdateListener): () => void {
  journalUpdateListeners.add(listener);
  return () => {
    journalUpdateListeners.delete(listener);
  };
}

function emitJournalUpdated(): void {
  for (const listener of journalUpdateListeners) {
    try {
      listener();
    } catch {
      // ignore listener errors
    }
  }
}

export function pushEngineSnapshot(snapshot: EngineSnapshot): void {
  for (const listener of snapshotListeners) {
    try {
      listener(snapshot);
    } catch {
      // ignore listener errors
    }
  }
}

function triggerPostActionSync(durationMs = 2400): void {
  for (const listener of postActionSyncListeners) {
    try {
      listener(durationMs);
    } catch {
      // ignore listener errors
    }
  }
}

function shouldTriggerPostActionSync(url: string, method: 'GET' | 'POST' | 'DELETE'): boolean {
  if (method !== 'POST') return false;
  const pathname = url.split('?')[0];
  if (
    pathname === '/api/troops/login-all' ||
    pathname === '/api/bots' ||
    pathname === '/api/bots/connect-all' ||
    pathname === '/api/bots/ping' ||
    pathname === '/api/bank/login' ||
    pathname === '/api/rooms/join' ||
    pathname === '/api/rooms/leave' ||
    pathname === '/api/rooms/participants' ||
    pathname === '/api/wallet/balance' ||
    pathname === '/api/wallet/transfer' ||
    pathname === '/api/flat/run' ||
    pathname === '/api/flat/even-out' ||
    pathname === '/api/duel/kick-all' ||
    pathname === '/api/duel/stop' ||
    pathname === '/api/duel/countdown/reset' ||
    pathname === '/api/duel/countdown/trigger' ||
    pathname === '/api/duel/calibrate' ||
    pathname === '/api/duel/calibrate/stop'
  ) {
    return true;
  }
  return /^\/api\/bots\/[^/]+\/connect$/.test(pathname);
}

export async function apiRequest<T = unknown>(
  url: string,
  method: 'GET' | 'POST' | 'DELETE' = 'POST',
  body?: unknown
): Promise<T> {
  if (isApkLocalMode()) {
    const localRes = await localApiRequest<T>(url, method, body, inMemoryAuthToken, () => {
      inMemoryAuthToken = null;
      unauthorizedHandler?.();
    });
    if (
      localRes &&
      typeof localRes === 'object' &&
      'snapshot' in localRes &&
      (localRes as { snapshot?: unknown }).snapshot &&
      Array.isArray(((localRes as { snapshot?: EngineSnapshot }).snapshot)?.bots)
    ) {
      pushEngineSnapshot((localRes as { snapshot: EngineSnapshot }).snapshot);
    }
    return localRes;
  }

  const headers: Record<string, string> = {};
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (inMemoryAuthToken) {
    headers['Authorization'] = `Bearer ${inMemoryAuthToken}`;
  }

  const res = await fetch(url, {
    method,
    cache: 'no-store',
    headers: Object.keys(headers).length > 0 ? headers : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  if (res.status === 401 && !url.startsWith('/api/auth/')) {
    inMemoryAuthToken = null;
    unauthorizedHandler?.();
  }

  const data = (await res.json()) as T & {
    ok?: boolean;
    error?: string;
    snapshot?: EngineSnapshot;
  };
  if (!res.ok || (typeof data === 'object' && data && data.ok === false)) {
    throw new Error(data?.error || `Permintaan gagal (${res.status})`);
  }
  if (
    data &&
    typeof data === 'object' &&
    data.snapshot &&
    Array.isArray(data.snapshot.bots)
  ) {
    pushEngineSnapshot(data.snapshot);
  }
  if (shouldTriggerPostActionSync(url, method)) {
    triggerPostActionSync(2400);
  }
  return data;
}

let inFlightRefreshPromise: Promise<EngineSnapshot | null> | null = null;

export async function refreshEngineSnapshot(): Promise<EngineSnapshot | null> {
  if (!inMemoryAuthToken) return null;
  if (inFlightRefreshPromise) return inFlightRefreshPromise;
  inFlightRefreshPromise = apiRequest<EngineSnapshot>('/api/state', 'GET')
    .then((snap) => {
      if (snap && Array.isArray(snap.bots)) {
        pushEngineSnapshot(snap);
        return snap;
      }
      return null;
    })
    .catch(() => null)
    .finally(() => {
      inFlightRefreshPromise = null;
    });
  return inFlightRefreshPromise;
}

const EMPTY_SNAPSHOT: EngineSnapshot = {
  bots: [],
  bankBot: null,
  duelConfig: {
    arenaRoom: '',
    autoListMs: 60000,
    autoListEnabled: false,
    timerKickAllMs: 850,
    kickLimit: 50,
    delaySocketMs: 10,
    delayTargetMs: 10,
    loopCount: 50,
    autoLoop: false,
    targetOrder: 'ascending',
    kickMethod: 'parallel',
    socketDelayApply: 1,
    targetDelayApply: 1,
    rejectIsolationEnabled: true,
    rejectCooldownMs: 500,
    autoRejoin: false,
    suicideEnabled: false,
    suicideFirstEnabled: true,
    suicideSecondEnabled: true,
    suicideTarget1Username: '',
    suicideTarget2Username: '',
    suicideMaxTargets: 2,
    targets: [],
    whitelist: [],
  },
  duelRun: {
    running: false,
    sent: 0,
    limit: 50,
    currentLoop: 0,
    totalLoops: 0,
    autoLoop: false,
    startedAt: null,
  },
  duelStats: {
    totalVotesSent: 0,
    jobsSucceeded: 0,
    jobsFailed: 0,
    targetsKickedObserved: 0,
    squadRejoins: 0,
  },
  kickedTargets: [],
  suicideState: {
    enabled: false,
    firstEnabled: true,
    secondEnabled: true,
    target1Username: '',
    target2Username: '',
    maxTargets: 2,
    room: '',
    detectedTargets: [],
    suicidedTargets: [],
    blockedReason: null,
    updatedAtMs: null,
  },
  kickCountdown: {
    active: false,
    room: '',
    durationMs: 0,
    startedAtMs: 0,
    endsAtMs: 0,
    remainingMs: null,
    statusMessage: '',
    kickTriggered: false,
    serverSynced: false,
    serverClockOffsetMs: 0,
    accumulatedDelayMs: 0,
    checkedDelayCheckpoints: [],
    snapshotSentAtMs: 0,
  },
  lastDuelAnalysis: null,
  flatRun: {
    running: false,
    mode: 'idle',
    progress: 0,
    total: 0,
    totalSent: 0,
    succeeded: 0,
    failed: 0,
    rows: [],
  },
  participantsByRoom: {},
  roomEvents: [],
  jobs: [],
  logs: [],
};

export function useMigEngine(enabled: boolean, authToken: string | null) {
  const [snapshotState, setSnapshotState] = useState<{
    snapshot: EngineSnapshot;
    receivedAtPerf: number;
    receivedAtWall: number;
  }>(() => ({
    snapshot: EMPTY_SNAPSHOT,
    receivedAtPerf: performance.now(),
    receivedAtWall: Date.now(),
  }));
  const [bridgeConnected, setBridgeConnected] = useState(false);
  const [loading, setLoading] = useState(false);
  const wsOpenRef = useRef(false);
  const lastWsMessageAtWallRef = useRef(0);
  const lastWsSnapshotAtWallRef = useRef(0);
  const lastAppliedInstanceIdRef = useRef<string | null>(null);
  const lastAppliedSeqRef = useRef<number>(0);

  useEffect(() => {
    if (!enabled || !authToken) {
      wsOpenRef.current = false;
      lastWsMessageAtWallRef.current = 0;
      lastWsSnapshotAtWallRef.current = 0;
      lastAppliedInstanceIdRef.current = null;
      lastAppliedSeqRef.current = 0;
      setSnapshotState({
        snapshot: EMPTY_SNAPSHOT,
        receivedAtPerf: performance.now(),
        receivedAtWall: Date.now(),
      });
      setBridgeConnected(false);
      setLoading(false);
      return;
    }

    const applySnapshot = (
      snap: EngineSnapshot,
      recvPerf = performance.now(),
      recvWall = Date.now()
    ) => {
      if (snap.engineInstanceId && typeof snap.snapshotSeq === 'number') {
        if (
          snap.engineInstanceId === lastAppliedInstanceIdRef.current &&
          snap.snapshotSeq < lastAppliedSeqRef.current
        ) {
          return;
        }
        lastAppliedInstanceIdRef.current = snap.engineInstanceId;
        lastAppliedSeqRef.current = snap.snapshotSeq;
      }
      setSnapshotState({
        snapshot: snap,
        receivedAtPerf: recvPerf,
        receivedAtWall: recvWall,
      });
    };

    snapshotListeners.add(applySnapshot);

    if (isApkLocalMode()) {
      wsOpenRef.current = true;
      setBridgeConnected(true);
      setLoading(false);
      const unsubLocal = subscribeLocalEngine(applySnapshot);
      const unsubJournal = subscribeLocalJournalUpdates(emitJournalUpdated);
      return () => {
        wsOpenRef.current = false;
        snapshotListeners.delete(applySnapshot);
        unsubLocal();
        unsubJournal();
      };
    }

    let active = true;
    let ws: WebSocket | null = null;
    let pingInterval: ReturnType<typeof setInterval> | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let pongWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
    let reconnectAttempts = 0;
    let hadConnectedOnce = false;
    let lastFetchAtWall = 0;
    wsOpenRef.current = false;
    lastWsMessageAtWallRef.current = 0;
    setLoading(true);

    const clearHeartbeat = () => {
      if (pingInterval) {
        clearInterval(pingInterval);
        pingInterval = null;
      }
      if (pongWatchdogTimer) {
        clearTimeout(pongWatchdogTimer);
        pongWatchdogTimer = null;
      }
    };

    const clearReconnectTimer = () => {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
    };

    const fetchState = (force = false) => {
      const nowWall = Date.now();
      if (!force && nowWall - lastFetchAtWall < 1200) {
        return;
      }
      lastFetchAtWall = nowWall;
      apiRequest<EngineSnapshot>('/api/state', 'GET')
        .then((data) => {
          if (active && data && Array.isArray(data.bots)) {
            applySnapshot(data);
            setLoading(false);
          }
        })
        .catch(() => {
          if (active) setLoading(false);
        });
    };

    const sendHeartbeatPing = (verifyAlive = false) => {
      if (!active || !ws || ws.readyState !== WebSocket.OPEN) return;
      const pingSentWall = Date.now();
      try {
        ws.send(JSON.stringify({ type: 'ping' }));
      } catch {
        try {
          ws.close();
        } catch {
          // ignore
        }
        return;
      }
      if (verifyAlive) {
        if (pongWatchdogTimer) clearTimeout(pongWatchdogTimer);
        const targetSocket = ws;
        pongWatchdogTimer = setTimeout(() => {
          pongWatchdogTimer = null;
          if (!active || ws !== targetSocket) return;
          if (lastWsMessageAtWallRef.current < pingSentWall) {
            try {
              targetSocket.close();
            } catch {
              // ignore
            }
          }
        }, 1800);
      }
    };

    const scheduleReconnect = (immediate = false) => {
      if (!active || !authToken || reconnectTimer) return;
      const delayMs = immediate
        ? 150
        : Math.min(4000, 400 * Math.pow(2, Math.min(4, reconnectAttempts)));
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (!active) return;
        reconnectAttempts += 1;
        connectBridge();
      }, delayMs);
    };

    fetchState(true);

    function connectBridge() {
      if (!active || !authToken) return;
      if (
        ws &&
        (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)
      ) {
        return;
      }
      clearReconnectTimer();
      clearHeartbeat();
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${protocol}//${window.location.host}/api/ws`;
      const socket = new WebSocket(wsUrl);
      ws = socket;

      socket.onopen = () => {
        if (!active || ws !== socket) return;
        const isReconnect = hadConnectedOnce;
        hadConnectedOnce = true;
        reconnectAttempts = 0;
        wsOpenRef.current = true;
        lastWsMessageAtWallRef.current = Date.now();
        socket.send(JSON.stringify({ type: 'auth', token: authToken }));
        setBridgeConnected(true);
        setLoading(false);
        pingInterval = setInterval(() => sendHeartbeatPing(true), 12000);
        if (isReconnect || Date.now() - lastFetchAtWall > 800) {
          fetchState(true);
        }
      };

      socket.onmessage = (event) => {
        if (!active || ws !== socket) return;
        const recvPerf = performance.now();
        const recvWall = Date.now();
        lastWsMessageAtWallRef.current = recvWall;
        if (pongWatchdogTimer) {
          clearTimeout(pongWatchdogTimer);
          pongWatchdogTimer = null;
        }
        try {
          const parsed = JSON.parse(event.data as string) as {
            type?: string;
            data?: EngineSnapshot;
          };
          if (parsed.type === 'snapshot' && parsed.data) {
            lastWsSnapshotAtWallRef.current = recvWall;
            applySnapshot(parsed.data, recvPerf, recvWall);
          } else if (parsed.type === 'journal_updated') {
            emitJournalUpdated();
          }
        } catch {
          // ignore malformed messages
        }
      };

      socket.onclose = (ev) => {
        if (ws === socket) {
          wsOpenRef.current = false;
          clearHeartbeat();
          ws = null;
        }
        if (!active) return;
        setBridgeConnected(false);
        if (ev.code === 4001) {
          inMemoryAuthToken = null;
          unauthorizedHandler?.();
          return;
        }
        if (typeof document === 'undefined' || document.visibilityState === 'visible') {
          scheduleReconnect(false);
        }
      };

      socket.onerror = () => {
        try {
          socket.close();
        } catch {
          // ignore
        }
      };
    }

    const onVisibleOrFocused = () => {
      if (!active) return;
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
        return;
      }
      if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
        reconnectAttempts = 0;
        clearReconnectTimer();
        connectBridge();
        fetchState(true);
        return;
      }
      if (ws.readyState === WebSocket.OPEN) {
        const msSinceLastWsMsg = Date.now() - lastWsMessageAtWallRef.current;
        if (msSinceLastWsMsg > 1800) {
          sendHeartbeatPing(true);
          fetchState(true);
        }
      } else {
        fetchState();
      }
    };

    const onOnline = () => {
      if (!active) return;
      reconnectAttempts = 0;
      clearReconnectTimer();
      connectBridge();
      fetchState(true);
    };

    window.addEventListener('focus', onVisibleOrFocused);
    window.addEventListener('pageshow', onVisibleOrFocused);
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisibleOrFocused);

    connectBridge();

    return () => {
      active = false;
      wsOpenRef.current = false;
      snapshotListeners.delete(applySnapshot);
      window.removeEventListener('focus', onVisibleOrFocused);
      window.removeEventListener('pageshow', onVisibleOrFocused);
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisibleOrFocused);
      clearReconnectTimer();
      clearHeartbeat();
      try {
        ws?.close();
      } catch {
        // ignore
      }
      ws = null;
    };
  }, [enabled, authToken]);

  const snapshot = snapshotState.snapshot;
  const hasPendingTransition =
    snapshot.bots.some((b) => b.status === 'connecting' || b.status === 'authenticating') ||
    snapshot.bankBot?.status === 'connecting' ||
    snapshot.bankBot?.status === 'authenticating' ||
    snapshot.duelRun.running ||
    snapshot.flatRun.running ||
    snapshot.kickCountdown.active;

  const hasReadySession =
    snapshot.bots.some((b) => b.status === 'ready') || snapshot.bankBot?.status === 'ready';

  const [postActionSyncActive, setPostActionSyncActive] = useState(false);
  const postActionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevPendingTransitionRef = useRef(false);

  useEffect(() => {
    if (!enabled || !authToken || isApkLocalMode()) {
      setPostActionSyncActive(false);
      if (postActionTimerRef.current) {
        clearTimeout(postActionTimerRef.current);
        postActionTimerRef.current = null;
      }
      return;
    }

    const activateBurst = (durationMs: number) => {
      setPostActionSyncActive(true);
      if (postActionTimerRef.current) {
        clearTimeout(postActionTimerRef.current);
      }
      postActionTimerRef.current = setTimeout(() => {
        postActionTimerRef.current = null;
        setPostActionSyncActive(false);
      }, durationMs);
    };

    postActionSyncListeners.add(activateBurst);
    return () => {
      postActionSyncListeners.delete(activateBurst);
      if (postActionTimerRef.current) {
        clearTimeout(postActionTimerRef.current);
        postActionTimerRef.current = null;
      }
    };
  }, [enabled, authToken]);

  useEffect(() => {
    const wasPending = prevPendingTransitionRef.current;
    prevPendingTransitionRef.current = hasPendingTransition;
    if (wasPending && !hasPendingTransition && enabled && authToken && !isApkLocalMode()) {
      triggerPostActionSync(1200);
    }
  }, [hasPendingTransition, enabled, authToken]);

  const needsActiveSync =
    hasPendingTransition || postActionSyncActive || (!bridgeConnected && hasReadySession);

  useEffect(() => {
    if (!enabled || !authToken || isApkLocalMode()) {
      return;
    }
    // When WebSocket bridge is open & idle, rely on WS push + 12s ping/pong heartbeat
    // with only a rare safety poll if WS has been completely silent > 14s.
    const isUrgent = hasPendingTransition || postActionSyncActive;
    if (!needsActiveSync && !bridgeConnected) {
      return;
    }

    let cancelled = false;
    let inFlight = false;
    const pollMs = bridgeConnected
      ? isUrgent
        ? 1500
        : 15000
      : isUrgent
        ? 750
        : 1500;

    const syncIfStale = () => {
      if (cancelled || inFlight) return;
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      const nowWall = Date.now();
      if (wsOpenRef.current) {
        if (isUrgent) {
          if (nowWall - lastWsSnapshotAtWallRef.current < 1400) return;
        } else {
          if (nowWall - lastWsMessageAtWallRef.current < 14000) return;
        }
      }
      inFlight = true;
      refreshEngineSnapshot().finally(() => {
        inFlight = false;
      });
    };

    const initialDelayMs = bridgeConnected ? (isUrgent ? 900 : 15000) : 400;
    const initialTimer = setTimeout(syncIfStale, initialDelayMs);
    const pollInterval = setInterval(syncIfStale, pollMs);

    return () => {
      cancelled = true;
      clearTimeout(initialTimer);
      clearInterval(pollInterval);
    };
  }, [enabled, authToken, needsActiveSync, hasPendingTransition, postActionSyncActive, bridgeConnected]);

  return {
    snapshot,
    snapshotReceivedAtPerf: snapshotState.receivedAtPerf,
    snapshotReceivedAtWall: snapshotState.receivedAtWall,
    bridgeConnected,
    loading,
  };
}
