import { useMemo, useState } from 'react';
import { Check, ChevronDown, ChevronRight, ClipboardCopy, Download, Eye, EyeOff, Flag, Loader2, Plus, Search } from 'lucide-react';
import { getArtifactDownloadUrl, getProjectWarboardText, resolveApproval } from '../api';
import { useArtifactPreview, useCopy } from '../hooks/useUi';
import type { ApprovalTicket, NoticeTone, Project, Session, WorkItem } from '../types';
import { formatRelativeTime, isApprovalPending, maskFlag, statusDotClass } from '../utils/format';

interface WarRoomProps {
  project: Project | null;
  items: WorkItem[];
  sessions: Session[];
  approvals: ApprovalTicket[];
  loading: boolean;
  onOpenCreateItem: () => void;
  onSelectItem: (item: WorkItem) => void;
  onJumpToItem: (itemId: string) => void;
  onRequestMarkSolved: (item: WorkItem) => void;
  onApprovalResolved: () => void;
  onNotify: (tone: NoticeTone, title: string, detail?: string) => void;
}

export function WarRoom({
  project, items, sessions, approvals, loading,
  onOpenCreateItem, onSelectItem, onJumpToItem, onRequestMarkSolved, onApprovalResolved, onNotify,
}: WarRoomProps) {
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'solved' | 'paused'>('all');
  const [catFilter, setCatFilter] = useState('all');
  const [copyingBoard, setCopyingBoard] = useState(false);
  const [expandedApp, setExpandedApp] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busyApp, setBusyApp] = useState<string | null>(null);
  const [shownFlags, setShownFlags] = useState<Record<string, boolean>>({});
  const { copiedKey, copy } = useCopy();
  const { previews, togglePreview } = useArtifactPreview();

  const pendingApprovals = useMemo(() => approvals.filter((a) => isApprovalPending(a.status)), [approvals]);
  const itemById = useMemo(() => new Map(items.map((i) => [i.id, i])), [items]);
  const categories = useMemo(() => [...new Set(items.map((i) => i.category).filter(Boolean))].sort(), [items]);

  const telemetry = useMemo(() => {
    const map = new Map<string, { agents: number; models: string[]; pending: number }>();
    for (const s of sessions) {
      if (!s.itemId || (s.status !== 'ACTIVE' && s.status !== 'IDLE')) continue;
      const e = map.get(s.itemId) ?? { agents: 0, models: [], pending: 0 };
      e.agents += 1;
      if (s.model && s.model !== 'unknown' && !e.models.includes(s.model)) e.models.push(s.model);
      map.set(s.itemId, e);
    }
    for (const a of pendingApprovals) {
      const e = map.get(a.itemId) ?? { agents: 0, models: [], pending: 0 };
      e.pending += 1;
      map.set(a.itemId, e);
    }
    return map;
  }, [sessions, pendingApprovals]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((it) => {
      if (statusFilter === 'active' && (it.isTerminal || it.status === 'PAUSED')) return false;
      if (statusFilter === 'solved' && !it.isTerminal) return false;
      if (statusFilter === 'paused' && it.status !== 'PAUSED') return false;
      if (catFilter !== 'all' && it.category !== catFilter) return false;
      return !q || `${it.title} ${it.slug} ${it.category} ${it.endpoints.join(' ')}`.toLowerCase().includes(q);
    });
  }, [items, query, statusFilter, catFilter]);

  const solvedCount = items.filter((i) => i.isTerminal).length;
  const activeCount = items.filter((i) => !i.isTerminal && i.status !== 'PAUSED').length;
  const liveAgents = sessions.filter((s) => s.status === 'ACTIVE' || s.status === 'IDLE').length;

  const copyBoard = async () => {
    if (!project || copyingBoard) return;
    setCopyingBoard(true);
    try {
      await copy('board', (await getProjectWarboardText(project.id)) || '(empty board)');
      onNotify('ok', 'Copied text warboard');
    } catch (err) {
      onNotify('err', 'Failed to fetch warboard', err instanceof Error ? err.message : undefined);
    } finally {
      setCopyingBoard(false);
    }
  };

  const resolve = async (t: ApprovalTicket, decision: 'APPROVED' | 'REJECTED') => {
    setBusyApp(t.id);
    try {
      await resolveApproval(t.id, { decision, note: (notes[t.id] ?? '').trim() || `${decision} by supervisor` });
      onNotify(decision === 'APPROVED' ? 'ok' : 'warn', `${decision}: ${t.title}`);
      setExpandedApp((c) => (c === t.id ? null : c));
      onApprovalResolved();
    } catch (err) {
      onNotify('err', 'Approval failed', err instanceof Error ? err.message : undefined);
    } finally {
      setBusyApp(null);
    }
  };

  return (
    <div className="max-w-[1160px] mx-auto px-4 py-5 space-y-4">
      {pendingApprovals.length > 0 && (
        <section className="sw-callout-warn border border-[var(--border)] rounded-md overflow-hidden">
          <div className="px-3.5 py-2 flex items-center gap-2 text-xs font-medium">
            <span className="sw-dot sw-dot-warn" />
            <span>Needs your review · {pendingApprovals.length} pending</span>
          </div>
          <div className="divide-y" style={{ borderColor: 'var(--border)' }}>
            {pendingApprovals.map((t) => {
              const open = expandedApp === t.id;
              const p = t.payload ?? {};
              const flag = typeof p.flag === 'string' ? p.flag : null;
              const reviewOf = typeof p.reviewOf === 'string' ? p.reviewOf : typeof p.review_of === 'string' ? p.review_of : typeof p.branch === 'string' ? p.branch : null;
              const left = typeof p.attemptsRemaining === 'number' ? p.attemptsRemaining : typeof p.attempts_remaining === 'number' ? p.attempts_remaining : null;
              const artId = typeof p.reproArtifactId === 'string' ? p.reproArtifactId : typeof p.artifactId === 'string' ? p.artifactId : null;
              const pv = artId ? previews[artId] : undefined;
              return (
                <div key={t.id} style={{ background: 'var(--surface)' }}>
                  <button type="button" onClick={() => setExpandedApp(open ? null : t.id)} className="w-full px-3.5 py-2 flex items-center justify-between gap-3 text-left text-xs hover:bg-[var(--hover)]">
                    <span className="flex items-center gap-2 min-w-0">
                      {open ? <ChevronDown className="w-3.5 h-3.5 shrink-0" /> : <ChevronRight className="w-3.5 h-3.5 shrink-0" />}
                      <span className="font-medium truncate">{t.title}</span>
                      <span className="font-mono truncate" style={{ color: 'var(--fg-muted)' }}>{itemById.get(t.itemId)?.slug ?? t.itemId.slice(0, 8)} · {t.requesterName}</span>
                    </span>
                    <span className="font-mono shrink-0" style={{ color: 'var(--fg-muted)' }}>
                      {left !== null ? `${left} left · ` : ''}{formatRelativeTime(t.createdAt)}
                    </span>
                  </button>
                  {open && (
                    <div className="px-3.5 pb-3 pt-1.5 space-y-2 text-xs border-t">
                      <p className="m-0" style={{ color: 'var(--fg-2)' }}>{t.summary}</p>
                      {flag && (
                        <div className="flex items-center gap-2 font-mono">
                          <code className="px-1.5 py-0.5 rounded" style={{ background: 'var(--fill)' }}>{shownFlags[t.id] ? flag : maskFlag(flag)}</code>
                          <button type="button" onClick={() => setShownFlags((r) => ({ ...r, [t.id]: !r[t.id] }))} className="sw-icon-btn w-6 h-6">
                            {shownFlags[t.id] ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                          </button>
                        </div>
                      )}
                      {reviewOf && <div className="font-mono" style={{ color: 'var(--fg-muted)' }}>Review target: <span style={{ color: 'var(--fg)' }}>{reviewOf}</span></div>}
                      {artId && (
                        <div className="space-y-1.5">
                          <div className="flex items-center gap-2">
                            <button type="button" onClick={() => togglePreview(artId)} className="sw-btn h-6 px-2 text-[11px]">
                              {pv?.loading ? <Loader2 className="w-3 h-3 animate-spin" /> : pv?.text ? 'Hide repro' : 'Inspect repro'}
                            </button>
                            <a href={getArtifactDownloadUrl(artId)} target="_blank" rel="noreferrer" className="sw-btn h-6 px-2 text-[11px] no-underline">
                              <Download className="w-3 h-3" /> Download
                            </a>
                            <button type="button" onClick={() => onJumpToItem(t.itemId)} className="sw-btn sw-btn-ghost h-6 px-2 text-[11px]">Open case</button>
                          </div>
                          {pv?.err && <div style={{ color: 'var(--err)' }}>{pv.err}</div>}
                          {pv?.text && <pre className="max-h-52 overflow-auto p-2.5 rounded border text-[11px] font-mono m-0" style={{ background: 'var(--bg)' }}>{pv.text}</pre>}
                        </div>
                      )}
                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <input type="text" value={notes[t.id] ?? ''} onChange={(e) => setNotes((n) => ({ ...n, [t.id]: e.target.value }))} placeholder="Optional note..." className="sw-field flex-1 min-w-[160px] h-7 px-2.5 text-xs" />
                        <button type="button" disabled={busyApp === t.id} onClick={() => resolve(t, 'REJECTED')} className="sw-btn sw-btn-danger h-7">Reject</button>
                        <button type="button" disabled={busyApp === t.id} onClick={() => resolve(t, 'APPROVED')} className="sw-btn sw-btn-ok h-7">
                          {busyApp === t.id && <Loader2 className="w-3 h-3 animate-spin" />} Approve
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-baseline gap-2 text-xs tabular-nums" style={{ color: 'var(--fg-muted)' }}>
          <span>{activeCount} active</span><span>·</span><span>{solvedCount} solved</span><span>·</span><span>{liveAgents} agents</span>
          {filtered.length !== items.length && <span style={{ color: 'var(--fg-2)' }}>· showing {filtered.length}/{items.length}</span>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2" style={{ color: 'var(--fg-muted)' }} />
            <input type="text" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Filter items..." className="sw-field h-7 pl-8 pr-2.5 text-xs w-44 sm:w-52" />
          </div>
          <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as typeof statusFilter)} className="sw-field h-7 px-2 text-xs" aria-label="Status">
            <option value="all">All</option><option value="active">Active</option><option value="solved">Solved</option><option value="paused">Paused</option>
          </select>
          {categories.length > 1 && (
            <select value={catFilter} onChange={(e) => setCatFilter(e.target.value)} className="sw-field h-7 px-2 text-xs font-mono" aria-label="Category">
              <option value="all">All categories</option>
              {categories.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          )}
          <button type="button" disabled={!project || copyingBoard} onClick={copyBoard} className="sw-icon-btn border border-[var(--border)]" title="Copy text warboard" aria-label="Copy text warboard">
            {copyingBoard ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : copiedKey === 'board' ? <Check className="w-3.5 h-3.5" style={{ color: 'var(--ok)' }} /> : <ClipboardCopy className="w-3.5 h-3.5" />}
          </button>
          <button type="button" onClick={onOpenCreateItem} className="sw-btn sw-btn-primary h-7 px-2.5 text-xs"><Plus className="w-3.5 h-3.5" /> New</button>
        </div>
      </div>

      <div className="sw-surface rounded-lg overflow-hidden">
        {loading && items.length === 0 ? (
          <div className="py-12 text-center text-xs" style={{ color: 'var(--fg-muted)' }}>Loading items...</div>
        ) : filtered.length === 0 ? (
          <div className="py-12 text-center text-xs" style={{ color: 'var(--fg-muted)' }}>
            {items.length === 0 ? 'No work items yet. Create one or connect an agent via MCP.' : 'No matching items.'}
          </div>
        ) : (
          <div className="divide-y" style={{ borderColor: 'var(--border)' }}>
            {filtered.map((item) => {
              const tel = telemetry.get(item.id);
              const agents = tel?.agents ?? item.activeAgentCount ?? 0;
              const models = tel?.models.length ? tel.models : (item.activeModels ?? []);
              const deadEnds = item.deadEndCount ?? 0;
              const pending = tel?.pending ?? item.pendingApprovalCount ?? 0;
              const pts = typeof item.metadata.points === 'number' ? item.metadata.points : null;
              return (
                <div
                  key={item.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => onSelectItem(item)}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelectItem(item); } }}
                  className="group px-3.5 py-2.5 flex items-center justify-between gap-3 hover:bg-[var(--hover)] transition-colors cursor-pointer"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span className={statusDotClass(item.isTerminal ? 'SOLVED' : item.status)} title={item.status} />
                    <div className="min-w-0">
                      <div className="flex items-baseline gap-2 min-w-0">
                        <span className={`text-[13px] font-medium truncate ${item.isTerminal ? 'opacity-70' : ''}`}>{item.title}</span>
                        <span className="text-xs font-mono truncate hidden sm:inline" style={{ color: 'var(--fg-faint)' }}>{item.slug}</span>
                      </div>
                      <div className="flex flex-wrap items-center gap-x-2.5 text-xs" style={{ color: 'var(--fg-muted)' }}>
                        <span className="font-mono">{item.category}{pts !== null ? ` · ${pts} pts` : ''}</span>
                        {agents > 0 && <span className="tabular-nums">{agents} {agents === 1 ? 'agent' : 'agents'}{models.length > 0 ? ` · ${models.slice(0, 2).join(', ')}` : ''}</span>}
                        {deadEnds > 0 && <span className="tabular-nums" style={{ color: 'var(--err)' }}>{deadEnds} dead-end{deadEnds > 1 ? 's' : ''}</span>}
                        {pending > 0 && <span className="tabular-nums" style={{ color: 'var(--warn)' }}>{pending} approval</span>}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-2.5 shrink-0">
                    {!item.isTerminal && (
                      <button type="button" onClick={(e) => { e.stopPropagation(); onRequestMarkSolved(item); }} className="sw-btn h-6 px-2 text-[11px] opacity-100 sm:opacity-0 sm:group-hover:opacity-100 focus:opacity-100 transition-opacity">
                        <Flag className="w-3 h-3" style={{ color: 'var(--ok)' }} /> Mark Solved
                      </button>
                    )}
                    <span className="text-[11px] font-mono tabular-nums" style={{ color: 'var(--fg-faint)' }}>{formatRelativeTime(item.updatedAt)}</span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
