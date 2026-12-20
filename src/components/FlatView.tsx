import React, { useMemo, useState } from 'react';
import {
  Landmark,
  LogOut,
  TrendingUp,
  ArrowLeftRight,
} from 'lucide-react';
import type { EngineSnapshot } from '../types';
import type { UiThemeTokens } from '../lib/themes';
import { apiRequest } from '../lib/api';

export interface FlatDraft {
  bankUsername: string;
  bankPassword: string;
  bankPin: string;
  jumlahFlat: string;
  pinTroop: string;
}

interface FlatViewProps {
  isActive?: boolean;
  theme: UiThemeTokens;
  snapshot: EngineSnapshot;
  draft: FlatDraft;
  onChangeDraft: React.Dispatch<React.SetStateAction<FlatDraft>>;
  onNotify: (type: 'success' | 'error', message: string) => void;
}

export const FlatView: React.FC<FlatViewProps> = React.memo(({
  theme,
  snapshot,
  draft,
  onChangeDraft,
  onNotify,
}) => {
  const { bots, bankBot, flatRun } = snapshot;
  const { bankUsername, bankPassword, bankPin, jumlahFlat, pinTroop } = draft;
  const [busy, setBusy] = useState<string | null>(null);

  function updateField<K extends keyof FlatDraft>(field: K, value: FlatDraft[K]) {
    onChangeDraft((prev) => ({ ...prev, [field]: value }));
  }

  const readyTroops = useMemo(() => bots.filter((b) => b.status === 'ready'), [bots]);

  async function runAction(key: string, fn: () => Promise<void>) {
    setBusy(key);
    try {
      await fn();
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusy(null);
    }
  }

  async function handleLoginBank() {
    await runAction('login-bank', async () => {
      await apiRequest('/api/bank/login', 'POST', {
        username: bankUsername.trim(),
        password: bankPassword,
      });
      onNotify('success', `Menyambungkan akun bank "${bankUsername.trim()}"...`);
    });
  }

  async function handleLogoutBank() {
    await runAction('logout-bank', async () => {
      await apiRequest('/api/bank/logout', 'POST');
      onNotify('success', 'Akun bank logout.');
    });
  }

  async function handleRunFlat() {
    await runAction('flat', async () => {
      await apiRequest('/api/flat/run', 'POST', {
        pin: bankPin,
        targetCr: Number.parseFloat(jumlahFlat),
      });
      onNotify('success', `Proses FLAT saldo ke ${jumlahFlat} CR dijalankan.`);
    });
  }

  async function handleEvenOut() {
    await runAction('even', async () => {
      await apiRequest('/api/flat/even-out', 'POST', {
        pinTroop,
      });
      onNotify('success', 'Proses EVEN OUT BALANCE TROOP dijalankan.');
    });
  }

  const progressPct =
    flatRun.total > 0 ? Math.min(100, Math.round((flatRun.progress / flatRun.total) * 100)) : 0;

  const displayRows = useMemo(() => {
    if (flatRun.rows.length > 0) return flatRun.rows;
    return bots.map((b) => ({
      botId: b.id,
      slotIndex: b.slotIndex,
      username: b.username,
      initialCr: b.wallet?.balance_cr ?? '0',
      targetCr: jumlahFlat || '-',
      status: 'pending' as const,
      note: undefined,
    }));
  }, [flatRun.rows, bots, jumlahFlat]);

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12 items-start">
        {/* Left: Bank Credentials + FLAT + EVEN OUT */}
        <section className={`rounded-2xl border p-4 space-y-4 lg:col-span-6 ${theme.cardBg} ${theme.cardBorder}`}>
          <div className="grid grid-cols-2 gap-2.5 sm:gap-3">
            <div>
              <label className={`mb-1 block text-[10px] font-bold tracking-wider uppercase ${theme.textMuted}`}>
                USERNAMEBANK
              </label>
              <input
                type="text"
                value={bankUsername}
                onChange={(e) => updateField('bankUsername', e.target.value)}
                placeholder="Username bank"
                className={`w-full rounded-xl border px-3 py-2.5 sm:px-3.5 text-sm font-mono focus:outline-none ${theme.inputBg} ${theme.inputBorder}`}
              />
            </div>

            <div>
              <label className={`mb-1 block text-[10px] font-bold tracking-wider uppercase ${theme.textMuted}`}>
                PASSWORDBANK
              </label>
              <input
                type="password"
                value={bankPassword}
                onChange={(e) => updateField('bankPassword', e.target.value)}
                placeholder="Password bank"
                className={`w-full rounded-xl border px-3 py-2.5 sm:px-3.5 text-sm font-mono focus:outline-none ${theme.inputBg} ${theme.inputBorder}`}
              />
            </div>

            <div>
              <label className={`mb-1 block text-[10px] font-bold tracking-wider uppercase ${theme.textMuted}`}>
                PIN
              </label>
              <input
                type="password"
                value={bankPin}
                onChange={(e) => updateField('bankPin', e.target.value)}
                placeholder="PIN transfer"
                className={`w-full rounded-xl border px-3 py-2.5 sm:px-3.5 text-sm font-mono focus:outline-none ${theme.inputBg} ${theme.inputBorder}`}
              />
            </div>

            <div>
              <label className={`mb-1 block text-[10px] font-bold tracking-wider uppercase ${theme.textMuted}`}>
                JUMLAH FLAT
              </label>
              <input
                type="number"
                step="0.01"
                value={jumlahFlat}
                onChange={(e) => updateField('jumlahFlat', e.target.value)}
                placeholder="Contoh: 3"
                className={`w-full rounded-xl border px-3 py-2.5 sm:px-3.5 text-sm font-mono tabular-nums focus:outline-none ${theme.inputBg} ${theme.inputBorder}`}
              />
            </div>
          </div>

          {/* SALDO BANK + LOGIN BANK / LOGOUT BANK */}
          <div>
            <div className={`mb-1.5 text-[10px] font-bold tracking-wider uppercase ${theme.textMuted}`}>
              SALDO BANK
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div
                className={`font-mono text-lg font-bold tabular-nums ${
                  theme.isDark ? 'text-emerald-400' : 'text-emerald-700'
                }`}
              >
                {bankBot?.wallet ? bankBot.wallet.label : '0'}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={busy === 'login-bank'}
                  onClick={() => void handleLoginBank()}
                  className={`inline-flex items-center gap-1.5 rounded-xl px-4 py-2.5 text-xs font-bold uppercase tracking-wide whitespace-nowrap shrink-0 disabled:opacity-50 ${theme.limeBtn}`}
                >
                  <Landmark className="h-4 w-4" />
                  LOGIN BANK
                </button>
                <button
                  type="button"
                  disabled={busy === 'logout-bank' || !bankBot}
                  onClick={() => void handleLogoutBank()}
                  className={`inline-flex items-center gap-1.5 rounded-xl px-4 py-2.5 text-xs font-bold uppercase tracking-wide whitespace-nowrap shrink-0 disabled:opacity-40 ${theme.coralBtn}`}
                >
                  <LogOut className="h-4 w-4" />
                  LOGOUT BANK
                </button>
              </div>
            </div>
          </div>

          {/* Wide Lime FLAT Button */}
          <button
            type="button"
            disabled={busy === 'flat' || bankBot?.status !== 'ready' || readyTroops.length === 0}
            onClick={() => void handleRunFlat()}
            className={`flex w-full items-center justify-center gap-2 rounded-xl py-3.5 text-xs font-bold tracking-wider uppercase transition-colors disabled:opacity-45 ${theme.limeBtn}`}
          >
            <TrendingUp className="h-4 w-4" />
            FLAT
          </button>

          {/* PIN TROOP + EVEN OUT BALANCE TROOP */}
          <div className="space-y-3 pt-1">
            <div>
              <label className={`mb-1 block text-[10px] font-bold tracking-wider uppercase ${theme.textMuted}`}>
                PIN TROOP
              </label>
              <input
                type="password"
                value={pinTroop}
                onChange={(e) => updateField('pinTroop', e.target.value)}
                placeholder="PIN transfer akun troop"
                className={`w-full rounded-xl border px-3.5 py-2.5 text-sm font-mono focus:outline-none ${theme.inputBg} ${theme.inputBorder}`}
              />
            </div>

            <button
              type="button"
              disabled={busy === 'even' || readyTroops.length < 2}
              onClick={() => void handleEvenOut()}
              className={`flex w-full items-center justify-center gap-2 rounded-xl py-3.5 text-xs font-bold tracking-wider uppercase transition-colors disabled:opacity-45 ${theme.emeraldBtn}`}
            >
              <ArrowLeftRight className="h-4 w-4" />
              EVEN OUT BALANCE TROOP
            </button>
          </div>
        </section>

        {/* Right: Bank Status, Progress Pills, and Troop Balance Table */}
        <section className={`rounded-2xl border p-4 space-y-4 lg:col-span-6 ${theme.cardBg} ${theme.cardBorder}`}>
          {/* Bank Status Line */}
          <div className="text-xs font-semibold">
            {!bankBot ? (
              <span className={theme.textMuted}>Bank belum login.</span>
            ) : bankBot.status === 'ready' ? (
              <span className={theme.isDark ? 'text-emerald-400' : 'text-emerald-700'}>
                Bank siap ({bankBot.username}) · Saldo {bankBot.wallet?.label ?? '0 CR'}
                {bankBot.latencyMs !== null ? ` · Ping ${bankBot.latencyMs}ms` : ''}
              </span>
            ) : bankBot.status === 'connecting' && bankBot.lastError ? (
              <span className={theme.isDark ? 'text-amber-400' : 'text-amber-600'}>
                {bankBot.lastError}
              </span>
            ) : bankBot.lastError ? (
              <span className={theme.isDark ? 'text-rose-400' : 'text-rose-600'}>
                Bank error: {bankBot.lastError}
              </span>
            ) : bankBot.status === 'disconnected' ? (
              <span className={theme.textMuted}>Bank terputus.</span>
            ) : (
              <span className={theme.isDark ? 'text-amber-400' : 'text-amber-600'}>
                Bank status: {bankBot.status}...
              </span>
            )}
          </div>

          {/* Progress Bar */}
          <div className={`h-2 w-full overflow-hidden rounded-full ${theme.inputBg}`}>
            <div
              className="h-full bg-emerald-500 transition-all duration-300"
              style={{ width: `${progressPct}%` }}
            />
          </div>

          {/* 4 Metric Chips matching Screenshot 3 */}
          <div className="flex flex-wrap items-center gap-2 text-xs font-mono tabular-nums">
            <div className={`rounded-xl border px-3 py-1.5 ${theme.inputBg} ${theme.cardBorder}`}>
              Progress <strong>{flatRun.progress}/{flatRun.total || bots.length || 10}</strong>
            </div>
            <div className={`rounded-xl border px-3 py-1.5 ${theme.inputBg} ${theme.cardBorder}`}>
              Total kirim <strong>{flatRun.totalSent}</strong>
            </div>
            <div className={`rounded-xl border px-3 py-1.5 ${theme.inputBg} ${theme.cardBorder}`}>
              Berhasil{' '}
              <strong className={theme.isDark ? 'text-emerald-400' : 'text-emerald-700'}>
                {flatRun.succeeded}
              </strong>
            </div>
            <div className={`rounded-xl border px-3 py-1.5 ${theme.inputBg} ${theme.cardBorder}`}>
              Gagal{' '}
              <strong className={theme.isDark ? 'text-rose-400' : 'text-rose-600'}>
                {flatRun.failed}
              </strong>
            </div>
          </div>

          {/* Table: WS | USERNAME | SALDO AWAL | TARGET */}
          <div className={`overflow-hidden rounded-xl border ${theme.inputBg} ${theme.cardBorder}`}>
            <div className={`grid grid-cols-12 border-b px-3 py-2.5 text-[10px] font-bold tracking-wider uppercase ${theme.cardBorder} ${theme.textMuted}`}>
              <div className="col-span-2">WS</div>
              <div className="col-span-4">USERNAME</div>
              <div className="col-span-3 text-right">SALDO AWAL</div>
              <div className="col-span-3 text-right">TARGET</div>
            </div>

            {displayRows.length === 0 ? (
              <div className={`px-4 py-10 text-center text-xs ${theme.textMuted}`}>
                Belum ada akun troop login di tab SETTING.
              </div>
            ) : (
              <div className={`max-h-[340px] divide-y overflow-y-auto ${theme.cardBorder}`}>
                {displayRows.map((row) => {
                  const bot = bots.find((b) => b.id === row.botId);
                  const dotClass =
                    bot?.status === 'ready'
                      ? 'bg-emerald-500'
                      : bot?.status === 'connecting' || bot?.status === 'authenticating'
                        ? 'bg-amber-400 animate-pulse'
                        : bot?.status === 'error' || bot?.status === 'replaced'
                          ? 'bg-rose-500'
                          : theme.isDark
                            ? 'bg-slate-600'
                            : 'bg-slate-300';
                  return (
                    <div
                      key={row.botId}
                      className="grid grid-cols-12 items-center px-3 py-2.5 text-xs font-mono"
                    >
                      <div className="col-span-2 flex items-center gap-1.5">
                        <span className={`h-2.5 w-2.5 rounded-full ${dotClass}`} />
                        <span className="text-[11px]">{row.slotIndex ?? '-'}</span>
                      </div>
                      <div className="col-span-4 truncate">{row.username}</div>
                      <div className="col-span-3 text-right tabular-nums">{row.initialCr}</div>
                      <div className="col-span-3 text-right tabular-nums">
                        <span
                          className={
                            row.status === 'success'
                              ? theme.isDark
                                ? 'text-emerald-400 font-semibold'
                                : 'text-emerald-700 font-semibold'
                              : row.status === 'failed'
                                ? theme.isDark
                                  ? 'text-rose-400 font-semibold'
                                  : 'text-rose-600 font-semibold'
                                : ''
                          }
                        >
                          {row.targetCr}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}, (prev, next) => {
  if (prev.isActive === false && next.isActive === false) return true;
  return (
    prev.isActive === next.isActive &&
    prev.theme === next.theme &&
    prev.snapshot === next.snapshot &&
    prev.draft === next.draft &&
    prev.onChangeDraft === next.onChangeDraft &&
    prev.onNotify === next.onNotify
  );
});
