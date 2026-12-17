import type {
  DuelAnalysisReport,
  JournalVisibility,
  TeamJournalEntry,
  TeamJournalResponse,
  TeamJournalUserStats,
} from '../types';

export const MAX_TEAM_JOURNAL_ENTRIES = 400;

export function resolveUserJournalVisibility(
  username: string,
  visibilityMap: Readonly<Record<string, JournalVisibility>>,
  ownerUser: string
): JournalVisibility {
  const clean = username.trim().toLowerCase();
  const explicit = clean ? visibilityMap[clean] : undefined;
  if (explicit === 'public' || explicit === 'private') {
    return explicit;
  }
  const normOwner = ownerUser.trim().toLowerCase();
  return clean && normOwner && clean === normOwner ? 'private' : 'public';
}

export function sanitizeJournalVisibilityMap(
  raw: unknown
): Record<string, JournalVisibility> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, JournalVisibility> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const clean = k.trim().toLowerCase();
    if (!clean) continue;
    if (v === 'public' || v === 'private') {
      out[clean] = v;
    }
  }
  return out;
}

export function buildTeamJournalEntryFromReport(
  username: string,
  report: DuelAnalysisReport,
  prevEntry?: TeamJournalEntry,
  nowMs = Date.now()
): TeamJournalEntry {
  const cleanUser = username.trim().toLowerCase() || 'unknown';
  const rec = report.recommendation;
  const startedAtMs = report.startedAtMs ?? report.endedAtMs ?? nowMs;
  const endedAtMs = report.endedAtMs ?? nowMs;

  return {
    id: `${cleanUser}:${report.sessionId}`,
    sessionId: report.sessionId,
    username: cleanUser,
    room: report.room.trim() || '-',
    outcome: rec.outcome,
    headline: rec.headline || 'Selesai',
    startedAtMs,
    endedAtMs,
    recordedAtMs: prevEntry?.recordedAtMs ?? endedAtMs,
    updatedAtMs: nowMs,
    squadTotal: Math.max(0, report.squadTotal || 0),
    squadKickedCount: report.squadKicked.length,
    enemyTotal: Math.max(0, report.enemyTotal || 0),
    enemyKickedCount: report.enemyKicked.length,
    squadKickedNames: report.squadKicked.map((e) => e.username),
    enemyKickedNames: report.enemyKicked.map((e) => e.username),
    squadKickedOffsetsMs: report.squadKicked.map(
      (e) => e.deltaFromDuelZeroMs ?? e.deltaFromCountdownEndMs ?? 0
    ),
    enemyKickedOffsetsMs: report.enemyKicked.map(
      (e) => e.deltaFromDuelZeroMs ?? e.deltaFromCountdownEndMs ?? 0
    ),
    totalVotesSent: Math.max(0, report.totalVotesSent || 0),
    jobsSucceeded: Math.max(0, report.jobsSucceeded || 0),
    jobsFailed: Math.max(0, report.jobsFailed || 0),
    loopsExecuted: Math.max(0, report.loopsExecuted ?? rec.loopsExecuted ?? 0),
    rateLimitRejections: Math.max(0, rec.rateLimitRejections ?? 0),
    rateLimitWaitsCount: Math.max(0, rec.rateLimitWaitsCount ?? 0),
    avgRttMs: rec.avgRttMs ?? null,
    minRttMs: rec.minRttMs ?? null,
    firstKickGapMs: rec.firstKickGapMs ?? null,
    firstEnemyKickedOffsetMs: rec.firstEnemyKickedOffsetMs ?? null,
    firstSquadKickedOffsetMs: rec.firstSquadKickedOffsetMs ?? null,
    usedConfig: {
      timerKickAllMs: report.usedConfig.timerKickAllMs,
      kickLimit: report.usedConfig.kickLimit,
      delaySocketMs: report.usedConfig.delaySocketMs,
      delayTargetMs: report.usedConfig.delayTargetMs,
      loopCount: report.usedConfig.loopCount,
      kickMethod: report.usedConfig.kickMethod === 'rotary' ? 'rotary' : 'parallel',
      socketDelayApply: report.usedConfig.socketDelayApply ?? 1,
      targetDelayApply: report.usedConfig.targetDelayApply ?? 1,
    },
    recommendedConfig: {
      timerKickAllMs: rec.timerKickAllMs,
      delaySocketMs: rec.delaySocketMs,
      delayTargetMs: rec.delayTargetMs,
    },
    reasons: Array.isArray(rec.reasons) ? rec.reasons.slice(0, 6) : [],
    note: prevEntry?.note,
  };
}

