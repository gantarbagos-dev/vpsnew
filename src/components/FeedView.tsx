import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ArrowDown,
  ArrowUp,
  Loader2,
  LogIn,
  LogOut,
  Send,
  Smile,
  Trash2,
  X,
} from 'lucide-react';
import type { EngineSnapshot, RoomTextEvent } from '../types';
import type { UiThemeTokens } from '../lib/themes';
import { apiRequest } from '../lib/api';

interface FeedViewProps {
  isActive?: boolean;
  theme: UiThemeTokens;
  snapshot: EngineSnapshot;
  onNotify: (type: 'success' | 'error', message: string) => void;
}

const BANK_FEED_ROOM_STORAGE_KEY = 'migsock_bank_feed_room';

const EMOTICON_MAP: Record<string, string> = {
  ':)': '😊',
  ':-)': '😊',
  ':(': '😞',
  ':-(': '😞',
  ':D': '😄',
  ':-D': '😄',
  ';)': '😉',
  ';-)': '😉',
  ':P': '😛',
  ':p': '😛',
  ':-P': '😛',
  ':-p': '😛',
  ':O': '😮',
  ':o': '😮',
  ':-O': '😮',
  ":'(": '😢',
  ':*': '😘',
  ':-*': '😘',
  '</3': '💔',
  '<3': '❤️',
  'B)': '😎',
  '8)': '😎',
  XD: '😆',
  xD: '😆',
  '-_-': '😑',
  T_T: '😭',
  '^_^': '😁',
  ':v': '😏',
  '(y)': '👍',
  '(Y)': '👍',
  '(n)': '👎',
  '(N)': '👎',
  ':|': '😐',
  ':/': '😕',
  ':\\': '😕',
};

const EMOTICON_TOKENS_SORTED = Object.keys(EMOTICON_MAP).sort((a, b) => b.length - a.length);

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const EMOTICON_REGEX = new RegExp(
  `(^|\\s)(${EMOTICON_TOKENS_SORTED.map(escapeRegex).join('|')})(?=$|\\s|[.,!?])`,
  'g'
);

interface EmoticonPickerItem {
  insert: string;
  display: string;
  label: string;
}

const EMOTICON_PICKER_ITEMS: EmoticonPickerItem[] = [
  { insert: ':)', display: '😊', label: 'Senyum :)' },
  { insert: ':D', display: '😄', label: 'Tertawa :D' },
  { insert: ';)', display: '😉', label: 'Kedip ;)' },
  { insert: ':P', display: '😛', label: 'Melet :P' },
  { insert: 'XD', display: '😆', label: 'Ngakak XD' },
  { insert: 'B)', display: '😎', label: 'Keren B)' },
  { insert: ':*', display: '😘', label: 'Cium :*' },
  { insert: '<3', display: '❤️', label: 'Hati <3' },
  { insert: ':(', display: '😞', label: 'Sedih :(' },
  { insert: ":'(", display: '😢', label: 'Menangis' },
  { insert: 'T_T', display: '😭', label: 'Nangis T_T' },
  { insert: ':O', display: '😮', label: 'Kaget :O' },
  { insert: '-_-', display: '😑', label: 'Datar -_-' },
  { insert: ':/', display: '😕', label: 'Bingung :/' },
  { insert: ':v', display: '😏', label: 'Cengir :v' },
  { insert: '^_^', display: '😁', label: 'Ceria ^_^' },
  { insert: '(y)', display: '👍', label: 'Jempol (y)' },
  { insert: '(n)', display: '👎', label: 'Kurang (n)' },
  { insert: '🔥', display: '🔥', label: 'Api' },
  { insert: '🙏', display: '🙏', label: 'Terima kasih' },
  { insert: '🎉', display: '🎉', label: 'Pesta' },
  { insert: '😂', display: '😂', label: 'Ketawa' },
  { insert: '🥰', display: '🥰', label: 'Suka' },
  { insert: '🤝', display: '🤝', label: 'Salam' },
  { insert: '⚡', display: '⚡', label: 'Cepat' },
  { insert: '💪', display: '💪', label: 'Semangat' },
  { insert: '😅', display: '😅', label: 'Canggung' },
  { insert: '🤔', display: '🤔', label: 'Mikir' },
  { insert: '👏', display: '👏', label: 'Tepuk tangan' },
  { insert: '🫡', display: '🫡', label: 'Siap' },
];

