import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  ChevronDown,
  ChevronUp,
  Globe,
  Loader2,
  Lock,
  RefreshCw,
  Search,
  StickyNote,
  Trash2,
  Trophy,
  Users,
} from 'lucide-react';
import type {
  AllowedAuthUser,
  JournalVisibility,
  TeamJournalEntry,
  TeamJournalOutcome,
  TeamJournalResponse,
} from '../types';
import type { UiThemeTokens } from '../lib/themes';
import { apiRequest, subscribeJournalUpdates } from '../lib/api';

interface JournalViewProps {
  isActive: boolean;
  theme: UiThemeTokens;
  authUser: AllowedAuthUser;
  isOwner: boolean;
  onNotify: (type: 'success' | 'error', message: string) => void;
}

type OutcomeFilter = 'all' | TeamJournalOutcome;

function formatClock(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '-';
  try {
    return new Date(ms).toLocaleString('id-ID', {
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return new Date(ms).toISOString();
  }
}

function formatRelative(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '-';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return `${diffSec}d lalu`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m lalu`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}j lalu`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}h lalu`;
}

function formatSignedMs(val: number | null | undefined): string {
  if (typeof val !== 'number' || !Number.isFinite(val)) return '-';
  const rounded = Math.round(val * 10) / 10;
  return `${rounded >= 0 ? '+' : ''}${rounded}ms`;
}

export const JournalView: React.FC<JournalViewProps> = ({
  isActive,
  theme,
  authUser,
  isOwner,
  onNotify,
}) => {
  const [data, setData] = useState<TeamJournalResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [selectedUser, setSelectedUser] = useState<string>('all');
  const [outcomeFilter, setOutcomeFilter] = useState<OutcomeFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [confirmClearScope, setConfirmClearScope] = useState<'none' | 'filtered' | 'all'>('none');
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState('');
  const [busyAction, setBusyAction] = useState(false);
  const [updatingVisibility, setUpdatingVisibility] = useState(false);

  const inFlightRef = useRef(false);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const fetchJournal = useCallback(
    async (silent = false) => {
      if (inFlightRef.current) return;
      inFlightRef.current = true;
      if (!silent) setRefreshing(true);
      try {
        const res = await apiRequest<TeamJournalResponse>('/api/journal', 'GET');
        setData(res);
      } catch (err) {
        if (!silent) {
          onNotify('error', (err as Error).message || 'Gagal memuat Journal Team.');
        }
      } finally {
        inFlightRef.current = false;
        setLoading(false);
        setRefreshing(false);
      }
    },
    [onNotify]
  );

  useEffect(() => {
    void fetchJournal(true);
  }, [fetchJournal]);

  useEffect(() => {
    if (isActive) {
      void fetchJournal(true);
    }
  }, [isActive, fetchJournal]);

  useEffect(() => {
    const unsub = subscribeJournalUpdates(() => {
      if (refreshTimerRef.current) {
        clearTimeout(refreshTimerRef.current);
      }
      refreshTimerRef.current = setTimeout(() => {
        refreshTimerRef.current = null;
        void fetchJournal(true);
      }, 220);
    });
    return () => {
      unsub();
      if (refreshTimerRef.current) {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
    };
  }, [fetchJournal]);

  useEffect(() => {
    if (selectedUser === 'all' || !data?.userStats) return;
    const stillVisible = data.userStats.some((u) => u.username === selectedUser);
    if (!stillVisible) {
      setSelectedUser('all');
    }
  }, [data?.userStats, selectedUser]);

  const myVisibility: JournalVisibility =
    data?.myVisibility ?? (isOwner ? 'private' : 'public');

  const filteredEntries = useMemo(() => {
    const entries = data?.entries ?? [];
    const q = searchQuery.trim().toLowerCase();
    return entries.filter((entry) => {
      if (selectedUser !== 'all' && entry.username !== selectedUser) return false;
      if (outcomeFilter !== 'all' && entry.outcome !== outcomeFilter) return false;
      if (q) {
        const hay = [
          entry.username,
          entry.room,
          entry.headline,
          entry.note ?? '',
          ...entry.enemyKickedNames,
          ...entry.squadKickedNames,
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [data?.entries, selectedUser, outcomeFilter, searchQuery]);

  const teamTotals = data?.teamTotals ?? {
    totalMatches: 0,
    wins: 0,
    losses: 0,
    draws: 0,
    activeUsers: 0,
    totalEnemyKicked: 0,
    totalSquadKicked: 0,
  };

  const teamWinRate = useMemo(() => {
    const scored = teamTotals.wins + teamTotals.losses + teamTotals.draws;
    return scored > 0 ? Math.round((teamTotals.wins / scored) * 100) : 0;
  }, [teamTotals]);

  async function handleDeleteEntry(entry: TeamJournalEntry) {
    if (busyAction) return;
    setBusyAction(true);
    try {
      await apiRequest(`/api/journal/${encodeURIComponent(entry.id)}`, 'DELETE');
      setConfirmDeleteId(null);
      await fetchJournal(true);
    } catch (err) {
      onNotify('error', (err as Error).message || 'Gagal menghapus riwayat.');
    } finally {
      setBusyAction(false);
    }
  }

  async function handleClear(scope: 'filtered' | 'all') {
    if (busyAction) return;
    setBusyAction(true);
    try {
      const targetUsername =
        scope === 'filtered'
          ? selectedUser !== 'all'
            ? selectedUser
            : isOwner
              ? undefined
              : authUser
          : isOwner
            ? undefined
            : authUser;
      await apiRequest('/api/journal/clear', 'POST', {
        username: targetUsername,
      });
      setConfirmClearScope('none');
      await fetchJournal(true);
    } catch (err) {
      onNotify('error', (err as Error).message || 'Gagal membersihkan riwayat.');
    } finally {
      setBusyAction(false);
    }
  }

  async function handleSaveNote(entry: TeamJournalEntry) {
    if (busyAction) return;
    setBusyAction(true);
    try {
      await apiRequest('/api/journal/note', 'POST', {
        id: entry.id,
        note: noteDraft,
      });
      setEditingNoteId(null);
      setNoteDraft('');
      await fetchJournal(true);
    } catch (err) {
      onNotify('error', (err as Error).message || 'Gagal menyimpan catatan.');
    } finally {
      setBusyAction(false);
    }
  }

  async function handleSetVisibility(nextVisibility: JournalVisibility) {
    if (updatingVisibility || nextVisibility === myVisibility) return;
    setUpdatingVisibility(true);
    try {
      await apiRequest('/api/journal/visibility', 'POST', {
        visibility: nextVisibility,
      });
      await fetchJournal(true);
    } catch (err) {
      onNotify('error', (err as Error).message || 'Gagal mengubah visibilitas jurnal.');
    } finally {
      setUpdatingVisibility(false);
    }
  }

  function getOutcomeBadge(outcome: TeamJournalOutcome): { label: string; cls: string } {
    if (outcome === 'win') {
      return {
        label: 'MENANG',
        cls: theme.isDark
          ? 'border-emerald-500/45 bg-emerald-500/15 text-emerald-300'
          : 'border-emerald-300 bg-emerald-50 text-emerald-700',
      };
    }
    if (outcome === 'loss') {
      return {
        label: 'KALAH',
        cls: theme.isDark
          ? 'border-rose-500/45 bg-rose-500/15 text-rose-300'
          : 'border-rose-300 bg-rose-50 text-rose-700',
      };
    }
    if (outcome === 'draw') {
      return {
        label: 'IMBANG',
        cls: theme.isDark
          ? 'border-amber-500/45 bg-amber-500/15 text-amber-300'
          : 'border-amber-300 bg-amber-50 text-amber-700',
      };
    }
    return {
      label: 'SELESAI',
      cls: theme.isDark
        ? 'border-slate-600/60 bg-slate-800/70 text-slate-300'
        : 'border-slate-300 bg-slate-100 text-slate-700',
    };
  }

  const canClear =
    isOwner || (data?.entries.some((e) => e.username === authUser) ?? false);

  return (
    <div className="space-y-4">
      {/* Header & Team Summary */}
      <section className={`rounded-2xl border p-4 space-y-4 ${theme.cardBg} ${theme.cardBorder}`}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div
              className={`flex h-9 w-9 items-center justify-center rounded-xl border ${
                theme.isDark
                  ? 'border-[#D6F943]/30 bg-[#D6F943]/10 text-[#D6F943]'
                  : 'border-emerald-300 bg-emerald-50 text-emerald-700'
              }`}
            >
              <BookOpen className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-extrabold tracking-wider uppercase">
                JOURNAL TEAM
              </h2>
              <p className={`text-[11px] ${theme.textMuted}`}>
                Rekap otomatis hasil duel &amp; setting semua anggota team
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={refreshing}
              onClick={() => void fetchJournal(false)}
              className={`inline-flex h-9 items-center gap-1.5 rounded-xl px-3 text-[11px] font-bold uppercase tracking-wider transition-colors disabled:opacity-50 ${theme.darkBtn}`}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
              <span>REFRESH</span>
            </button>

            {canClear && teamTotals.totalMatches > 0 && (
              confirmClearScope === 'none' ? (
                <button
                  type="button"
                  onClick={() =>
                    setConfirmClearScope(
                      selectedUser !== 'all' && (isOwner || selectedUser === authUser)
                        ? 'filtered'
                        : 'all'
                    )
                  }
                  className={`inline-flex h-9 items-center gap-1.5 rounded-xl border px-3 text-[11px] font-bold uppercase tracking-wider transition-colors ${
                    theme.isDark
                      ? 'border-rose-500/35 bg-rose-950/35 text-rose-300 hover:bg-rose-950/60'
                      : 'border-rose-300 bg-rose-50 text-rose-700 hover:bg-rose-100'
                  }`}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>
                    {selectedUser !== 'all' && (isOwner || selectedUser === authUser)
                      ? `HAPUS @${selectedUser}`
                      : isOwner
                        ? 'RESET SEMUA'
                        : 'HAPUS PUNYA SAYA'}
                  </span>
                </button>
              ) : (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={busyAction}
                    onClick={() => void handleClear(confirmClearScope)}
                    className={`inline-flex h-9 items-center gap-1 rounded-xl px-3 text-[11px] font-bold uppercase tracking-wider ${theme.coralBtn}`}
                  >
                    <span>YA, HAPUS</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmClearScope('none')}
                    className={`inline-flex h-9 items-center rounded-xl px-2.5 text-[11px] font-bold uppercase ${theme.darkBtn}`}
                  >
                    BATAL
                  </button>
                </div>
              )
            )}
          </div>
        </div>

        {/* My Journal Visibility Control */}
        <div
          className={`flex flex-wrap items-center justify-between gap-2.5 rounded-xl border px-3 py-2.5 ${theme.inputBg} ${theme.inputBorder}`}
        >
          <div className="flex items-center gap-2 min-w-0">
            {myVisibility === 'private' ? (
              <Lock className={`h-4 w-4 shrink-0 ${theme.isDark ? 'text-amber-400' : 'text-amber-600'}`} />
            ) : (
              <Globe className={`h-4 w-4 shrink-0 ${theme.isDark ? 'text-emerald-400' : 'text-emerald-700'}`} />
            )}
            <div className="min-w-0">
              <div className="text-[11px] font-extrabold uppercase tracking-wider">
                VISIBILITAS JURNAL SAYA (@{authUser})
              </div>
              <div className={`text-[10px] ${theme.textMuted}`}>
                {myVisibility === 'private'
                  ? 'Privat — hanya Anda yang dapat melihat rekap & statistik jurnal Anda'
                  : 'Publik — anggota team lain dapat melihat rekap pertandingan Anda'}
              </div>
            </div>
          </div>

          <div
            role="radiogroup"
            aria-label="Visibilitas Jurnal Saya"
            className={`grid grid-cols-2 gap-1 rounded-xl border p-1 shrink-0 ${theme.cardBg} ${theme.cardBorder}`}
          >
            <button
              type="button"
              role="radio"
              aria-checked={myVisibility === 'public'}
              disabled={updatingVisibility}
              onClick={() => void handleSetVisibility('public')}
              className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-[11px] font-bold uppercase tracking-wide transition-colors disabled:opacity-60 ${
                myVisibility === 'public'
                  ? theme.emeraldBtn
                  : `${theme.textMuted} hover:opacity-90`
              }`}
            >
              <Globe className="h-3.5 w-3.5" />
              <span>PUBLIK</span>
            </button>

            <button
              type="button"
              role="radio"
              aria-checked={myVisibility === 'private'}
              disabled={updatingVisibility}
              onClick={() => void handleSetVisibility('private')}
              className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-[11px] font-bold uppercase tracking-wide transition-colors disabled:opacity-60 ${
                myVisibility === 'private'
                  ? theme.isDark
                    ? 'bg-amber-500 text-slate-950'
                    : 'bg-amber-500 text-white'
                  : `${theme.textMuted} hover:opacity-90`
              }`}
            >
              <Lock className="h-3.5 w-3.5" />
              <span>PRIVAT</span>
            </button>
          </div>
        </div>

        {/* 4 Team KPI Cards */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 font-mono tabular-nums">
          <div className={`rounded-xl border px-3 py-2.5 ${theme.inputBg} ${theme.inputBorder}`}>
            <div className={`text-[10px] font-bold uppercase ${theme.textMuted}`}>
              TOTAL PERTANDINGAN
            </div>
            <div className="mt-1 flex items-baseline gap-1.5">
              <span className="text-lg font-extrabold">{teamTotals.totalMatches}</span>
              <span className={`text-[10px] ${theme.textMuted}`}>
                ({teamTotals.activeUsers} user)
              </span>
            </div>
          </div>

          <div className={`rounded-xl border px-3 py-2.5 ${theme.inputBg} ${theme.inputBorder}`}>
            <div className={`text-[10px] font-bold uppercase ${theme.textMuted}`}>
              MENANG / KALAH
            </div>
            <div className="mt-1 flex items-baseline gap-1.5 text-lg font-extrabold">
              <span className={theme.isDark ? 'text-emerald-400' : 'text-emerald-700'}>
                {teamTotals.wins}W
              </span>
              <span className={`text-xs ${theme.textMuted}`}>/</span>
              <span className={theme.isDark ? 'text-rose-400' : 'text-rose-700'}>
                {teamTotals.losses}L
              </span>
              {teamTotals.draws > 0 && (
                <span className={`text-xs ${theme.isDark ? 'text-amber-400' : 'text-amber-600'}`}>
                  · {teamTotals.draws}D
                </span>
              )}
            </div>
          </div>

          <div className={`rounded-xl border px-3 py-2.5 ${theme.inputBg} ${theme.inputBorder}`}>
            <div className={`text-[10px] font-bold uppercase ${theme.textMuted}`}>
              WIN RATE TEAM
            </div>
            <div
              className={`mt-1 text-lg font-extrabold ${
                teamWinRate >= 50
                  ? theme.isDark
                    ? 'text-[#D6F943]'
                    : 'text-emerald-700'
                  : theme.textPrimary
              }`}
            >
              {teamWinRate}%
            </div>
          </div>

          <div className={`rounded-xl border px-3 py-2.5 ${theme.inputBg} ${theme.inputBorder}`}>
            <div className={`text-[10px] font-bold uppercase ${theme.textMuted}`}>
              MUSUH VS SQUAD KICK
            </div>
            <div className="mt-1 flex items-baseline gap-1.5 text-lg font-extrabold">
              <span className={theme.isDark ? 'text-emerald-400' : 'text-emerald-700'}>
                {teamTotals.totalEnemyKicked}
              </span>
              <span className={`text-xs ${theme.textMuted}`}>vs</span>
              <span className={theme.isDark ? 'text-amber-400' : 'text-amber-600'}>
                {teamTotals.totalSquadKicked}
              </span>
            </div>
          </div>
        </div>
      </section>

      {/* Per-User Summary Cards (click to filter) */}
      <section className={`rounded-2xl border p-4 space-y-3 ${theme.cardBg} ${theme.cardBorder}`}>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Users className={`h-4 w-4 ${theme.isDark ? 'text-[#D6F943]' : 'text-emerald-700'}`} />
            <span className="text-xs font-extrabold tracking-wider uppercase">
              REKAP PER USER
            </span>
          </div>
          {selectedUser !== 'all' && (
            <button
              type="button"
              onClick={() => setSelectedUser('all')}
              className={`text-[11px] font-bold uppercase underline ${
                theme.isDark ? 'text-sky-300' : 'text-sky-700'
              }`}
            >
              Tampilkan Semua User
            </button>
          )}
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          <button
            type="button"
            onClick={() => setSelectedUser('all')}
            className={`rounded-xl border p-2.5 text-left transition-colors ${
              selectedUser === 'all'
                ? theme.isDark
                  ? 'border-[#D6F943]/60 bg-[#D6F943]/10'
                  : 'border-emerald-500 bg-emerald-50'
                : `${theme.inputBg} ${theme.inputBorder} hover:opacity-90`
            }`}
          >
            <div className="flex items-center justify-between gap-1">
              <span className="font-mono text-xs font-extrabold uppercase">SEMUA TEAM</span>
              <Trophy className={`h-3.5 w-3.5 ${theme.textMuted}`} />
            </div>
            <div className="mt-1.5 font-mono text-[11px] tabular-nums">
              <strong>{teamTotals.totalMatches}</strong> match ·{' '}
              <span className={theme.isDark ? 'text-emerald-400' : 'text-emerald-700'}>
                {teamWinRate}% WR
              </span>
            </div>
            <div className={`mt-0.5 font-mono text-[10px] ${theme.textMuted}`}>
              {teamTotals.wins}W · {teamTotals.losses}L · {teamTotals.draws}D
            </div>
          </button>

          {(data?.userStats ?? []).map((u) => {
            const selected = selectedUser === u.username;
            const isSelf = u.username === authUser;
            return (
              <button
                key={u.username}
                type="button"
                onClick={() => setSelectedUser(selected ? 'all' : u.username)}
                className={`rounded-xl border p-2.5 text-left transition-colors ${
                  selected
                    ? theme.isDark
                      ? 'border-[#D6F943]/60 bg-[#D6F943]/10'
                      : 'border-emerald-500 bg-emerald-50'
                    : `${theme.inputBg} ${theme.inputBorder} hover:opacity-90`
                }`}
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="font-mono text-xs font-extrabold truncate">
                    @{u.username}
                  </span>
                  <div className="flex items-center gap-1 shrink-0">
                    {u.visibility === 'private' && (
                      <span
                        title="Jurnal Privat"
                        className={`inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[9px] font-bold uppercase ${
                          theme.isDark
                            ? 'bg-amber-500/20 text-amber-300'
                            : 'bg-amber-100 text-amber-800'
                        }`}
                      >
                        <Lock className="h-2.5 w-2.5" />
                        <span>PRIVAT</span>
                      </span>
                    )}
                    {isSelf && (
                      <span
                        className={`rounded px-1.5 py-0.5 text-[9px] font-bold uppercase ${
                          theme.isDark
                            ? 'bg-sky-500/20 text-sky-300'
                            : 'bg-sky-100 text-sky-800'
                        }`}
                      >
                        ANDA
                      </span>
                    )}
                  </div>
                </div>
                <div className="mt-1.5 font-mono text-[11px] tabular-nums">
                  <strong>{u.totalMatches}</strong> match ·{' '}
                  <span
                    className={
                      u.totalMatches > 0 && u.winRatePct >= 50
                        ? theme.isDark
                          ? 'text-emerald-400'
                          : 'text-emerald-700'
                        : theme.textMuted
                    }
                  >
                    {u.winRatePct}% WR
                  </span>
                </div>
                <div className={`mt-0.5 font-mono text-[10px] tabular-nums ${theme.textMuted}`}>
                  {u.wins}W · {u.losses}L · {u.totalEnemyKicked} kick
                </div>
              </button>
            );
          })}
        </div>
      </section>

      {/* Filters + Match Feed */}
      <section className={`rounded-2xl border p-4 space-y-3 ${theme.cardBg} ${theme.cardBorder}`}>
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
          {/* Outcome Tabs */}
          <div
            className={`grid grid-cols-4 gap-1 rounded-xl border p-1 ${theme.inputBg} ${theme.inputBorder}`}
          >
            {(
              [
                ['all', 'Semua'],
                ['win', 'Menang'],
                ['loss', 'Kalah'],
                ['draw', 'Imbang'],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                onClick={() => setOutcomeFilter(val)}
                className={`rounded-lg px-2.5 py-1.5 text-[11px] font-bold uppercase tracking-wide transition-colors ${
                  outcomeFilter === val
                    ? theme.limeBtn
                    : `${theme.textMuted} hover:opacity-90`
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {/* Search */}
          <div className="relative flex-1 sm:max-w-xs">
            <Search
              className={`pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 ${theme.textMuted}`}
            />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Cari room, user, target..."
              className={`w-full rounded-xl border pl-8 pr-3 py-2 text-xs focus:outline-none ${theme.inputBg} ${theme.inputBorder}`}
            />
          </div>
        </div>

        {/* Entries List */}
        {loading ? (
          <div className={`flex items-center justify-center gap-2 py-10 text-xs font-mono ${theme.textMuted}`}>
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>Memuat rekap pertandingan team...</span>
          </div>
        ) : filteredEntries.length === 0 ? (
          <div
            className={`rounded-xl border border-dashed px-4 py-10 text-center space-y-1.5 ${theme.inputBg} ${theme.inputBorder}`}
          >
            <p className="text-xs font-bold uppercase tracking-wider">
              Belum ada rekap pertandingan
            </p>
            <p className={`text-[11px] ${theme.textMuted}`}>
              Setiap pertandingan duel yang selesai akan otomatis tercatat di Journal Team ini.
            </p>
          </div>
        ) : (
          <div className="space-y-2.5">
            {filteredEntries.map((entry) => {
              const badge = getOutcomeBadge(entry.outcome);
              const isExpanded = expandedId === entry.id;
              const canManage = isOwner || entry.username === authUser;
              const isConfirmDelete = confirmDeleteId === entry.id;
              const isEditingNote = editingNoteId === entry.id;
              const durationSec = Math.max(
                0,
                Math.round(((entry.endedAtMs || entry.recordedAtMs) - entry.startedAtMs) / 1000)
              );

              return (
                <article
                  key={entry.id}
                  className={`rounded-xl border p-3.5 space-y-2.5 transition-colors ${theme.inputBg} ${theme.inputBorder}`}
                >
                  {/* Top Row */}
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                      <span
                        className={`rounded-md border px-2 py-0.5 font-mono text-[10px] font-extrabold uppercase ${badge.cls}`}
                      >
                        {badge.label}
                      </span>
                      <span
                        className={`rounded-md px-2 py-0.5 font-mono text-[11px] font-bold ${
                          entry.username === authUser
                            ? theme.isDark
                              ? 'bg-sky-500/20 text-sky-300'
                              : 'bg-sky-100 text-sky-800'
                            : theme.isDark
                              ? 'bg-slate-800 text-slate-200'
                              : 'bg-slate-200 text-slate-800'
                        }`}
                      >
                        @{entry.username}
                      </span>
                      <span className="font-mono text-xs font-bold truncate">
                        #{entry.room}
                      </span>
                    </div>

                    <div className={`font-mono text-[10px] tabular-nums ${theme.textMuted}`}>
                      {formatClock(entry.endedAtMs || entry.recordedAtMs)} ·{' '}
                      <span className="font-semibold">{formatRelative(entry.endedAtMs || entry.recordedAtMs)}</span>
                      {durationSec > 0 ? ` · ${durationSec}d` : ''}
                    </div>
                  </div>

                  {/* Headline + Note */}
                  <div className="space-y-1">
                    <div className="text-xs font-semibold leading-snug">{entry.headline}</div>
                    {entry.note && !isEditingNote && (
                      <div
                        className={`flex items-start gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11px] ${theme.cardBg} ${theme.cardBorder}`}
                      >
                        <StickyNote className={`mt-0.5 h-3 w-3 shrink-0 ${theme.textMuted}`} />
                        <span className="break-words">{entry.note}</span>
                      </div>
                    )}
                  </div>

                  {/* Metrics Grid */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 font-mono text-[11px] tabular-nums">
                    <div className={`rounded-lg border px-2.5 py-1.5 ${theme.cardBg} ${theme.cardBorder}`}>
                      <div className={`text-[9px] uppercase ${theme.textMuted}`}>SKOR KICK</div>
                      <div className="font-bold">
                        <span className={theme.isDark ? 'text-emerald-400' : 'text-emerald-700'}>
                          Musuh {entry.enemyKickedCount}/{entry.enemyTotal}
                        </span>
                        <span className={theme.textMuted}> · </span>
                        <span className={theme.isDark ? 'text-amber-400' : 'text-amber-600'}>
                          Squad {entry.squadKickedCount}/{entry.squadTotal}
                        </span>
                      </div>
                    </div>

                    <div className={`rounded-lg border px-2.5 py-1.5 ${theme.cardBg} ${theme.cardBorder}`}>
                      <div className={`text-[9px] uppercase ${theme.textMuted}`}>JEDA KICK #1</div>
                      <div
                        className={`font-bold ${
                          entry.firstKickGapMs === null
                            ? ''
                            : entry.firstKickGapMs < 0
                              ? theme.isDark
                                ? 'text-emerald-400'
                                : 'text-emerald-700'
                              : entry.firstKickGapMs > 0
                                ? theme.isDark
                                  ? 'text-rose-400'
                                  : 'text-rose-700'
                                : theme.isDark
                                  ? 'text-sky-400'
                                  : 'text-sky-700'
                        }`}
                      >
                        {entry.firstKickGapMs === null
                          ? '-'
                          : entry.firstKickGapMs < 0
                            ? `Duluan ${Math.abs(entry.firstKickGapMs)}ms`
                            : entry.firstKickGapMs > 0
                              ? `Telat ${entry.firstKickGapMs}ms`
                              : 'Serentak (0ms)'}
                      </div>
                    </div>

                    <div className={`rounded-lg border px-2.5 py-1.5 ${theme.cardBg} ${theme.cardBorder}`}>
                      <div className={`text-[9px] uppercase ${theme.textMuted}`}>VOTES &amp; LOOP</div>
                      <div className="font-bold">
                        {entry.totalVotesSent} ({entry.jobsSucceeded}/{entry.jobsFailed}) · L
                        {entry.loopsExecuted}
                      </div>
                    </div>

                    <div className={`rounded-lg border px-2.5 py-1.5 ${theme.cardBg} ${theme.cardBorder}`}>
                      <div className={`text-[9px] uppercase ${theme.textMuted}`}>SETTING DIPAKAI</div>
                      <div className="font-bold truncate">
                        {entry.usedConfig.kickMethod === 'rotary' ? 'Rotary' : 'Pararel'} ·{' '}
                        {entry.usedConfig.timerKickAllMs}ms · Lim {entry.usedConfig.kickLimit}
                      </div>
                    </div>
                  </div>

                  {/* Actions Row */}
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                    <div className={`font-mono text-[10px] ${theme.textMuted}`}>
                      Delay {entry.usedConfig.delaySocketMs}/{entry.usedConfig.delayTargetMs}ms ·
                      RTT {entry.avgRttMs !== null ? `${entry.avgRttMs}ms` : '-'} · Reject{' '}
                      {entry.rateLimitRejections}x · Analys →{' '}
                      <strong className={theme.isDark ? 'text-emerald-400' : 'text-emerald-700'}>
                        {entry.recommendedConfig.timerKickAllMs}ms
                      </strong>
                    </div>

                    <div className="flex items-center gap-1.5">
                      {canManage && (
                        <button
                          type="button"
                          onClick={() => {
                            if (isEditingNote) {
                              setEditingNoteId(null);
                              setNoteDraft('');
                            } else {
                              setExpandedId(entry.id);
                              setEditingNoteId(entry.id);
                              setNoteDraft(entry.note ?? '');
                            }
                          }}
                          className={`inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[10px] font-bold uppercase ${theme.darkBtn}`}
                        >
                          <StickyNote className="h-3 w-3" />
                          <span>CATATAN</span>
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() => setExpandedId(isExpanded ? null : entry.id)}
                        className={`inline-flex h-7 items-center gap-1 rounded-lg px-2.5 text-[10px] font-bold uppercase ${theme.darkBtn}`}
                      >
                        {isExpanded ? (
                          <>
                            <ChevronUp className="h-3 w-3" />
                            <span>TUTUP</span>
                          </>
                        ) : (
                          <>
                            <ChevronDown className="h-3 w-3" />
                            <span>DETAIL</span>
                          </>
                        )}
                      </button>

                      {canManage && (
                        isConfirmDelete ? (
                          <>
                            <button
                              type="button"
                              disabled={busyAction}
                              onClick={() => void handleDeleteEntry(entry)}
                              className={`inline-flex h-7 items-center rounded-lg px-2 text-[10px] font-bold uppercase ${theme.coralBtn}`}
                            >
                              HAPUS?
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(null)}
                              className={`inline-flex h-7 items-center rounded-lg px-2 text-[10px] font-bold uppercase ${theme.darkBtn}`}
                            >
                              BATAL
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            aria-label="Hapus riwayat"
                            onClick={() => setConfirmDeleteId(entry.id)}
                            className={`inline-flex h-7 items-center rounded-lg border px-2 text-[10px] font-bold uppercase ${
                              theme.isDark
                                ? 'border-rose-500/35 text-rose-300 hover:bg-rose-950/50'
                                : 'border-rose-300 text-rose-700 hover:bg-rose-50'
                            }`}
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        )
                      )}
                    </div>
                  </div>

                  {/* Expanded Detail */}
                  {isExpanded && (
                    <div className={`mt-2 rounded-xl border p-3 space-y-3 ${theme.cardBg} ${theme.cardBorder}`}>
                      {isEditingNote && (
                        <div className="flex flex-col sm:flex-row gap-2">
                          <input
                            type="text"
                            maxLength={240}
                            value={noteDraft}
                            onChange={(e) => setNoteDraft(e.target.value)}
                            placeholder="Tulis catatan match (lawan, kondisi room, dll)..."
                            className={`flex-1 rounded-lg border px-2.5 py-1.5 text-xs focus:outline-none ${theme.inputBg} ${theme.inputBorder}`}
                          />
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              disabled={busyAction}
                              onClick={() => void handleSaveNote(entry)}
                              className={`h-8 rounded-lg px-3 text-[11px] font-bold uppercase ${theme.emeraldBtn}`}
                            >
                              SIMPAN
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setEditingNoteId(null);
                                setNoteDraft('');
                              }}
                              className={`h-8 rounded-lg px-2.5 text-[11px] font-bold uppercase ${theme.darkBtn}`}
                            >
                              BATAL
                            </button>
                          </div>
                        </div>
                      )}

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-[11px]">
                        <div className="space-y-1.5">
                          <div className={`font-mono text-[10px] font-bold uppercase ${theme.textMuted}`}>
                            MUSUH TER-KICK ({entry.enemyKickedNames.length})
                          </div>
                          {entry.enemyKickedNames.length === 0 ? (
                            <div className={`text-[11px] ${theme.textMuted}`}>Tidak ada</div>
                          ) : (
                            <div className="flex flex-wrap gap-1.5 font-mono">
                              {entry.enemyKickedNames.map((name, idx) => (
                                <span
                                  key={`${name}-${idx}`}
                                  className={`rounded-md border px-2 py-0.5 text-[10px] ${
                                    theme.isDark
                                      ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300'
                                      : 'border-emerald-300 bg-emerald-50 text-emerald-800'
                                  }`}
                                >
                                  {name}{' '}
                                  {entry.enemyKickedOffsetsMs?.[idx] !== undefined
                                    ? `(${formatSignedMs(entry.enemyKickedOffsetsMs[idx])})`
                                    : ''}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>

                        <div className="space-y-1.5">
                          <div className={`font-mono text-[10px] font-bold uppercase ${theme.textMuted}`}>
                            SQUAD TER-KICK ({entry.squadKickedNames.length})
                          </div>
                          {entry.squadKickedNames.length === 0 ? (
                            <div className={`text-[11px] ${theme.textMuted}`}>Tidak ada (utuh)</div>
                          ) : (
                            <div className="flex flex-wrap gap-1.5 font-mono">
                              {entry.squadKickedNames.map((name, idx) => (
                                <span
                                  key={`${name}-${idx}`}
                                  className={`rounded-md border px-2 py-0.5 text-[10px] ${
                                    theme.isDark
                                      ? 'border-amber-500/35 bg-amber-500/10 text-amber-300'
                                      : 'border-amber-300 bg-amber-50 text-amber-800'
                                  }`}
                                >
                                  {name}{' '}
                                  {entry.squadKickedOffsetsMs?.[idx] !== undefined
                                    ? `(${formatSignedMs(entry.squadKickedOffsetsMs[idx])})`
                                    : ''}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>

                      {entry.reasons.length > 0 && (
                        <div className="space-y-1">
                          <div className={`font-mono text-[10px] font-bold uppercase ${theme.textMuted}`}>
                            ANALYS PERTANDINGAN
                          </div>
                          <ul className={`space-y-0.5 text-[11px] ${theme.textMuted}`}>
                            {entry.reasons.map((r, i) => (
                              <li key={i}>• {r}</li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
};