export function computeTeamJournalResponse(
  entries: TeamJournalEntry[],
  knownUsers: readonly string[] = []
): TeamJournalResponse {
  const sortedEntries = [...entries].sort(
    (a, b) => (b.endedAtMs || b.recordedAtMs) - (a.endedAtMs || a.recordedAtMs)
  );

  const byUser = new Map<
    string,
    {
      totalMatches: number;
      wins: number;
      losses: number;
      draws: number;
      idleMatches: number;
      totalEnemyKicked: number;
      totalSquadKicked: number;
      totalVotesSent: number;
      timerSum: number;
      timerCount: number;
      lastMatchAtMs: number | null;
    }
  >();

  for (const rawUser of knownUsers) {
    const clean = rawUser.trim().toLowerCase();
    if (!clean) continue;
    if (!byUser.has(clean)) {
      byUser.set(clean, {
        totalMatches: 0,
        wins: 0,
        losses: 0,
        draws: 0,
        idleMatches: 0,
        totalEnemyKicked: 0,
        totalSquadKicked: 0,
        totalVotesSent: 0,
        timerSum: 0,
        timerCount: 0,
        lastMatchAtMs: null,
      });
    }
  }

  let teamWins = 0;
  let teamLosses = 0;
  let teamDraws = 0;
  let teamEnemyKicked = 0;
  let teamSquadKicked = 0;

  for (const entry of sortedEntries) {
    const uname = entry.username.trim().toLowerCase() || 'unknown';
    let acc = byUser.get(uname);
    if (!acc) {
      acc = {
        totalMatches: 0,
        wins: 0,
        losses: 0,
        draws: 0,
        idleMatches: 0,
        totalEnemyKicked: 0,
        totalSquadKicked: 0,
        totalVotesSent: 0,
        timerSum: 0,
        timerCount: 0,
        lastMatchAtMs: null,
      };
      byUser.set(uname, acc);
    }

    acc.totalMatches += 1;
    if (entry.outcome === 'win') {
      acc.wins += 1;
      teamWins += 1;
    } else if (entry.outcome === 'loss') {
      acc.losses += 1;
      teamLosses += 1;
    } else if (entry.outcome === 'draw') {
      acc.draws += 1;
      teamDraws += 1;
    } else {
      acc.idleMatches += 1;
    }

    acc.totalEnemyKicked += entry.enemyKickedCount;
    acc.totalSquadKicked += entry.squadKickedCount;
    acc.totalVotesSent += entry.totalVotesSent;
    teamEnemyKicked += entry.enemyKickedCount;
    teamSquadKicked += entry.squadKickedCount;

    if (Number.isFinite(entry.usedConfig?.timerKickAllMs)) {
      acc.timerSum += entry.usedConfig.timerKickAllMs;
      acc.timerCount += 1;
    }
    const ts = entry.endedAtMs || entry.recordedAtMs;
    if (acc.lastMatchAtMs === null || ts > acc.lastMatchAtMs) {
      acc.lastMatchAtMs = ts;
    }
  }

  const userStats: TeamJournalUserStats[] = Array.from(byUser.entries())
    .map(([username, acc]) => {
      const scored = acc.wins + acc.losses + acc.draws;
      const winRatePct = scored > 0 ? Math.round((acc.wins / scored) * 100) : 0;
      return {
        username,
        totalMatches: acc.totalMatches,
        wins: acc.wins,
        losses: acc.losses,
        draws: acc.draws,
        idleMatches: acc.idleMatches,
        winRatePct,
        totalEnemyKicked: acc.totalEnemyKicked,
        totalSquadKicked: acc.totalSquadKicked,
        totalVotesSent: acc.totalVotesSent,
        avgTimerKickAllMs:
          acc.timerCount > 0 ? Math.round(acc.timerSum / acc.timerCount) : null,
        lastMatchAtMs: acc.lastMatchAtMs,
      };
    })
    .sort((a, b) => {
      if ((b.totalMatches > 0 ? 1 : 0) !== (a.totalMatches > 0 ? 1 : 0)) {
        return (b.totalMatches > 0 ? 1 : 0) - (a.totalMatches > 0 ? 1 : 0);
      }
      if (b.wins !== a.wins) return b.wins - a.wins;
      if (b.totalMatches !== a.totalMatches) return b.totalMatches - a.totalMatches;
      if (b.totalEnemyKicked !== a.totalEnemyKicked) {
        return b.totalEnemyKicked - a.totalEnemyKicked;
      }
      return a.username.localeCompare(b.username);
    });

  const activeUsers = userStats.filter((u) => u.totalMatches > 0).length;

  return {
    ok: true,
    entries: sortedEntries,
    userStats,
    teamTotals: {
      totalMatches: sortedEntries.length,
      wins: teamWins,
      losses: teamLosses,
      draws: teamDraws,
      activeUsers,
      totalEnemyKicked: teamEnemyKicked,
      totalSquadKicked: teamSquadKicked,
    },
  };
}

