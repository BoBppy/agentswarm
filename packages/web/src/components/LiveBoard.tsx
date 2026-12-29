import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { AtSign, Hash, Loader2, Search, Send, X } from 'lucide-react';
import { postBoardMessage } from '../api';
import type { BoardEvent, NoticeTone, Session } from '../types';
import { formatClockTime, tokenizeBoardBody } from '../utils/format';

interface LiveBoardProps {
  projectId: string;
  itemId: string;
  events: BoardEvent[];
  sessions: Session[];
  onPosted: (evt: BoardEvent | null) => void;
  onNotify: (tone: NoticeTone, title: string, detail?: string) => void;
}

const GROUP_WINDOW_MS = 10 * 60 * 1000;

export function LiveBoard({ projectId, itemId, events, sessions, onPosted, onNotify }: LiveBoardProps) {
  const [channel, setChannel] = useState('ALL');
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [composeCh, setComposeCh] = useState('main');
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [hitSeq, setHitSeq] = useState<number | null>(null);
  const [helper, setHelper] = useState<'mention' | 'channel' | null>(null);

  const refs = useRef<Map<number, HTMLDivElement>>(new Map());
  const taRef = useRef<HTMLTextAreaElement>(null);
  const helperRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const close = (e: MouseEvent) => { if (helperRef.current && !helperRef.current.contains(e.target as Node)) setHelper(null); };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, []);

  const channels = useMemo(() => [...new Set(['main', ...events.map((e) => e.channel).filter(Boolean)])], [events]);
  const mentions = useMemo(() => [...new Set([...sessions.map((s) => s.memberName).filter(Boolean), 'all'])], [sessions]);

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return events.filter((ev) => {
      if (channel !== 'ALL' && ev.channel !== channel) return false;
      return !q || `#${ev.seq} ${ev.authorName} ${ev.kind} #${ev.channel} ${ev.body}`.toLowerCase().includes(q);
    });
  }, [events, channel, searchQuery]);

  const jumpToSeq = (seq: number) => {
    const flash = () => {
      const el = refs.current.get(seq);
      if (!el) return;
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setHitSeq(null);
      requestAnimationFrame(() => {
        setHitSeq(seq);
        setTimeout(() => setHitSeq((p) => (p === seq ? null : p)), 1850);
      });
    };
    if (!filtered.some((e) => e.seq === seq)) {
      setChannel('ALL');
      setSearchQuery('');
      setTimeout(flash, 60);
    } else flash();
  };

  const insert = (token: string) => {
    setText((p) => `${p}${p && !p.endsWith(' ') && !p.endsWith('\n') ? ' ' : ''}${token} `);
    setHelper(null);
    taRef.current?.focus();
  };

  const send = async () => {
    const trimmed = text.trim();
    if (!trimmed || sending) return;
    setSending(true);
    try {
      const posted = await postBoardMessage({ projectId, itemId, channel: composeCh.replace(/^#/, '') || 'main', text: trimmed });
      setText('');
      onPosted(posted);
    } catch (err) {
      onNotify('err', 'Failed to send message', err instanceof Error ? err.message : undefined);
    } finally {
      setSending(false);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); void send(); }
  };

  return (
    <section className="sw-surface rounded-lg flex flex-col min-h-[480px] lg:h-[calc(100vh-8.5rem)] overflow-hidden">
      <div className="px-3 py-2 border-b flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-1 overflow-x-auto min-w-0">
          <button type="button" onClick={() => setChannel('ALL')} className="px-2.5 h-6 rounded text-xs font-medium shrink-0" style={{ background: channel === 'ALL' ? 'var(--fill)' : 'transparent', color: channel === 'ALL' ? 'var(--fg)' : 'var(--fg-muted)' }}>
            All <span className="tabular-nums opacity-70">{events.length}</span>
          </button>
          {channels.map((ch) => (
            <button key={ch} type="button" onClick={() => { setChannel(ch); setComposeCh(ch); }} className="px-2.5 h-6 rounded text-xs font-mono shrink-0" style={{ background: channel === ch ? 'var(--fill)' : 'transparent', color: channel === ch ? 'var(--fg)' : 'var(--fg-muted)' }}>
              #{ch}
            </button>
          ))}
        </div>

        {searchOpen || searchQuery ? (
          <div className="relative flex items-center shrink-0">
            <Search className="w-3 h-3 absolute left-2" style={{ color: 'var(--fg-muted)' }} />
            <input type="text" autoFocus={searchOpen} value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)} placeholder="Search board..." className="sw-field h-6 pl-6 pr-6 text-xs w-40 sm:w-48" />
            <button type="button" onClick={() => { setSearchQuery(''); setSearchOpen(false); }} className="absolute right-1 p-0.5" style={{ color: 'var(--fg-muted)' }} aria-label="Close search"><X className="w-3 h-3" /></button>
          </div>
        ) : (
          <button type="button" onClick={() => setSearchOpen(true)} className="sw-icon-btn shrink-0" title="Search messages" aria-label="Search"><Search className="w-3.5 h-3.5" /></button>
        )}
      </div>

      <div className="flex-1 overflow-y-auto px-4 py-3">
        {filtered.length === 0 ? (
          <div className="py-16 text-center text-xs" style={{ color: 'var(--fg-muted)' }}>No messages yet. Post below to coordinate with active agents.</div>
        ) : filtered.map((ev, i) => {
          const prev = i > 0 ? filtered[i - 1] : null;
          const dt = prev ? Date.parse(ev.createdAt) - Date.parse(prev.createdAt) : Infinity;
          const grouped = Boolean(prev) && prev!.authorName === ev.authorName && prev!.channel === ev.channel && ev.kind === 'MESSAGE' && prev!.kind === 'MESSAGE' && dt >= 0 && dt <= GROUP_WINDOW_MS;
          return (
            <div
              key={ev.id || ev.seq}
              ref={(el) => { if (el) refs.current.set(ev.seq, el); else refs.current.delete(ev.seq); }}
              className={`group px-2 -mx-2 rounded-md hover:bg-[var(--hover)] transition-colors ${grouped ? 'py-0.5' : 'pt-2.5 pb-0.5 mt-1 first:mt-0'} ${hitSeq === ev.seq ? 'sw-seq-hit' : ''}`}
            >
              {!grouped && (
                <div className="flex items-baseline justify-between gap-2 mb-0.5">
                  <div className="flex items-baseline gap-2 min-w-0">
                    <span className="text-[13px] font-semibold truncate">{ev.authorName}</span>
                    {ev.kind !== 'MESSAGE' && <span className="text-[11px] font-mono" style={{ color: ev.kind === 'DEAD_END' ? 'var(--err)' : ev.kind === 'FINDING' ? 'var(--ok)' : 'var(--fg-muted)' }}>{ev.kind.toLowerCase()}</span>}
                    {ev.channel && ev.channel !== 'main' && <button type="button" onClick={() => setChannel(ev.channel)} className="text-[11px] font-mono" style={{ color: 'var(--fg-muted)' }}>#{ev.channel}</button>}
                  </div>
                  <div className="flex items-center gap-2 shrink-0 text-[11px] font-mono tabular-nums" style={{ color: 'var(--fg-faint)' }}>
                    <button type="button" onClick={() => insert(`#${ev.seq}`)} className="hover:text-[var(--fg)]" title="Cite">#{ev.seq}</button>
                    <span>{formatClockTime(ev.createdAt)}</span>
                  </div>
                </div>
              )}
              <div className="flex items-baseline justify-between gap-2">
                <div className="text-[13px] leading-[1.55] whitespace-pre-wrap break-words min-w-0 flex-1" style={{ color: 'var(--fg-2)' }}>
                  {tokenizeBoardBody(ev.body).map((tok, idx) =>
                    tok.type === 'seq' && tok.seq !== undefined ? (
                      <button key={idx} type="button" onClick={() => jumpToSeq(tok.seq!)} className="sw-seq mx-0.5" title={`Jump to ${tok.value}`}>{tok.value}</button>
                    ) : tok.type === 'mention' ? (
                      <span key={idx} className="font-medium" style={{ color: 'var(--accent)' }}>{tok.value}</span>
                    ) : tok.type === 'channel' ? (
                      <span key={idx} className="font-mono text-xs" style={{ color: 'var(--fg)' }}>{tok.value}</span>
                    ) : (
                      <span key={idx}>{tok.value}</span>
                    ),
                  )}
                </div>
                {grouped && (
                  <button type="button" onClick={() => insert(`#${ev.seq}`)} className="opacity-0 group-hover:opacity-100 text-[10px] font-mono tabular-nums shrink-0" style={{ color: 'var(--fg-faint)' }} title="Cite">
                    #{ev.seq}
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      <div className="border-t p-2.5 shrink-0 relative" ref={helperRef}>
        {helper && (
          <div className="sw-surface absolute left-2.5 bottom-full mb-1.5 p-1.5 rounded-md shadow-lg flex flex-wrap gap-1 max-w-sm z-20">
            {helper === 'mention'
              ? mentions.map((m) => <button key={m} type="button" onClick={() => insert(`@${m}`)} className="sw-btn sw-btn-ghost h-6 px-2 text-xs font-mono" style={{ color: 'var(--fg)' }}>@{m}</button>)
              : channels.map((c) => <button key={c} type="button" onClick={() => { setComposeCh(c); setHelper(null); }} className="sw-btn sw-btn-ghost h-6 px-2 text-xs font-mono" style={{ color: composeCh === c ? 'var(--accent)' : 'var(--fg)' }}>#{c}</button>)}
          </div>
        )}
        <div className="sw-field flex flex-col">
          <textarea ref={taRef} rows={2} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={onKeyDown} placeholder={`Message #${composeCh}... (⌘Enter to send)`} className="w-full bg-transparent border-0 outline-none px-2.5 pt-2 pb-1 text-[13px] resize-none" />
          <div className="px-2 pb-1.5 flex items-center justify-between">
            <div className="flex items-center gap-1">
              <button type="button" onClick={() => setHelper((h) => (h === 'mention' ? null : 'mention'))} className="sw-btn sw-btn-ghost h-6 px-1.5 text-[11px] font-mono" title="Mention"><AtSign className="w-3 h-3" /></button>
              <button type="button" onClick={() => setHelper((h) => (h === 'channel' ? null : 'channel'))} className="sw-btn sw-btn-ghost h-6 px-1.5 text-[11px] font-mono" title="Channel"><Hash className="w-3 h-3" /> {composeCh}</button>
            </div>
            <button type="button" disabled={sending || !text.trim()} onClick={send} className="sw-btn sw-btn-primary h-6 px-2.5 text-xs">
              {sending ? <Loader2 className="w-3 h-3 animate-spin" /> : <Send className="w-3 h-3" />} Send
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
