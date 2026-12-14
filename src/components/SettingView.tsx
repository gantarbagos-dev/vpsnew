import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Palette,
  Sun,
  KeyRound,
  Save,
  FolderUp,
  LogIn,
  LogOut,
  Activity,
  Trash2,
  X,
  Shield,
} from 'lucide-react';
import type { BotPublicState, UiThemeId } from '../types';
import { UI_THEMES, type UiThemeTokens } from '../lib/themes';
import { apiRequest, refreshEngineSnapshot } from '../lib/api';
import {
  deleteStoredPreset,
  exportPresetFile,
  readStoredPresetMap,
  writeStoredPreset,
} from '../lib/presetFiles';

export interface TroopSlotDraft {
  slotIndex: number;
  username: string;
  password: string;
}

interface SettingViewProps {
  isActive?: boolean;
  theme: UiThemeTokens;
  themeId: UiThemeId;
  onChangeTheme: (id: UiThemeId) => void;
  slots: TroopSlotDraft[];
  onChangeSlots: (slots: TroopSlotDraft[]) => void;
  bots: BotPublicState[];
  onNotify: (type: 'success' | 'error', message: string) => void;
  isOwner?: boolean;
  onOpenAccessManager?: () => void;
}

export const SettingView: React.FC<SettingViewProps> = React.memo(({
  isActive = true,
  theme,
  themeId,
  onChangeTheme,
  slots,
  onChangeSlots,
  bots,
  onNotify,
  isOwner = false,
  onOpenAccessManager,
}) => {
  const [prefix, setPrefix] = useState('');
  const [suffix, setSuffix] = useState('');
  const [rangeStart, setRangeStart] = useState('00');
  const [rangeEnd, setRangeEnd] = useState('99');
  const [passwordAll, setPasswordAll] = useState('');
  const [presetName, setPresetName] = useState(
    () => localStorage.getItem('migsock_setting_preset_name') || 'multi1'
  );
  const [saveFormat, setSaveFormat] = useState<'json' | 'txt'>('json');
  const [busyAction, setBusyAction] = useState<'login' | 'logout' | null>(null);
  const [loadModalOpen, setLoadModalOpen] = useState(false);
  const [savedPresetNames, setSavedPresetNames] = useState<string[]>(() =>
    Object.keys(readStoredPresetMap<TroopSlotDraft[]>('migsock_troop_presets'))
  );
  const [cooldownNowMs, setCooldownNowMs] = useState<number>(() => Date.now());
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const hasIsolatedBot = useMemo(
    () => bots.some((b) => typeof b.kickCooldownUntilMs === 'number' && b.kickCooldownUntilMs > Date.now()),
    [bots]
  );

  useEffect(() => {
    if (!isActive || !hasIsolatedBot) return;
    setCooldownNowMs(Date.now());
    const id = window.setInterval(() => {
      setCooldownNowMs(Date.now());
    }, 250);
    return () => window.clearInterval(id);
  }, [isActive, hasIsolatedBot]);

  const botBySlotOrUser = useMemo(() => {
    const map = new Map<number, BotPublicState>();
    const byUser = new Map<string, BotPublicState>();
    for (const b of bots) {
      if (b.slotIndex !== null) map.set(b.slotIndex, b);
      byUser.set(b.username.toLowerCase(), b);
    }
    return { map, byUser };
  }, [bots]);

  function handleSlotChange(idx: number, field: 'username' | 'password', value: string) {
    onChangeSlots(
      slots.map((s) => (s.slotIndex === idx ? { ...s, [field]: value } : s))
    );
  }

  function handleGenerate() {
    const startTrim = rangeStart.trim();
    const endTrim = rangeEnd.trim();
    if (!/^\d+$/.test(startTrim) || !/^\d+$/.test(endTrim)) {
      onNotify('error', 'AWAL dan AKHIR harus berupa angka.');
      return;
    }
    const startNum = Number.parseInt(startTrim, 10);
    const endNum = Number.parseInt(endTrim, 10);
    if (endNum < startNum) {
      onNotify('error', 'Angka AKHIR tidak boleh lebih kecil dari AWAL.');
      return;
    }

    const usePad = /^0\d+/.test(startTrim) || /^0\d+/.test(endTrim);
    const padLen = usePad ? Math.max(startTrim.length, endTrim.length) : 1;
    const totalRange = endNum - startNum + 1;
    let chosenNumbers: number[] = [];

    if (totalRange <= 10) {
      for (let n = startNum; n <= endNum; n++) {
        chosenNumbers.push(n);
      }
    } else {
      for (let i = 0; i < 10; i++) {
        const val = Math.round(startNum + (i * (endNum - startNum)) / 9);
        chosenNumbers.push(val);
      }
    }

    const generated: TroopSlotDraft[] = Array.from({ length: 10 }, (_, i) => {
      const existing = slots[i];
      if (i < chosenNumbers.length) {
        const numStr = usePad
          ? String(chosenNumbers[i]).padStart(padLen, '0')
          : String(chosenNumbers[i]);
        return {
          slotIndex: i + 1,
          username: `${prefix.trim()}${numStr}${suffix.trim()}`,
          password: existing?.password || passwordAll || '',
        };
      }
      return {
        slotIndex: i + 1,
        username: '',
        password: existing?.password || '',
      };
    });

    onChangeSlots(generated);
    onNotify(
      'success',
      `${chosenNumbers.length} username troop berhasil digenerate (${startTrim}–${endTrim}).`
    );
  }

  function handleSetPasswordAll() {
    if (!passwordAll) {
      onNotify('error', 'Masukkan password pada kolom PASSWORDALL terlebih dahulu.');
      return;
    }
    onChangeSlots(slots.map((s) => ({ ...s, password: passwordAll })));
    onNotify('success', 'Password diterapkan ke seluruh slot ID.');
  }

  function handleSavePreset() {
    const rawName = presetName.trim().replace(/\.(json|txt)$/i, '').trim() || 'multi1';
    const filled = slots.filter((s) => s.username.trim());
    if (filled.length === 0) {
      onNotify('error', 'Tidak ada akun di slot untuk disimpan.');
      return;
    }

    writeStoredPreset('migsock_troop_presets', rawName, slots);
    setSavedPresetNames(Object.keys(readStoredPresetMap<TroopSlotDraft[]>('migsock_troop_presets')));

    const filename = `${rawName}.${saveFormat}`;
    const mimeType = saveFormat === 'json' ? 'application/json' : 'text/plain';
    const content =
      saveFormat === 'json'
        ? JSON.stringify(filled, null, 2)
        : filled.map((s) => `${s.username}:${s.password}`).join('\n');
    const res = exportPresetFile(filename, content, mimeType, 'migsock');
    if (!res.ok) {
      onNotify('error', `Gagal mendownload file "${filename}".`);
      return;
    }
    if (res.savedToAndroid && res.location) {
      onNotify(
        'success',
        `Preset "${rawName}" (${filled.length} akun) didownload ke ${res.location}.`
      );
    } else {
      onNotify(
        'success',
        `Preset "${rawName}" disimpan & file "${filename}" didownload (folder migsock, ${filled.length} akun).`
      );
    }
  }

  function updatePresetName(next: string) {
    setPresetName(next);
    localStorage.setItem('migsock_setting_preset_name', next);
  }

  function handleLoadPreset() {
    setSavedPresetNames(Object.keys(readStoredPresetMap<TroopSlotDraft[]>('migsock_troop_presets')));
    setLoadModalOpen(true);
  }

  function handleLoadStoredPreset(name: string) {
    const store = readStoredPresetMap<TroopSlotDraft[]>('migsock_troop_presets');
    const items = store[name];
    if (!Array.isArray(items)) {
      onNotify('error', `Preset "${name}" tidak ditemukan.`);
      return;
    }
    const normalized: TroopSlotDraft[] = Array.from({ length: 10 }, (_, idx) => {
      const found = items[idx];
      return {
        slotIndex: idx + 1,
        username: String(found?.username ?? ''),
        password: String(found?.password ?? ''),
      };
    });
    onChangeSlots(normalized);
    updatePresetName(name);
    setLoadModalOpen(false);
    onNotify('success', `Preset "${name}" berhasil dimuat.`);
  }

  function handleDeleteStoredPreset(name: string) {
    deleteStoredPreset('migsock_troop_presets', name);
    setSavedPresetNames(Object.keys(readStoredPresetMap<TroopSlotDraft[]>('migsock_troop_presets')));
    onNotify('success', `Preset "${name}" dihapus.`);
  }

  function handleFilePicked(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const baseName = file.name.replace(/\.(json|txt)$/i, '').trim() || 'multi1';
    const isTxt = /\.txt$/i.test(file.name);
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const text = String(reader.result ?? '');
        let parsed: TroopSlotDraft[] = [];
        if (file.name.endsWith('.json') || text.trim().startsWith('[')) {
          const arr = JSON.parse(text) as Array<{ username?: string; password?: string; slotIndex?: number }>;
          parsed = arr.slice(0, 10).map((item, idx) => ({
            slotIndex: idx + 1,
            username: String(item.username ?? ''),
            password: String(item.password ?? ''),
          }));
        } else {
          const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 10);
          parsed = lines.map((line, idx) => {
            const sep = line.includes(':') ? line.indexOf(':') : line.indexOf('|');
            return {
              slotIndex: idx + 1,
              username: sep > 0 ? line.slice(0, sep).trim() : line,
              password: sep > 0 ? line.slice(sep + 1).trim() : '',
            };
          });
        }
        while (parsed.length < 10) {
          parsed.push({ slotIndex: parsed.length + 1, username: '', password: '' });
        }
        onChangeSlots(parsed);
        updatePresetName(baseName);
        writeStoredPreset('migsock_troop_presets', baseName, parsed);
        setSavedPresetNames(Object.keys(readStoredPresetMap<TroopSlotDraft[]>('migsock_troop_presets')));
        if (isTxt) setSaveFormat('txt');
        else if (/\.json$/i.test(file.name)) setSaveFormat('json');
        setLoadModalOpen(false);
        onNotify('success', `${file.name} berhasil dimuat.`);
      } catch {
        onNotify('error', 'Format file tidak valid.');
      }
    };
    reader.readAsText(file);
    e.target.value = '';
  }

  async function handleLoginAll() {
    const filled = slots.filter((s) => s.username.trim() && s.password);
    if (filled.length === 0) {
      onNotify('error', 'Isi minimal 1 username dan password terlebih dahulu.');
      return;
    }
    setBusyAction('login');
    try {
      const res = await apiRequest<{ count: number }>('/api/troops/login-all', 'POST', {
        slots: filled,
        connectNow: true,
      });
      onNotify('success', `Memproses login WebSocket untuk ${res.count} akun troop.`);
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusyAction((prev) => (prev === 'login' ? null : prev));
    }
  }

  async function handleLogoutAll() {
    setBusyAction('logout');
    try {
      const res = await apiRequest<{ snapshot?: unknown }>('/api/bots/disconnect-all', 'POST');
      if (!res?.snapshot) {
        await refreshEngineSnapshot();
      }
      window.setTimeout(() => {
        void refreshEngineSnapshot();
      }, 250);
      onNotify('success', 'Seluruh akun troop & bank diputuskan (logout).');
    } catch (err) {
      onNotify('error', (err as Error).message);
    } finally {
      setBusyAction(null);
    }
  }

  async function handlePingAll() {
    try {
      const res = await apiRequest<{ count: number }>('/api/bots/ping', 'POST');
      onNotify('success', `Ping dikirim ke ${res.count} socket aktif.`);
    } catch (err) {
      onNotify('error', (err as Error).message);
    }
  }

  async function handlePingOne(botId: string, username: string) {
    try {
      await apiRequest('/api/bots/ping', 'POST', { botId });
      onNotify('success', `Ping dikirim untuk ${username}.`);
    } catch (err) {
      onNotify('error', (err as Error).message);
    }
  }

  function renderStatusDot(bot?: BotPublicState) {
    if (!bot || bot.status === 'disconnected') {
      return (
        <span
          title="Terputus"
          className={`inline-flex h-5 w-5 items-center justify-center rounded-full border ${
            theme.isDark ? 'border-slate-700 bg-slate-800/70' : 'border-slate-300 bg-slate-200'
          }`}
        >
          <span className="h-2 w-2 rounded-full bg-slate-500" />
        </span>
      );
    }
    if (bot.status === 'ready') {
      const remCdMs =
        typeof bot.kickCooldownUntilMs === 'number'
          ? Math.max(0, bot.kickCooldownUntilMs - cooldownNowMs)
          : 0;
      if (remCdMs > 0) {
        return (
          <span
            title={`Isolasi reject (${Math.ceil(remCdMs)} ms)`}
            className="inline-flex h-5 w-5 items-center justify-center rounded-full border border-amber-500/45 bg-amber-500/20"
          >
            <span className="h-2.5 w-2.5 rounded-full bg-amber-400" />
          </span>
        );
      }
      return (
        <span
          title={`session.ready (${bot.latencyMs ?? '-'} ms)`}
          className="inline-flex h-5 w-5 items-center justify-center rounded-full border border-emerald-500/40 bg-emerald-500/20"
        >
          <span className="h-2.5 w-2.5 rounded-full bg-emerald-400" />
        </span>
      );
    }
    if (bot.status === 'connecting' || bot.status === 'authenticating') {
      return (
        <span
          title={bot.status}
          className="inline-flex h-5 w-5 items-center justify-center rounded-full border border-amber-500/40 bg-amber-500/20"
        >
          <span className="h-2.5 w-2.5 rounded-full bg-amber-400" />
        </span>
      );
    }
    return (
      <span
        title={bot.lastError || bot.status}
        className="inline-flex h-5 w-5 items-center justify-center rounded-full border border-rose-500/40 bg-rose-500/20"
      >
        <span className="h-2.5 w-2.5 rounded-full bg-rose-500" />
      </span>
    );
  }

  return (
    <div className="space-y-4">
      <input
        ref={fileInputRef}
        type="file"
        accept=".json,.txt"
        onChange={handleFilePicked}
        className="hidden"
      />

      {/* Top Desktop Grid for Ganti UI + Generator + SaveLoad */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <div className="space-y-4 lg:col-span-5">
          {/* Ganti UI Card */}
          <section className={`rounded-2xl border p-4 ${theme.cardBg} ${theme.cardBorder}`}>
            <div className="mb-2.5 flex items-center gap-2 text-sm font-semibold">
              <Palette className="h-4 w-4 text-rose-400" />
              <span>Ganti UI</span>
            </div>
            <select
              value={themeId}
              onChange={(e) => onChangeTheme(e.target.value as UiThemeId)}
              className={`w-full rounded-xl border px-3.5 py-2.5 text-sm font-medium focus:outline-none ${theme.inputBg} ${theme.inputBorder}`}
            >
              {(Object.keys(UI_THEMES) as UiThemeId[]).map((id) => (
                <option key={id} value={id}>
                  {UI_THEMES[id].label}
                </option>
              ))}
            </select>
          </section>

          {isOwner && onOpenAccessManager && (
            <section className={`rounded-2xl border p-4 ${theme.cardBg} ${theme.cardBorder}`}>
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2 text-sm font-semibold min-w-0">
                  <Shield
                    className={`h-4 w-4 shrink-0 ${
                      theme.isDark ? 'text-[#D6F943]' : 'text-emerald-600'
                    }`}
                  />
                  <span className="truncate">Kelola Lock Username &amp; Device</span>
                </div>
                <button
                  type="button"
                  onClick={onOpenAccessManager}
                  className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-extrabold uppercase tracking-wider shrink-0 ${theme.limeBtn}`}
                >
                  <Shield className="h-3.5 w-3.5" />
                  <span>BUKA MENU</span>
                </button>
              </div>
            </section>
          )}

          {/* Troop Generator & Password All Card */}
          <section className={`rounded-2xl border p-4 space-y-3.5 ${theme.cardBg} ${theme.cardBorder}`}>
            <div className="grid grid-cols-2 sm:grid-cols-12 gap-2">
              <div className="col-span-1 sm:col-span-4">
                <label className={`mb-1 block text-[10px] font-semibold tracking-wider uppercase ${theme.textMuted}`}>
                  NAMETROOP AWAL
                </label>
                <input
                  type="text"
                  value={prefix}
                  onChange={(e) => setPrefix(e.target.value)}
                  placeholder="contoh: multy."
                  className={`w-full rounded-xl border px-2.5 py-2 text-xs font-mono focus:outline-none ${theme.inputBg} ${theme.inputBorder}`}
                />
              </div>
              <div className="col-span-1 sm:col-span-4">
                <label className={`mb-1 block text-[10px] font-semibold tracking-wider uppercase ${theme.textMuted}`}>
                  NAMETROOP AKHIR
                </label>
                <input
                  type="text"
                  value={suffix}
                  onChange={(e) => setSuffix(e.target.value)}
                  placeholder="contoh: .multy"
                  className={`w-full rounded-xl border px-2.5 py-2 text-xs font-mono focus:outline-none ${theme.inputBg} ${theme.inputBorder}`}
                />
              </div>
              <div className="col-span-1 sm:col-span-2">
                <label className={`mb-1 block text-[10px] font-semibold tracking-wider uppercase ${theme.textMuted}`}>
                  AWAL
                </label>
                <input
                  type="text"
                  value={rangeStart}
                  onChange={(e) => setRangeStart(e.target.value)}
                  className={`w-full rounded-xl border px-2 py-2 text-center text-xs font-mono tabular-nums focus:outline-none ${theme.inputBg} ${theme.inputBorder}`}
                />
              </div>
              <div className="col-span-1 sm:col-span-2">
                <label className={`mb-1 block text-[10px] font-semibold tracking-wider uppercase ${theme.textMuted}`}>
                  AKHIR
                </label>
                <input
                  type="text"
                  value={rangeEnd}
                  onChange={(e) => setRangeEnd(e.target.value)}
                  className={`w-full rounded-xl border px-2 py-2 text-center text-xs font-mono tabular-nums focus:outline-none ${theme.inputBg} ${theme.inputBorder}`}
                />
              </div>
            </div>

            <button
              type="button"
              onClick={handleGenerate}
              className={`flex w-full items-center justify-center gap-2 rounded-xl py-3 text-xs font-bold tracking-wider uppercase transition-colors ${theme.limeBtn}`}
            >
              <Sun className="h-4 w-4" />
              GENERATE
            </button>

            <div>
              <label className={`mb-1 block text-[10px] font-semibold tracking-wider uppercase ${theme.textMuted}`}>
                PASSWORDALL
              </label>
              <div className="flex gap-2">
                <input
                  type="password"
                  value={passwordAll}
                  onChange={(e) => setPasswordAll(e.target.value)}
                  placeholder="Password semua ID"
                  className={`min-w-0 flex-1 rounded-xl border px-3 py-2 text-xs font-mono focus:outline-none ${theme.inputBg} ${theme.inputBorder}`}
                />
                <button
                  type="button"
                  onClick={handleSetPasswordAll}
                  className={`inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-bold uppercase tracking-wide whitespace-nowrap shrink-0 ${theme.darkBtn}`}
                >
                  <KeyRound className="h-3.5 w-3.5" />
                  SET PASS
                </button>
              </div>
            </div>
          </section>

          {/* SAVELOAD Card */}
          <section className={`rounded-2xl border p-4 ${theme.cardBg} ${theme.cardBorder}`}>
            <label className={`mb-1.5 block text-[10px] font-semibold tracking-wider uppercase ${theme.textMuted}`}>
              SAVELOAD
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={presetName}
                onChange={(e) => updatePresetName(e.target.value)}
                placeholder="multi1"
                className={`min-w-[100px] flex-1 rounded-xl border px-3 py-2 text-xs font-mono focus:outline-none ${theme.inputBg} ${theme.inputBorder}`}
              />
              <select
                value={saveFormat}
                onChange={(e) => setSaveFormat(e.target.value as 'json' | 'txt')}
                className={`rounded-xl border px-2.5 py-2 text-xs font-mono focus:outline-none ${theme.inputBg} ${theme.inputBorder}`}
              >
                <option value="json">JSON</option>
                <option value="txt">TXT</option>
              </select>
              <button
                type="button"
                onClick={handleSavePreset}
                className={`inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-bold uppercase tracking-wide whitespace-nowrap shrink-0 ${theme.limeBtn}`}
              >
                <Save className="h-3.5 w-3.5" />
                SAVE
              </button>
              <button
                type="button"
                onClick={handleLoadPreset}
                className={`inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-bold uppercase tracking-wide whitespace-nowrap shrink-0 ${theme.darkBtn}`}
              >
                <FolderUp className="h-3.5 w-3.5" />
                LOAD
              </button>
            </div>
          </section>
        </div>

        {/* Right/Bottom: Multi-ID Troop Table + LOGIN ALL / LOGOUT ALL */}
        <div className="space-y-4 lg:col-span-7">
          <section className={`rounded-2xl border overflow-hidden ${theme.cardBg} ${theme.cardBorder}`}>
            <div className={`grid grid-cols-12 items-center gap-1.5 sm:gap-2 border-b px-2.5 sm:px-4 py-3 text-[10px] font-bold tracking-wider uppercase ${theme.cardBorder} ${theme.textMuted}`}>
              <div className="col-span-5">USERNAME</div>
              <div className="col-span-4 truncate">PASS / SALDO</div>
              <div className="col-span-3 flex items-center justify-end gap-1.5">
                <button
                  type="button"
                  onClick={() => void handlePingAll()}
                  disabled={!bots.some((b) => b.status === 'ready')}
                  className={`inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[9px] font-bold uppercase disabled:opacity-40 ${theme.darkBtn}`}
                >
                  <Activity className={`h-3 w-3 ${theme.isDark ? 'text-emerald-400' : 'text-emerald-600'}`} />
                  PING
                </button>
                <span className="hidden sm:inline">STATUS</span>
              </div>
            </div>

            <div className={`max-h-[540px] divide-y overflow-y-auto migsock-list-opt ${theme.cardBorder}`}>
              {slots.map((slot) => {
                const bot =
                  botBySlotOrUser.map.get(slot.slotIndex) ??
                  (slot.username.trim()
                    ? botBySlotOrUser.byUser.get(slot.username.trim().toLowerCase())
                    : undefined);

                return (
                  <div
                    key={slot.slotIndex}
                    className="grid grid-cols-12 items-center gap-1.5 sm:gap-2 px-2.5 sm:px-3 py-2.5"
                  >
                    <div className="col-span-5">
                      <input
                        type="text"
                        value={slot.username}
                        onChange={(e) => handleSlotChange(slot.slotIndex, 'username', e.target.value)}
                        placeholder={`Username ${slot.slotIndex}`}
                        className={`w-full rounded-xl border px-2.5 sm:px-3 py-2 text-xs font-mono focus:outline-none ${theme.inputBg} ${theme.inputBorder}`}
                      />
                    </div>
                    <div className="col-span-4 flex items-center gap-1.5 sm:gap-2">
                      <input
                        type="password"
                        value={slot.password}
                        onChange={(e) => handleSlotChange(slot.slotIndex, 'password', e.target.value)}
                        placeholder={`Pass ${slot.slotIndex}`}
                        className={`min-w-0 flex-1 rounded-xl border px-2 sm:px-3 py-2 text-xs font-mono focus:outline-none ${theme.inputBg} ${theme.inputBorder}`}
                      />
                      <span
                        className={`shrink-0 font-mono text-[11px] font-semibold tabular-nums ${
                          theme.isDark ? 'text-emerald-400' : 'text-emerald-700'
                        }`}
                      >
                        {bot?.wallet ? bot.wallet.balance_cr : '0'}
                      </span>
                    </div>
                    <div className="col-span-3 flex items-center justify-end gap-1 sm:gap-1.5">
                      {bot?.status === 'ready' &&
                        typeof bot.kickCooldownUntilMs === 'number' &&
                        bot.kickCooldownUntilMs > cooldownNowMs && (
                          <span
                            className={`rounded px-1.5 py-0.5 font-mono text-[9px] font-bold tabular-nums ${
                              theme.isDark
                                ? 'bg-amber-500/20 text-amber-300'
                                : 'bg-amber-100 text-amber-800'
                            }`}
                          >
                            CD {((bot.kickCooldownUntilMs - cooldownNowMs) / 1000).toFixed(1)}s
                          </span>
                        )}
                      {bot?.status === 'ready' && (
                        <button
                          type="button"
                          onClick={() => void handlePingOne(bot.id, bot.username)}
                          className={`font-mono text-[10px] font-semibold tabular-nums hover:underline ${
                            theme.isDark ? 'text-emerald-400' : 'text-emerald-700'
                          }`}
                        >
                          {bot.latencyMs !== null ? `${bot.latencyMs}ms` : 'ping'}
                        </button>
                      )}
                      {renderStatusDot(bot)}
                    </div>
                    {bot?.lastError && (
                      <div className={`col-span-12 px-1 text-[10px] font-mono truncate ${theme.isDark ? 'text-rose-400' : 'text-rose-600'}`}>
                        Slot {slot.slotIndex}: {bot.lastError}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </section>

          {/* Bottom LOGIN ALL / LOGOUT ALL Bar */}
          <section className={`rounded-2xl border p-3.5 ${theme.cardBg} ${theme.cardBorder}`}>
            <div className="grid grid-cols-2 gap-3">
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void handleLoginAll()}
                className={`flex items-center justify-center gap-2 rounded-xl py-3 text-xs font-bold tracking-wider uppercase transition-colors disabled:opacity-50 ${theme.limeBtn}`}
              >
                <LogIn className="h-4 w-4" />
                LOGIN ALL
              </button>
              <button
                type="button"
                disabled={busyAction === 'logout'}
                onClick={() => void handleLogoutAll()}
                className={`flex items-center justify-center gap-2 rounded-xl py-3 text-xs font-bold tracking-wider uppercase transition-colors disabled:opacity-50 ${theme.coralBtn}`}
              >
                <LogOut className="h-4 w-4" />
                LOGOUT ALL
              </button>
            </div>
          </section>
        </div>
      </div>

      {loadModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4">
          <div
            className={`w-full max-w-md rounded-2xl border p-5 shadow-lg space-y-4 ${theme.cardBg} ${theme.cardBorder}`}
          >
            <div className="flex items-center justify-between">
              <h3 className="font-display text-sm font-bold uppercase tracking-wider">
                LOAD PRESET TROOP
              </h3>
              <button
                type="button"
                onClick={() => setLoadModalOpen(false)}
                className={`rounded-lg p-1 ${
                  theme.isDark ? 'text-slate-400 hover:text-slate-200' : 'text-slate-500 hover:text-slate-800'
                }`}
                aria-label="Tutup"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="max-h-56 space-y-2 overflow-y-auto">
              {savedPresetNames.length === 0 ? (
                <p className={`rounded-xl border px-3 py-4 text-center text-xs ${theme.inputBg} ${theme.inputBorder} ${theme.textMuted}`}>
                  Belum ada preset tersimpan di perangkat. Tekan SAVE dulu atau pilih dari file.
                </p>
              ) : (
                savedPresetNames.map((name) => (
                  <div
                    key={name}
                    className={`flex items-center justify-between gap-2 rounded-xl border px-3 py-2 ${theme.inputBg} ${theme.inputBorder}`}
                  >
                    <span className="truncate font-mono text-xs font-semibold">{name}</span>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => handleLoadStoredPreset(name)}
                        className={`rounded-lg px-3 py-1.5 text-[11px] font-bold uppercase ${theme.limeBtn}`}
                      >
                        MUAT
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDeleteStoredPreset(name)}
                        aria-label={`Hapus preset ${name}`}
                        className={`rounded-lg border p-1.5 ${
                          theme.isDark
                            ? 'border-rose-500/40 bg-rose-950/40 text-rose-300 hover:bg-rose-900/50'
                            : 'border-rose-300 bg-rose-50 text-rose-700 hover:bg-rose-100'
                        }`}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>

            <div className="flex gap-2 pt-1">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className={`flex flex-1 items-center justify-center gap-2 rounded-xl py-2.5 text-xs font-bold uppercase tracking-wide ${theme.darkBtn}`}
              >
                <FolderUp className="h-4 w-4" />
                PILIH FILE (.JSON / .TXT)
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}, (prev, next) => {
  if (prev.isActive === false && next.isActive === false) return true;
  return (
    prev.isActive === next.isActive &&
    prev.theme === next.theme &&
    prev.themeId === next.themeId &&
    prev.slots === next.slots &&
    prev.bots === next.bots &&
    prev.isOwner === next.isOwner &&
    prev.onChangeTheme === next.onChangeTheme &&
    prev.onChangeSlots === next.onChangeSlots &&
    prev.onNotify === next.onNotify &&
    prev.onOpenAccessManager === next.onOpenAccessManager
  );
});