export function computeScopedTeamJournalResponse(
  entries: TeamJournalEntry[],
  knownUsers: readonly string[],
  viewerUser: string,
  ownerUser: string,
  visibilityMap: Readonly<Record<string, JournalVisibility>> = {}
): TeamJournalResponse {
  const normViewer = viewerUser.trim().toLowerCase();
  const canSeeUser = (targetUser: string): boolean => {
    const normTarget = targetUser.trim().toLowerCase();
    if (!normTarget) return false;
    if (normTarget === normViewer) return true;
    return resolveUserJournalVisibility(normTarget, visibilityMap, ownerUser) === 'public';
  };

  const visibleEntries = entries.filter((e) => canSeeUser(e.username));
  const visibleUsers = knownUsers.filter((u) => canSeeUser(u));
  const base = computeTeamJournalResponse(visibleEntries, visibleUsers);

  return {
    ...base,
    myVisibility: resolveUserJournalVisibility(normViewer, visibilityMap, ownerUser),
    userStats: base.userStats.map((stat) => ({
      ...stat,
      visibility: resolveUserJournalVisibility(stat.username, visibilityMap, ownerUser),
    })),
  };
}

export function sanitizeTeamJournalEntries(raw: unknown): TeamJournalEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: TeamJournalEntry[] = [];
  const seenIds = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Partial<TeamJournalEntry>;
    if (typeof rec.id !== 'string' || !rec.id.trim()) continue;
    if (seenIds.has(rec.id)) continue;
    seenIds.add(rec.id);
    if (typeof rec.username !== 'string' || !rec.username.trim()) continue;
    out.push({
      id: rec.id,
      sessionId: typeof rec.sessionId === 'string' ? rec.sessionId : rec.id,
      username: rec.username.trim().toLowerCase(),
      room: typeof rec.room === 'string' && rec.room.trim() ? rec.room.trim() : '-',
      outcome:
        rec.outcome === 'win' || rec.outcome === 'loss' || rec.outcome === 'draw'
          ? rec.outcome
          : 'idle',
      headline: typeof rec.headline === 'string' ? rec.headline : 'Selesai',
      startedAtMs: typeof rec.startedAtMs === 'number' ? rec.startedAtMs : Date.now(),
      endedAtMs: typeof rec.endedAtMs === 'number' ? rec.endedAtMs : Date.now(),
      recordedAtMs: typeof rec.recordedAtMs === 'number' ? rec.recordedAtMs : Date.now(),
      updatedAtMs: typeof rec.updatedAtMs === 'number' ? rec.updatedAtMs : Date.now(),
      squadTotal: typeof rec.squadTotal === 'number' ? rec.squadTotal : 0,
      squadKickedCount: typeof rec.squadKickedCount === 'number' ? rec.squadKickedCount : 0,
      enemyTotal: typeof rec.enemyTotal === 'number' ? rec.enemyTotal : 0,
      enemyKickedCount: typeof rec.enemyKickedCount === 'number' ? rec.enemyKickedCount : 0,
      squadKickedNames: Array.isArray(rec.squadKickedNames)
        ? rec.squadKickedNames.filter((s): s is string => typeof s === 'string')
        : [],
      enemyKickedNames: Array.isArray(rec.enemyKickedNames)
        ? rec.enemyKickedNames.filter((s): s is string => typeof s === 'string')
        : [],
      squadKickedOffsetsMs: Array.isArray(rec.squadKickedOffsetsMs)
        ? rec.squadKickedOffsetsMs.filter((n): n is number => typeof n === 'number')
        : undefined,
      enemyKickedOffsetsMs: Array.isArray(rec.enemyKickedOffsetsMs)
        ? rec.enemyKickedOffsetsMs.filter((n): n is number => typeof n === 'number')
        : undefined,
      totalVotesSent: typeof rec.totalVotesSent === 'number' ? rec.totalVotesSent : 0,
      jobsSucceeded: typeof rec.jobsSucceeded === 'number' ? rec.jobsSucceeded : 0,
      jobsFailed: typeof rec.jobsFailed === 'number' ? rec.jobsFailed : 0,
      loopsExecuted: typeof rec.loopsExecuted === 'number' ? rec.loopsExecuted : 0,
      rateLimitRejections:
        typeof rec.rateLimitRejections === 'number' ? rec.rateLimitRejections : 0,
      rateLimitWaitsCount:
        typeof rec.rateLimitWaitsCount === 'number' ? rec.rateLimitWaitsCount : 0,
      avgRttMs: typeof rec.avgRttMs === 'number' ? rec.avgRttMs : null,
      minRttMs: typeof rec.minRttMs === 'number' ? rec.minRttMs : null,
      firstKickGapMs: typeof rec.firstKickGapMs === 'number' ? rec.firstKickGapMs : null,
      firstEnemyKickedOffsetMs:
        typeof rec.firstEnemyKickedOffsetMs === 'number' ? rec.firstEnemyKickedOffsetMs : null,
      firstSquadKickedOffsetMs:
        typeof rec.firstSquadKickedOffsetMs === 'number' ? rec.firstSquadKickedOffsetMs : null,
      usedConfig: {
        timerKickAllMs: rec.usedConfig?.timerKickAllMs ?? 850,
        kickLimit: rec.usedConfig?.kickLimit ?? 50,
        delaySocketMs: rec.usedConfig?.delaySocketMs ?? 10,
        delayTargetMs: rec.usedConfig?.delayTargetMs ?? 10,
        loopCount: rec.usedConfig?.loopCount ?? 50,
        kickMethod: rec.usedConfig?.kickMethod === 'rotary' ? 'rotary' : 'parallel',
        socketDelayApply: rec.usedConfig?.socketDelayApply ?? 1,
        targetDelayApply: rec.usedConfig?.targetDelayApply ?? 1,
      },
      recommendedConfig: {
        timerKickAllMs: rec.recommendedConfig?.timerKickAllMs ?? 850,
        delaySocketMs: rec.recommendedConfig?.delaySocketMs ?? 10,
        delayTargetMs: rec.recommendedConfig?.delayTargetMs ?? 10,
      },
      reasons: Array.isArray(rec.reasons)
        ? rec.reasons.filter((s): s is string => typeof s === 'string')
        : [],
      note: typeof rec.note === 'string' && rec.note.trim() ? rec.note.trim() : undefined,
    });
    if (out.length >= MAX_TEAM_JOURNAL_ENTRIES) break;
  }
  return out.sort((a, b) => (b.endedAtMs || b.recordedAtMs) - (a.endedAtMs || a.recordedAtMs));
}