function renderMessageWithEmoticons(text: string): React.ReactNode {
  if (!text) return null;
  const parts: React.ReactNode[] = [];
  let lastIndex = 0;
  EMOTICON_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  let keyIdx = 0;

  while ((match = EMOTICON_REGEX.exec(text)) !== null) {
    const fullMatchStart = match.index;
    const prefix = match[1];
    const token = match[2];
    const emoji = EMOTICON_MAP[token];
    if (!emoji) continue;

    if (fullMatchStart > lastIndex) {
      parts.push(text.slice(lastIndex, fullMatchStart));
    }
    if (prefix) {
      parts.push(prefix);
    }
    parts.push(
      <span
        key={`em-${keyIdx++}`}
        title={token}
        className="inline-block text-[1.15em] leading-none align-middle"
      >
        {emoji}
      </span>
    );
    lastIndex = fullMatchStart + match[0].length;
  }

  if (lastIndex === 0) return text;
  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }
  return parts;
}

function formatEventTime(ts: string): string {
  const ms = Date.parse(ts);
  if (!Number.isFinite(ms)) return '';
  return new Date(ms).toLocaleTimeString('id-ID', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function formatBubbleTime(ts: string): string {
  const ms = Date.parse(ts);
  if (!Number.isFinite(ms)) return '';
  return new Date(ms).toLocaleTimeString('id-ID', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
  });
}

const CHAT_EVENT_TYPES = new Set([
  'room.text',
  'room.message.received',
  'room.message',
  'room.chat',
]);

const SYSTEM_KINDS = new Set([
  'system',
  'server',
  'notice',
  'info',
  'room',
  'admin',
  'kick',
  'event',
  'announcement',
]);

const SYSTEM_USERS = new Set([
  'system',
  'server',
  'mig33',
  'room',
  'admin',
  'notice',
  'moderator',
  'roombot',
]);

function isChatEvent(ev: RoomTextEvent): boolean {
  const evType = ev.eventType.trim().toLowerCase();
  const kind = (ev.messageKind || '').trim().toLowerCase();
  const user = ev.username.trim().toLowerCase();
  if (!CHAT_EVENT_TYPES.has(evType)) return false;
  if (SYSTEM_KINDS.has(kind)) return false;
  if (!user || SYSTEM_USERS.has(user)) return false;
  if (!ev.text.trim()) return false;
  return true;
}

function formatActivityLabel(eventType: string): string {
  const lt = eventType.trim().toLowerCase();
  if (lt === 'room.joined') return 'masuk';
  if (lt === 'room.left') return 'keluar';
  if (lt === 'room.kicked') return 'kicked';
  if (lt === 'room.notice' || lt === 'room.system') return 'info';
  return eventType.replace(/^room\./, '');
}

export const FeedView: React.FC<FeedViewProps> = React.memo(({
  isActive,
  theme,
  snapshot,
  onNotify,
}) => {
  const { roomEvents, bankBot } = snapshot;
  const bankReady = bankBot?.status === 'ready';
  const bankUsername = bankBot?.username ?? '';
  const bankJoinedRooms = bankBot?.joinedRooms ?? [];

  const [joinInput, setJoinInput] = useState('');
  const [selectedRoom, setSelectedRoom] = useState<string>(() => {
    try {
      return localStorage.getItem(BANK_FEED_ROOM_STORAGE_KEY) || 'all';
    } catch {
      return 'all';
    }
  });
  const [draftMsg, setDraftMsg] = useState('');
  const [showEmojiPicker, setShowEmojiPicker] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [showScrollDown, setShowScrollDown] = useState(false);
  const [showScrollUp, setShowScrollUp] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);

  const listRef = useRef<HTMLDivElement | null>(null);
  const msgInputRef = useRef<HTMLInputElement | null>(null);
  const pickerRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const lastSeenEventIdRef = useRef<string>('');
  const prevSelectedRoomRef = useRef<string>(selectedRoom);

  const bankJoinedLower = useMemo(
    () => new Set(bankJoinedRooms.map((r) => r.trim().toLowerCase())),
    [bankJoinedRooms]
  );

  // Keep selectedRoom synced cleanly with joined rooms
  useEffect(() => {
    if (selectedRoom === 'all') return;
    const stillJoined = bankJoinedRooms.some(
      (r) => r.trim().toLowerCase() === selectedRoom.trim().toLowerCase()
    );
    if (!stillJoined && bankJoinedRooms.length > 0) {
      setSelectedRoom(bankJoinedRooms[0]);
    } else if (!stillJoined && bankJoinedRooms.length === 0) {
      setSelectedRoom('all');
    }
  }, [bankJoinedRooms, selectedRoom]);

  useEffect(() => {
    try {
      localStorage.setItem(BANK_FEED_ROOM_STORAGE_KEY, selectedRoom);
    } catch {
      // ignore storage errors
    }
  }, [selectedRoom]);

  useEffect(() => {
    if (!showEmojiPicker) return;
    const handleOutsideClick = (event: MouseEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(event.target as Node)) {
        setShowEmojiPicker(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, [showEmojiPicker]);

  const viewingRoom =
    selectedRoom !== 'all'
      ? bankJoinedRooms.find(
          (r) => r.trim().toLowerCase() === selectedRoom.trim().toLowerCase()
        ) || selectedRoom
      : '';
  const viewingRoomLower = viewingRoom.trim().toLowerCase();

  // Room used when sending a chat message from composer
  const sendTargetRoom = viewingRoom || bankJoinedRooms[0] || '';

  const chronologicalEvents = useMemo(() => {
    const filtered = viewingRoomLower
      ? roomEvents.filter((ev) => ev.room.trim().toLowerCase() === viewingRoomLower)
      : roomEvents;

    // Reverse to oldest -> newest like a messenger thread
    const ordered = [...filtered].reverse();

    // Defensive dedup only for legacy mixed echo types ('room.text' vs 'room.message.received')
    const deduped: RoomTextEvent[] = [];
    for (const ev of ordered) {
      if (isChatEvent(ev) && deduped.length > 0) {
        const prev = deduped[deduped.length - 1];
        if (
          isChatEvent(prev) &&
          prev.eventType.toLowerCase() !== ev.eventType.toLowerCase() &&
          prev.room.trim().toLowerCase() === ev.room.trim().toLowerCase() &&
          prev.username.trim().toLowerCase() === ev.username.trim().toLowerCase() &&
          prev.text === ev.text
        ) {
          const dt = Math.abs(Date.parse(ev.timestamp) - Date.parse(prev.timestamp));
          if (!Number.isFinite(dt) || dt < 10_000) {
            // Keep the server-confirmed message.received entry
            if (ev.eventType.toLowerCase() === 'room.message.received') {
              deduped[deduped.length - 1] = ev;
            }
            continue;
          }
        }
      }
      deduped.push(ev);
    }
    return deduped;
  }, [roomEvents, viewingRoomLower]);

  const latestEventId =
    chronologicalEvents.length > 0
      ? chronologicalEvents[chronologicalEvents.length - 1].id
      : '';

  const updateScrollButtons = () => {
    const el = listRef.current;
    if (!el) return;
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    const distFromBottom = maxScroll - el.scrollTop;
    const nearBottom = distFromBottom < 80;
    const hasOverflow = maxScroll > 60;
    stickToBottomRef.current = nearBottom;
    setShowScrollDown(hasOverflow && !nearBottom);
    setShowScrollUp(hasOverflow && el.scrollTop > 120);
    if (nearBottom) {
      setUnreadCount(0);
    }
  };

  const scrollToBottom = (smooth = false) => {
    const el = listRef.current;
    if (!el) return;
    el.scrollTo({
      top: el.scrollHeight,
      behavior: smooth ? 'smooth' : 'auto',
    });
    stickToBottomRef.current = true;
    setShowScrollDown(false);
    setUnreadCount(0);
    setShowScrollUp(el.scrollHeight - el.clientHeight > 120);
  };

  const scrollToTop = (smooth = true) => {
    const el = listRef.current;
    if (!el) return;
    el.scrollTo({
      top: 0,
      behavior: smooth ? 'smooth' : 'auto',
    });
    stickToBottomRef.current = false;
    setShowScrollUp(false);
    setShowScrollDown(el.scrollHeight - el.clientHeight > 60);
  };

  useEffect(() => {
    if (!isActive) return;
    const switchedRoom = prevSelectedRoomRef.current !== selectedRoom;
    prevSelectedRoomRef.current = selectedRoom;

    if (switchedRoom) {
      lastSeenEventIdRef.current = latestEventId;
      setUnreadCount(0);
      requestAnimationFrame(() => scrollToBottom(false));
      return;
    }

    if (!latestEventId) {
      lastSeenEventIdRef.current = '';
      setUnreadCount(0);
      setShowScrollDown(false);
      setShowScrollUp(false);
      return;
    }

    if (latestEventId !== lastSeenEventIdRef.current) {
      const prevIdx = lastSeenEventIdRef.current
        ? chronologicalEvents.findIndex((ev) => ev.id === lastSeenEventIdRef.current)
        : -1;
      const addedCount =
        prevIdx >= 0 ? Math.max(1, chronologicalEvents.length - 1 - prevIdx) : 1;
      lastSeenEventIdRef.current = latestEventId;

      if (stickToBottomRef.current) {
        requestAnimationFrame(() => scrollToBottom(false));
      } else {
        setUnreadCount((prev) => prev + addedCount);
        requestAnimationFrame(() => updateScrollButtons());
      }
    } else {
      requestAnimationFrame(() => updateScrollButtons());
    }
  }, [latestEventId, isActive, selectedRoom, chronologicalEvents]);

  const handleListScroll = () => {
    updateScrollButtons();
  };

  async function handleJoinRoom(e?: React.FormEvent) {
    e?.preventDefault();
    if (!bankReady || !bankBot) {
      onNotify('error', 'Login akun Bank di tab FLAT terlebih dahulu.');
      return;
    }
    const cleanRoom = joinInput.trim();
    if (!cleanRoom) {
      onNotify('error', 'Ketik nama room terlebih dahulu.');
      return;
    }
    // If already joined, just switch directly to that room
    if (bankJoinedLower.has(cleanRoom.toLowerCase())) {
      const existing =
        bankJoinedRooms.find((r) => r.trim().toLowerCase() === cleanRoom.toLowerCase()) ||
        cleanRoom;
      setSelectedRoom(existing);
      setJoinInput('');
      return;
    }

    setBusyAction('join');
    try {
      await apiRequest('/api/rooms/join', 'POST', {
        botId: bankBot.id,
        room: cleanRoom,
      });
      setSelectedRoom(cleanRoom);
      setJoinInput('');
      stickToBottomRef.current = true;
    } catch (err) {
      onNotify('error', (err as Error).message || 'Gagal join room dengan akun Bank.');
    } finally {
      setBusyAction(null);
    }
  }

  async function handleLeaveRoom(roomName: string) {
    if (!bankReady || !bankBot) {
      onNotify('error', 'Akun Bank belum aktif.');
      return;
    }
    const cleanRoom = roomName.trim();
    if (!cleanRoom) return;

    setBusyAction(`leave:${cleanRoom.toLowerCase()}`);
    try {
      await apiRequest('/api/rooms/leave', 'POST', {
        botId: bankBot.id,
        room: cleanRoom,
      });
    } catch (err) {
      onNotify('error', (err as Error).message || 'Gagal keluar room.');
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSendMessage(e?: React.FormEvent) {
    e?.preventDefault();
    if (!bankReady || !bankBot) {
      onNotify('error', 'Login akun Bank di tab FLAT terlebih dahulu.');
      return;
    }
    const cleanRoom = sendTargetRoom.trim();
    const cleanMsg = draftMsg.trim();
    if (!cleanRoom) {
      onNotify('error', 'Join room terlebih dahulu untuk mengirim pesan.');
      return;
    }
    if (!cleanMsg) return;

    setBusyAction('send');
    try {
      await apiRequest('/api/rooms/message', 'POST', {
        botId: bankBot.id,
        room: cleanRoom,
        message: cleanMsg,
      });
      setDraftMsg('');
      setShowEmojiPicker(false);
      stickToBottomRef.current = true;
      requestAnimationFrame(() => {
        scrollToBottom(true);
        msgInputRef.current?.focus();
      });
    } catch (err) {
      onNotify('error', (err as Error).message || 'Gagal mengirim pesan.');
    } finally {
      setBusyAction(null);
    }
  }

  async function handleClearChat() {
    if (chronologicalEvents.length === 0 || busyAction === 'clear') return;
    setBusyAction('clear');
    try {
      await apiRequest('/api/rooms/events/clear', 'POST', {
        room: viewingRoom || undefined,
      });
      stickToBottomRef.current = true;
      setShowScrollDown(false);
    } catch (err) {
      onNotify('error', (err as Error).message || 'Gagal membersihkan chat.');
    } finally {
      setBusyAction(null);
    }
  }

  function handleInsertEmoticon(insertText: string) {
    const input = msgInputRef.current;
    if (!input) {
      setDraftMsg((prev) => `${prev}${prev && !prev.endsWith(' ') ? ' ' : ''}${insertText} `);
      return;
    }
    const start = input.selectionStart ?? draftMsg.length;
    const end = input.selectionEnd ?? draftMsg.length;
    const before = draftMsg.slice(0, start);
    const after = draftMsg.slice(end);
    const needLeadingSpace = before.length > 0 && !/\s$/.test(before);
    const needTrailingSpace = after.length > 0 && !/^\s/.test(after);
    const piece = `${needLeadingSpace ? ' ' : ''}${insertText}${needTrailingSpace ? ' ' : ' '}`;
    const next = `${before}${piece}${after}`;
    setDraftMsg(next);
    requestAnimationFrame(() => {
      const caret = before.length + piece.length;
      input.focus();
      input.setSelectionRange(caret, caret);
    });
  }

  const trimmedJoinLower = joinInput.trim().toLowerCase();
  const isTypingJoinedRoom = Boolean(trimmedJoinLower) && bankJoinedLower.has(trimmedJoinLower);

  return (
    <div className="space-y-3">
      <section className={`rounded-2xl border overflow-hidden flex flex-col ${theme.cardBg} ${theme.cardBorder}`}>
        {/* Compact Room & Bank Header */}
        <div className={`border-b px-3 py-2.5 sm:px-4 space-y-2.5 ${theme.cardBorder}`}>
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span
                className={`h-2.5 w-2.5 shrink-0 rounded-full ${
                  bankReady
                    ? 'bg-emerald-400'
                    : bankBot?.status === 'connecting' || bankBot?.status === 'authenticating'
                      ? 'bg-amber-400 animate-pulse'
                      : theme.isDark
                        ? 'bg-slate-600'
                        : 'bg-slate-300'
                }`}
              />
              <span className={`text-[11px] font-bold uppercase tracking-wider truncate ${theme.textPrimary}`}>
                {bankReady && bankUsername ? bankUsername : 'BANK OFFLINE'}
              </span>
              {bankReady && sendTargetRoom && (
                <span className={`hidden sm:inline text-[11px] font-mono truncate ${theme.textMuted}`}>
                  · #{sendTargetRoom}
                </span>
              )}
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <span className={`inline-flex items-center gap-1 font-mono text-[10px] tabular-nums ${theme.textMuted}`}>
                <Activity className="h-3 w-3" />
                {chronologicalEvents.length}
              </span>
              <button
                type="button"
                disabled={chronologicalEvents.length === 0 || busyAction === 'clear'}
                onClick={() => void handleClearChat()}
                title={viewingRoom ? `Hapus chat #${viewingRoom}` : 'Hapus semua chat'}
                aria-label="Hapus chat"
                className={`inline-flex h-7 items-center gap-1 rounded-lg border px-2 text-[10px] font-bold uppercase tracking-wider transition-colors disabled:opacity-40 ${theme.darkBtn}`}
              >
                {busyAction === 'clear' ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Trash2 className="h-3 w-3" />
                )}
                <span>Clear</span>
              </button>
            </div>
          </div>

          {/* Join new room row */}
          <form onSubmit={(e) => void handleJoinRoom(e)} className="flex items-center gap-2">
            <input
              type="text"
              value={joinInput}
              disabled={!bankReady}
              onChange={(e) => setJoinInput(e.target.value)}
              placeholder={
                bankReady ? 'Ketik nama room untuk join...' : 'Login Bank di tab FLAT dulu'
              }
              className={`h-9 flex-1 min-w-0 rounded-xl border px-3 text-xs outline-none transition-colors disabled:opacity-50 ${theme.inputBg} ${theme.inputBorder} ${theme.textPrimary}`}
            />
            <button
              type="submit"
              disabled={!bankReady || !joinInput.trim() || busyAction === 'join'}
              className={`inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-xl px-3.5 text-[11px] font-extrabold uppercase tracking-wider transition-colors disabled:opacity-40 ${
                isTypingJoinedRoom ? theme.darkBtn : theme.emeraldBtn
              }`}
            >
              {busyAction === 'join' ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <LogIn className="h-3.5 w-3.5" />
              )}
              <span>{isTypingJoinedRoom ? 'BUKA' : 'JOIN'}</span>
            </button>
          </form>

          {/* Room Switcher Bar: Semua + each joined room with clean leave button */}
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setSelectedRoom('all')}
              className={`h-7 rounded-lg px-2.5 text-[10.5px] font-bold uppercase tracking-wider transition-colors ${
                selectedRoom === 'all' ? theme.limeBtn : theme.darkBtn
              }`}
            >
              Semua
            </button>

            {bankJoinedRooms.map((r) => {
              const active = r.trim().toLowerCase() === viewingRoomLower;
              const leavingThis = busyAction === `leave:${r.trim().toLowerCase()}`;
              return (
                <div
                  key={r}
                  className={`inline-flex h-7 items-center overflow-hidden rounded-lg border text-[11px] font-mono font-semibold transition-colors ${
                    active
                      ? theme.isDark
                        ? 'border-emerald-500/70 bg-emerald-500/15 text-emerald-300'
                        : 'border-emerald-600 bg-emerald-50 text-emerald-800'
                      : `${theme.inputBg} ${theme.inputBorder} ${theme.textMuted}`
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => setSelectedRoom(r)}
                    className="h-full px-2.5 hover:opacity-85 transition-opacity"
                  >
                    #{r}
                  </button>
                  <button
                    type="button"
                    disabled={leavingThis}
                    onClick={() => void handleLeaveRoom(r)}
                    title={`Keluar dari #${r}`}
                    aria-label={`Keluar dari room ${r}`}
                    className={`flex h-full items-center justify-center border-l px-1.5 transition-colors disabled:opacity-40 ${
                      active
                        ? theme.isDark
                          ? 'border-emerald-500/40 text-rose-300 hover:bg-rose-500/20'
                          : 'border-emerald-300 text-rose-600 hover:bg-rose-50'
                        : `${theme.cardBorder} text-rose-400 hover:bg-rose-500/15`
                    }`}
                  >
                    {leavingThis ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <LogOut className="h-3 w-3" />
                    )}
                  </button>
                </div>
              );
            })}
          </div>
        </div>

        {/* Scrollable Messenger Chat & Room Activity Area */}
        <div className="relative">
          <div
            ref={listRef}
            onScroll={handleListScroll}
            className={`h-[58vh] min-h-[320px] max-h-[600px] overflow-y-auto overscroll-contain touch-pan-y px-3 py-3 ${theme.inputBg}`}
          >
            {chronologicalEvents.length === 0 ? (
              <div className={`flex h-full flex-col items-center justify-center gap-1.5 text-center text-xs ${theme.textMuted}`}>
                <span className="text-2xl">💬</span>
                <span>
                  {viewingRoom
                    ? `Belum ada pesan di #${viewingRoom}.`
                    : bankJoinedRooms.length === 0 && bankReady
                      ? 'Ketik nama room di atas lalu tekan JOIN untuk mulai chat.'
                      : 'Belum ada aktivitas room.'}
                </span>
              </div>
            ) : (
              <div className="space-y-1">
                {chronologicalEvents.map((ev, idx) => {
                  const isChat = isChatEvent(ev);
                  const prevEv = idx > 0 ? chronologicalEvents[idx - 1] : null;
                  const prevIsSameSender =
                    isChat &&
                    prevEv !== null &&
                    isChatEvent(prevEv) &&
                    prevEv.username.trim().toLowerCase() === ev.username.trim().toLowerCase() &&
                    prevEv.room.trim().toLowerCase() === ev.room.trim().toLowerCase();

                  const isOwn =
                    Boolean(bankUsername) &&
                    ev.username.trim().toLowerCase() === bankUsername.trim().toLowerCase();

                  if (!isChat) {
                    const lowerType = ev.eventType.toLowerCase();
                    const isKickEvt = lowerType.includes('kick');
                    const isLeaveEvt = lowerType.includes('left');
                    const isJoinEvt = lowerType.includes('joined');
                    const timeStr = formatEventTime(ev.timestamp);
                    const actLabel = formatActivityLabel(ev.eventType);
                    return (
                      <div
                        key={ev.id}
                        className={`my-1.5 mx-auto flex w-full max-w-[96%] items-baseline justify-between gap-2 rounded-lg px-2.5 py-1 font-mono text-[10.5px] ${
                          theme.isDark
                            ? 'bg-slate-900/65 text-slate-400'
                            : 'bg-slate-100/90 text-slate-500'
                        }`}
                      >
                        <div className="min-w-0 break-words">
                          {ev.username && (
                            <span className={`font-semibold ${theme.textPrimary}`}>
                              {ev.username}
                            </span>
                          )}{' '}
                          <span
                            className={
                              isKickEvt
                                ? theme.isDark
                                  ? 'text-rose-400 font-semibold'
                                  : 'text-rose-600 font-semibold'
                                : isLeaveEvt
                                  ? theme.isDark
                                    ? 'text-amber-400'
                                    : 'text-amber-700'
                                  : isJoinEvt
                                    ? theme.isDark
                                      ? 'text-emerald-400'
                                      : 'text-emerald-700'
                                    : 'opacity-75'
                            }
                          >
                            {actLabel}
                          </span>
                          {ev.text ? ` ${ev.text}` : ''}
                          {selectedRoom === 'all' && ev.room && (
                            <span className="ml-1.5 opacity-60">#{ev.room}</span>
                          )}
                        </div>
                        {timeStr && (
                          <span className="shrink-0 text-[9.5px] tabular-nums opacity-60">
                            {timeStr}
                          </span>
                        )}
                      </div>
                    );
                  }

                  const timeStr = formatBubbleTime(ev.timestamp);
                  const initial = (ev.username.trim()[0] || '?').toUpperCase();

                  return (
                    <div
                      key={ev.id}
                      className={`flex items-end gap-2 ${
                        prevIsSameSender ? 'mt-0.5' : 'mt-2'
                      } ${isOwn ? 'justify-end' : 'justify-start'}`}
                    >
                      {!isOwn && (
                        prevIsSameSender ? (
                          <div className="w-7 shrink-0" aria-hidden="true" />
                        ) : (
                          <div
                            aria-hidden="true"
                            className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[11px] font-bold ${
                              theme.isDark
                                ? 'bg-sky-500/20 text-sky-300 border border-sky-500/30'
                                : 'bg-sky-100 text-sky-800 border border-sky-200'
                            }`}
                          >
                            {initial}
                          </div>
                        )
                      )}

                      <div
                        className={`max-w-[78%] sm:max-w-[68%] rounded-2xl px-3 py-1.5 text-[13px] leading-snug shadow-sm ${
                          isOwn
                            ? theme.isDark
                              ? 'rounded-br-sm bg-[#D6F943] text-[#090D16]'
                              : 'rounded-br-sm bg-emerald-600 text-white'
                            : theme.isDark
                              ? 'rounded-bl-sm border border-[#23314A] bg-[#141E31] text-slate-100'
                              : 'rounded-bl-sm border border-slate-200 bg-white text-slate-900'
                        }`}
                      >
                        {!isOwn && !prevIsSameSender && (
                          <div className="mb-0.5 flex items-baseline gap-2">
                            <span
                              className={`text-[10.5px] font-bold ${
                                theme.isDark ? 'text-sky-300' : 'text-sky-700'
                              }`}
                            >
                              {ev.username}
                            </span>
                            {selectedRoom === 'all' && ev.room && (
                              <span className="font-mono text-[9.5px] opacity-55">#{ev.room}</span>
                            )}
                          </div>
                        )}
                        <div className="flex flex-wrap items-end gap-x-2.5 gap-y-0.5">
                          <span className="break-words whitespace-pre-wrap">
                            {renderMessageWithEmoticons(ev.text)}
                          </span>
                          <span
                            className={`ml-auto inline-flex items-center gap-1 text-[9.5px] tabular-nums leading-none pb-0.5 ${
                              isOwn
                                ? theme.isDark
                                  ? 'text-[#090D16]/60'
                                  : 'text-white/75'
                                : 'opacity-50'
                            }`}
                          >
                            {isOwn && selectedRoom === 'all' && ev.room && (
                              <span className="font-mono">#{ev.room}</span>
                            )}
                            {timeStr}
                          </span>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {(showScrollUp || showScrollDown) && (
            <div className="pointer-events-none absolute bottom-3 right-3 flex flex-col items-end gap-2">
              {showScrollUp && (
                <button
                  type="button"
                  onClick={() => scrollToTop(true)}
                  aria-label="Ke chat paling atas"
                  title="Scroll ke atas"
                  className={`pointer-events-auto flex h-8 w-8 items-center justify-center rounded-full border shadow-md transition-colors ${theme.cardBg} ${theme.cardBorder} ${theme.textPrimary}`}
                >
                  <ArrowUp className="h-4 w-4" />
                </button>
              )}
              {showScrollDown && (
                <button
                  type="button"
                  onClick={() => scrollToBottom(true)}
                  aria-label="Ke pesan terbaru"
                  title="Scroll ke bawah"
                  className={`pointer-events-auto relative flex h-8 w-8 items-center justify-center rounded-full border shadow-md transition-colors ${theme.cardBg} ${theme.cardBorder} ${theme.textPrimary}`}
                >
                  <ArrowDown className="h-4 w-4" />
                  {unreadCount > 0 && (
                    <span
                      className={`absolute -top-1.5 -right-1.5 flex h-4 min-w-[16px] items-center justify-center rounded-full px-1 text-[9px] font-extrabold leading-none ${
                        theme.isDark
                          ? 'bg-[#D6F943] text-[#090D16]'
                          : 'bg-emerald-600 text-white'
                      }`}
                    >
                      {unreadCount > 99 ? '99+' : unreadCount}
                    </span>
                  )}
                </button>
              )}
            </div>
          )}
        </div>

        {/* Messenger Composer with Emoticon Picker */}
        <div
          ref={pickerRef}
          className={`relative border-t p-2.5 sm:p-3 ${theme.cardBorder} ${theme.cardBg}`}
        >
          {showEmojiPicker && (
            <div
              className={`absolute bottom-full left-2.5 right-2.5 sm:right-auto sm:w-80 mb-2 rounded-2xl border p-2.5 shadow-xl z-20 ${theme.cardBg} ${theme.cardBorder}`}
            >
              <div className="mb-2 flex items-center justify-between px-1">
                <span className={`text-[10px] font-bold uppercase tracking-wider ${theme.textMuted}`}>
                  Emoticon & Emoji
                </span>
                <button
                  type="button"
                  onClick={() => setShowEmojiPicker(false)}
                  aria-label="Tutup emoticon"
                  className={`rounded-md p-0.5 ${theme.textMuted}`}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              <div className="grid grid-cols-6 gap-1 max-h-48 overflow-y-auto">
                {EMOTICON_PICKER_ITEMS.map((item) => (
                  <button
                    key={item.insert}
                    type="button"
                    title={item.label}
                    onClick={() => handleInsertEmoticon(item.insert)}
                    className={`flex h-10 flex-col items-center justify-center rounded-xl text-lg leading-none transition-colors ${
                      theme.isDark ? 'hover:bg-slate-800' : 'hover:bg-slate-100'
                    }`}
                  >
                    <span>{item.display}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          <form onSubmit={(e) => void handleSendMessage(e)} className="flex items-center gap-2">
            <button
              type="button"
              disabled={!bankReady || !sendTargetRoom}
              onClick={() => setShowEmojiPicker((prev) => !prev)}
              aria-label="Pilih emoticon"
              className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border transition-colors disabled:opacity-40 ${
                showEmojiPicker ? theme.limeBtn : theme.darkBtn
              }`}
            >
              <Smile className="h-4.5 w-4.5" />
            </button>

            <input
              ref={msgInputRef}
              type="text"
              value={draftMsg}
              disabled={!bankReady || !sendTargetRoom}
              onChange={(e) => setDraftMsg(e.target.value)}
              placeholder={
                !bankReady
                  ? 'Login Bank di tab FLAT dulu...'
                  : sendTargetRoom
                    ? `Pesan ke #${sendTargetRoom}...`
                    : 'Join room dulu untuk kirim chat...'
              }
              className={`h-10 flex-1 min-w-0 rounded-xl border px-3 text-xs outline-none transition-colors disabled:opacity-50 ${theme.inputBg} ${theme.inputBorder} ${theme.textPrimary}`}
            />

            <button
              type="submit"
              disabled={!bankReady || !sendTargetRoom || !draftMsg.trim() || busyAction === 'send'}
              aria-label="Kirim pesan"
              className={`inline-flex h-10 items-center justify-center gap-1.5 rounded-xl px-4 text-[11px] font-extrabold uppercase tracking-wider transition-colors disabled:opacity-40 ${theme.limeBtn}`}
            >
              {busyAction === 'send' ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Send className="h-4 w-4" />
              )}
              <span className="hidden sm:inline">KIRIM</span>
            </button>
          </form>
        </div>
      </section>
    </div>
  );
});
