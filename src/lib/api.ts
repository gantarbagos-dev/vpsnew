import { useEffect, useRef, useState } from 'react';
import type { EngineSnapshot } from '../types';
import {
  isApkLocalMode,
  localApiRequest,
  subscribeLocalEngine,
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

export function pushEngineSnapshot(snapshot: EngineSnapshot): void {
  for (const listener of snapshotListeners) {
    try {
      listener(snapshot);
    } catch {
      // ignore listener errors
    }
  }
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
  return data;
}

export async function refreshEngineSnapshot(): Promise<EngineSnapshot | null> {
  if (!inMemoryAuthToken) return null;
  try {
    const snap = await apiRequest<EngineSnapshot>('/api/state', 'GET');
    if (snap && Array.isArray(snap.bots)) {
      pushEngineSnapshot(snap);
      return snap;
    }
  } catch {
    // ignore transient refresh failure
  }
  return null;
}

const EMPTY_SNAPSHOT: EngineSnapshot = {
  bots: [],
  bankBot: null,
  duelConfig: {
    arenaRoom: '',
    autoListMs: 60000,
    autoListEnabled: false,
    timerKickAllMs: 100,
    kickLimit: 49,
    delaySocketMs: 10,
    delayTargetMs: 10,
    loopCount: 50,
    targetOrder: 'ascending',
    autoRejoin: false,
    targets: [],
    whitelist: [],
  },
  duelRun: {
    running: false,
    sent: 0,
    limit: 49,
    currentLoop: 0,
    totalLoops: 0,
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
  const [snapshot, setSnapshot] = useState<EngineSnapshot>(EMPTY_SNAPSHOT);
  const [snapshotReceivedAtPerf, setSnapshotReceivedAtPerf] = useState<number>(() =>
    performance.now()
  );
  const [bridgeConnected, setBridgeConnected] = useState(false);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!enabled || !authToken) {
      setSnapshot(EMPTY_SNAPSHOT);
      setBridgeConnected(false);
      setLoading(false);
      return;
    }

    const applySnapshot = (snap: EngineSnapshot) => {
      setSnapshotReceivedAtPerf(performance.now());
      setSnapshot(snap);
    };

    snapshotListeners.add(applySnapshot);

    if (isApkLocalMode()) {
      setBridgeConnected(true);
      setLoading(false);
      const unsubLocal = subscribeLocalEngine(applySnapshot);
      return () => {
        snapshotListeners.delete(applySnapshot);
        unsubLocal();
      };
    }

    let active = true;
    let ws: WebSocket | null = null;
    let pingInterval: ReturnType<typeof setInterval> | null = null;
    let lastFetchAtPerf = 0;
    let lastWsSnapshotAtPerf = 0;
    setLoading(true);

    const clearHeartbeat = () => {
      if (pingInterval) {
        clearInterval(pingInterval);
        pingInterval = null;
      }
    };

    const fetchState = (force = false) => {
      const nowPerf = performance.now();
      if (!force && nowPerf - lastFetchAtPerf < 1500) {
        return;
      }
      lastFetchAtPerf = nowPerf;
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

    const sendHeartbeatPing = () => {
      if (!active || !ws || ws.readyState !== WebSocket.OPEN) return;
      try {
        ws.send(JSON.stringify({ type: 'ping' }));
      } catch {
        // ignore
      }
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
      clearHeartbeat();
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${protocol}//${window.location.host}/api/ws`;
      const socket = new WebSocket(wsUrl);
      ws = socket;

      socket.onopen = () => {
        if (!active || ws !== socket) return;
        socket.send(JSON.stringify({ type: 'auth', token: authToken }));
        setBridgeConnected(true);
        setLoading(false);
        pingInterval = setInterval(sendHeartbeatPing, 20000);
      };

      socket.onmessage = (event) => {
        if (!active || ws !== socket) return;
        const recvPerf = performance.now();
        try {
          const parsed = JSON.parse(event.data as string) as {
            type?: string;
            data?: EngineSnapshot;
          };
          if (parsed.type === 'snapshot' && parsed.data) {
            lastWsSnapshotAtPerf = recvPerf;
            setSnapshotReceivedAtPerf(recvPerf);
            setSnapshot(parsed.data);
          }
        } catch {
          // ignore malformed messages
        }
      };

      socket.onclose = (ev) => {
        if (ws === socket) {
          clearHeartbeat();
          ws = null;
        }
        if (!active) return;
        setBridgeConnected(false);
        if (ev.code === 4001) {
          inMemoryAuthToken = null;
          unauthorizedHandler?.();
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
      if (!active || document.visibilityState !== 'visible') return;
      const wsHealthyRecently =
        ws?.readyState === WebSocket.OPEN &&
        performance.now() - lastWsSnapshotAtPerf < 2500;
      if (!wsHealthyRecently) {
        fetchState();
      }
    };

    window.addEventListener('focus', onVisibleOrFocused);
    document.addEventListener('visibilitychange', onVisibleOrFocused);

    connectBridge();

    return () => {
      active = false;
      snapshotListeners.delete(applySnapshot);
      window.removeEventListener('focus', onVisibleOrFocused);
      document.removeEventListener('visibilitychange', onVisibleOrFocused);
      clearHeartbeat();
      try {
        ws?.close();
      } catch {
        // ignore
      }
      ws = null;
    };
  }, [enabled, authToken]);

  return { snapshot, snapshotReceivedAtPerf, bridgeConnected, loading };
}
