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

export async function apiRequest<T = unknown>(
  url: string,
  method: 'GET' | 'POST' | 'DELETE' = 'POST',
  body?: unknown
): Promise<T> {
  if (isApkLocalMode()) {
    return localApiRequest<T>(url, method, body, inMemoryAuthToken, () => {
      inMemoryAuthToken = null;
      unauthorizedHandler?.();
    });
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
    headers: Object.keys(headers).length > 0 ? headers : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  if (res.status === 401 && !url.startsWith('/api/auth/')) {
    inMemoryAuthToken = null;
    unauthorizedHandler?.();
  }

  const data = (await res.json()) as T & { ok?: boolean; error?: string };
  if (!res.ok || (typeof data === 'object' && data && data.ok === false)) {
    throw new Error(data?.error || `Permintaan gagal (${res.status})`);
  }
  return data;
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
    autoRejoin: true,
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
  const reconnectTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!enabled || !authToken) {
      setSnapshot(EMPTY_SNAPSHOT);
      setBridgeConnected(false);
      setLoading(false);
      return;
    }

    if (isApkLocalMode()) {
      setBridgeConnected(true);
      setLoading(false);
      return subscribeLocalEngine((snap) => {
        setSnapshotReceivedAtPerf(performance.now());
        setSnapshot(snap);
      });
    }

    let active = true;
    let ws: WebSocket | null = null;
    setLoading(true);

    apiRequest<EngineSnapshot>('/api/state', 'GET')
      .then((data) => {
        if (active && data && Array.isArray(data.bots)) {
          setSnapshotReceivedAtPerf(performance.now());
          setSnapshot(data);
          setLoading(false);
        }
      })
      .catch(() => {
        if (active) setLoading(false);
      });

    function connectBridge() {
      if (!active || !authToken) return;
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${protocol}//${window.location.host}/api/ws`;
      ws = new WebSocket(wsUrl);

      ws.onopen = () => {
        if (!active || !ws) return;
        ws.send(JSON.stringify({ type: 'auth', token: authToken }));
        setBridgeConnected(true);
        setLoading(false);
      };

      ws.onmessage = (event) => {
        if (!active) return;
        const recvPerf = performance.now();
        try {
          const parsed = JSON.parse(event.data as string) as {
            type?: string;
            data?: EngineSnapshot;
          };
          if (parsed.type === 'snapshot' && parsed.data) {
            setSnapshotReceivedAtPerf(recvPerf);
            setSnapshot(parsed.data);
          }
        } catch {
          // ignore malformed messages
        }
      };

      ws.onclose = (ev) => {
        if (!active) return;
        setBridgeConnected(false);
        if (ev.code === 4001) {
          inMemoryAuthToken = null;
          unauthorizedHandler?.();
          return;
        }
        reconnectTimer.current = setTimeout(connectBridge, 1500);
      };

      ws.onerror = () => {
        ws?.close();
      };
    }

    connectBridge();

    return () => {
      active = false;
      if (reconnectTimer.current) clearTimeout(reconnectTimer.current);
      ws?.close();
    };
  }, [enabled, authToken]);

  return { snapshot, snapshotReceivedAtPerf, bridgeConnected, loading };
}
