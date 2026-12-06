import React, { useMemo, useState } from 'react';
import { X, Terminal, BookOpen, Send, Trash2 } from 'lucide-react';
import type { BotPublicState, ProtocolLogEntry } from '../types';
import type { UiThemeTokens } from '../lib/themes';
import { apiRequest } from '../lib/api';

interface LogsDrawerProps {
  open: boolean;
  onClose: () => void;
  theme: UiThemeTokens;
  bots: BotPublicState[];
  bankBot: BotPublicState | null;
  logs: ProtocolLogEntry[];
  onNotify: (type: 'success' | 'error', message: string) => void;
}

export const LogsDrawer: React.FC<LogsDrawerProps> = ({
  open,
  onClose,
  theme,
  bots,
  bankBot,
  logs,
  onNotify,
}) => {
  const [subTab, setSubTab] = useState<'logs' | 'rules'>('logs');
  const [selectedBotId, setSelectedBotId] = useState('');
  const [rawJson, setRawJson] = useState(
    JSON.stringify({ type: 'room.participants', room: '' }, null, 2)
  );

  const allReady = useMemo(() => {
    const list = [...bots];
    if (bankBot) list.push(bankBot);
    return list.filter((b) => b.status === 'ready');
  }, [bots, bankBot]);

  if (!open) return null;

  async function handleSendRaw(e: React.FormEvent) {
    e.preventDefault();
    const targetId = selectedBotId || allReady[0]?.id;
    if (!targetId) {
      onNotify('error', 'Belum ada socket berstatus session.ready.');
      return;
    }
    try {
      const parsed = JSON.parse(rawJson) as Record<string, unknown>;
      await apiRequest('/api/raw', 'POST', { botId: targetId, payload: parsed });
      onNotify('success', `Frame "${String(parsed.type)}" terkirim.`);
    } catch (err) {
      onNotify('error', (err as Error).message);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/70 backdrop-blur-xs">
      <div className={`flex h-full w-full max-w-xl flex-col border-l shadow-2xl ${theme.cardBg} ${theme.cardBorder}`}>
        <div className={`flex items-center justify-between border-b px-5 py-4 ${theme.cardBorder}`}>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setSubTab('logs')}
              className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-bold uppercase ${
                subTab === 'logs' ? theme.limeBtn : theme.darkBtn
              }`}
            >
              <Terminal className="h-3.5 w-3.5" />
              Log WebSocket ({logs.length})
            </button>
            <button
              type="button"
              onClick={() => setSubTab('rules')}
              className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-bold uppercase ${
                subTab === 'rules' ? theme.limeBtn : theme.darkBtn
              }`}
            >
              <BookOpen className="h-3.5 w-3.5" />
              Aturan API
            </button>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white"
            aria-label="Tutup drawer"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {subTab === 'logs' ? (
          <div className="flex flex-1 flex-col overflow-hidden p-4 space-y-4">
            <form onSubmit={handleSendRaw} className="space-y-2">
              <div className="flex items-center gap-2">
                <select
                  value={selectedBotId || allReady[0]?.id || ''}
                  onChange={(e) => setSelectedBotId(e.target.value)}
                  className={`flex-1 rounded-xl border px-3 py-2 text-xs font-mono focus:outline-none ${theme.inputBg} ${theme.inputBorder}`}
                >
                  {allReady.length === 0 ? (
                    <option value="">Tidak ada socket ready</option>
                  ) : (
                    allReady.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.username} ({b.role})
                      </option>
                    ))
                  )}
                </select>
                <button
                  type="submit"
                  disabled={allReady.length === 0}
                  className={`inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-bold uppercase disabled:opacity-40 ${theme.limeBtn}`}
                >
                  <Send className="h-3.5 w-3.5" />
                  Kirim
                </button>
                <button
                  type="button"
                  onClick={() => void apiRequest('/api/logs/clear', 'POST')}
                  className={`inline-flex items-center gap-1 rounded-xl px-3 py-2 text-xs ${theme.darkBtn}`}
                  title="Bersihkan log"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
              <textarea
                rows={3}
                value={rawJson}
                onChange={(e) => setRawJson(e.target.value)}
                className={`w-full rounded-xl border p-2.5 font-mono text-xs focus:outline-none ${theme.inputBg} ${theme.inputBorder}`}
              />
            </form>

            <div className={`flex-1 divide-y overflow-y-auto rounded-xl border p-3 ${theme.inputBg} ${theme.cardBorder}`}>
              {logs.length === 0 ? (
                <p className={`py-10 text-center text-xs ${theme.textMuted}`}>
                  Belum ada frame WebSocket.
                </p>
              ) : (
                logs.map((log) => (
                  <div key={log.id} className="py-2.5 first:pt-0">
                    <div className="flex items-center justify-between text-[11px] font-mono">
                      <span>
                        <strong
                          className={
                            log.direction === 'send'
                              ? 'text-sky-400'
                              : log.direction === 'recv'
                                ? 'text-emerald-400'
                                : 'text-amber-400'
                          }
                        >
                          {log.direction.toUpperCase()}
                        </strong>{' '}
                        · {log.botUsername} · {log.frameType}
                      </span>
                      <span className={theme.textMuted}>
                        {new Date(log.timestamp).toLocaleTimeString('id-ID')}
                      </span>
                    </div>
                    <pre className="mt-1 overflow-x-auto text-[11px] font-mono opacity-85">
                      {JSON.stringify(log.payload, null, 2)}
                    </pre>
                  </div>
                ))
              )}
            </div>
          </div>
        ) : (
          <div className="flex-1 space-y-4 overflow-y-auto p-5 text-xs leading-relaxed">
            <div className={`rounded-xl border p-4 space-y-2 ${theme.inputBg} ${theme.cardBorder}`}>
              <h4 className="font-bold text-sm">Endpoint & Keepalive (mig33.id/api.html)</h4>
              <p>
                WebSocket-only di <span className="font-mono text-emerald-400">wss://developer.mig33.id/developer/ws</span>.
                Alur: <span className="font-mono">auth.required</span> → <span className="font-mono">developer.login</span> → <span className="font-mono">session.ready</span>.
                Keepalive <span className="font-mono">ping</span> otomatis dikirim saat terhubung dan setiap 25 detik untuk setiap socket (timeout 60 detik).
              </p>
            </div>
            <div className={`rounded-xl border p-4 space-y-2 ${theme.inputBg} ${theme.cardBorder}`}>
              <h4 className="font-bold text-sm">Multi-ID & Vote-Kick</h4>
              <p>
                Setiap ID membuka koneksi WebSocket terpisah. <span className="font-mono">room.kick</span> menggunakan sistem vote-kick dan masuk antrean <span className="font-mono">job_id</span> yang otomatis dipantau lewat <span className="font-mono">job.get</span>.
              </p>
            </div>
            <div className={`rounded-xl border p-4 space-y-2 ${theme.inputBg} ${theme.cardBorder}`}>
              <h4 className="font-bold text-sm">Wallet CR & Rate Limit</h4>
              <p>
                <span className="font-mono">1000 milli_cr = 1 CR</span>. Transfer menggunakan <span className="font-mono">wallet.transfer</span> dengan PIN dan <span className="font-mono">idempotency_key</span> unik. Rate limit maksimal 10 request/detik per akun.
              </p>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
