import { useEffect, useState } from 'react';
import { Check, ChevronDown, ChevronRight, Copy, Download, Loader2, RotateCcw, Search, X } from 'lucide-react';
import { exportKbSkillsMarkdown, getKbDeltas, getKbItemDetail, listKbItems, rollbackKbItem, setKbItemStatus } from '../api';
import { useCopy } from '../hooks/useUi';
import type { MemoryItem, MemoryScope, NoticeTone, SkillDelta } from '../types';
import { downloadTextFile, extractDoNotCopy, formatRelativeTime, statusDotClass } from '../utils/format';

interface KbViewProps {
  refreshSignal: number;
  onJumpToItem?: (itemId: string) => void;
  onNotify: (tone: NoticeTone, title: string, detail?: string) => void;
}

interface EntryDetail { loading: boolean; detailDoc: string; deltas: SkillDelta[]; showHistory: boolean; }

export function KbView({ refreshSignal, onJumpToItem, onNotify }: KbViewProps) {
  const [query, setQuery] = useState('');
  const [debounced, setDebounced] = useState('');
  const [scope, setScope] = useState<MemoryScope | ''>('');
  const [includeQuarantined, setIncludeQuarantined] = useState(false);
  const [items, setItems] = useState<MemoryItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [details, setDetails] = useState<Record<string, EntryDetail>>({});
  const [mutating, setMutating] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportPreview, setExportPreview] = useState<string | null>(null);
  const { copiedKey, copy } = useCopy();

  useEffect(() => {
    const t = window.setTimeout(() => setDebounced(query), 200);
    return () => window.clearTimeout(t);
  }, [query]);

  const fetchList = async () => {
    setLoading(true);
    try { setItems(await listKbItems({ q: debounced, scope, includeQuarantined })); }
    catch (err) { onNotify('err', 'Failed to load KB', err instanceof Error ? err.message : undefined); }
    finally { setLoading(false); }
  };

  useEffect(() => { void fetchList(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [debounced, scope, includeQuarantined, refreshSignal]);

  const loadDetail = async (id: string, keepHist = false) => {
    setDetails((d) => ({ ...d, [id]: { loading: true, detailDoc: d[id]?.detailDoc ?? '', deltas: d[id]?.deltas ?? [], showHistory: keepHist && Boolean(d[id]?.showHistory) } }));
    try {
      const [det, deltas] = await Promise.all([getKbItemDetail(id), getKbDeltas(id)]);
      setDetails((d) => ({ ...d, [id]: { loading: false, detailDoc: det.detailDoc, deltas, showHistory: keepHist && Boolean(d[id]?.showHistory) } }));
    } catch (err) {
      onNotify('err', 'Failed to load KB detail', err instanceof Error ? err.message : undefined);
      setDetails((d) => ({ ...d, [id]: { loading: false, detailDoc: '', deltas: [], showHistory: false } }));
    }
  };

  const toggleRow = (id: string) => {
    if (expandedId === id) { setExpandedId(null); return; }
    setExpandedId(id);
    if (!details[id] || (!details[id].loading && !details[id].detailDoc && details[id].deltas.length === 0)) void loadDetail(id);
  };

  const changeStatus = async (id: string, nextStatus: string) => {
    setMutating(true);
    try {
      await setKbItemStatus(id, nextStatus);
      onNotify('ok', `Status → ${nextStatus.toLowerCase()}`);
      await Promise.all([fetchList(), loadDetail(id, true)]);
    } catch (err) { onNotify('err', 'Status update failed', err instanceof Error ? err.message : undefined); }
    finally { setMutating(false); }
  };

  const rollback = async (id: string, rev: number) => {
    setMutating(true);
    try {
      await rollbackKbItem(id, rev);
      onNotify('warn', `Rolled back to rev ${rev}`);
      await Promise.all([fetchList(), loadDetail(id, true)]);
    } catch (err) { onNotify('err', 'Rollback failed', err instanceof Error ? err.message : undefined); }
    finally { setMutating(false); }
  };

  const exportMd = async () => {
    setExporting(true);
    try {
      const md = await exportKbSkillsMarkdown(scope || 'all');
      setExportPreview(md);
      downloadTextFile('SKILL.md', md, 'text/markdown;charset=utf-8');
      onNotify('ok', 'Exported SKILL.md');
    } catch (err) { onNotify('err', 'Export failed', err instanceof Error ? err.message : undefined); }
    finally { setExporting(false); }
  };

  return (
    <div className="max-w-[1160px] mx-auto px-4 py-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2 flex-1 min-w-[220px]">
          <div className="relative flex-1 min-w-[200px] max-w-md">
            <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2" style={{ color: 'var(--fg-muted)' }} />
            <input type="text" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search knowledge base (FTS5)..." className="sw-field w-full h-8 pl-8 pr-3 text-xs" />
          </div>
          <div className="inline-flex rounded-md border overflow-hidden text-xs">
            {([['', 'All'], ['team', 'Team'], ['project', 'Project']] as const).map(([v, label]) => (
              <button key={label} type="button" onClick={() => setScope(v)} className="px-2.5 h-8 font-medium" style={{ background: scope === v ? 'var(--fill)' : 'transparent', color: scope === v ? 'var(--fg)' : 'var(--fg-muted)' }}>
                {label}
              </button>
            ))}
          </div>
          <label className="inline-flex items-center gap-1.5 text-xs select-none cursor-pointer" style={{ color: 'var(--fg-muted)' }}>
            <input type="checkbox" checked={includeQuarantined} onChange={(e) => setIncludeQuarantined(e.target.checked)} />
            <span>Include quarantined</span>
          </label>
        </div>
        <button type="button" disabled={exporting} onClick={exportMd} className="sw-btn h-8 px-3 text-xs">
          {exporting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />} Export SKILL.md
        </button>
      </div>

      <div className="sw-surface rounded-lg overflow-hidden">
        {loading && items.length === 0 ? (
          <div className="py-12 text-center text-xs" style={{ color: 'var(--fg-muted)' }}>Searching...</div>
        ) : items.length === 0 ? (
          <div className="py-12 text-center text-xs" style={{ color: 'var(--fg-muted)' }}>No matching knowledge entries.</div>
        ) : (
          <div className="divide-y" style={{ borderColor: 'var(--border)' }}>
            {items.map((it) => {
              const open = expandedId === it.id;
              const det = details[it.id];
              const doNotCopy = extractDoNotCopy({ detailDoc: det?.detailDoc ?? it.detailDoc, metadata: it.metadata });
              const reproCmd = typeof it.metadata.repro_cmd === 'string' ? it.metadata.repro_cmd : typeof it.metadata.reproCmd === 'string' ? it.metadata.reproCmd : null;
              return (
                <div key={it.id}>
                  <button type="button" onClick={() => toggleRow(it.id)} className="w-full px-3.5 py-2.5 flex items-start justify-between gap-3 text-left hover:bg-[var(--hover)]">
                    <div className="flex items-start gap-2.5 min-w-0">
                      <span className={`${statusDotClass(it.status)} mt-1.5`} title={it.status} />
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex flex-wrap items-baseline gap-2">
                          <span className="text-[13px] font-medium">{it.title}</span>
                          <span className="text-[11px] font-mono" style={{ color: 'var(--fg-muted)' }}>{it.kind.toLowerCase()} · {it.scope} · {it.category} · rev {it.revision}</span>
                        </div>
                        <p className="text-xs m-0 line-clamp-1" style={{ color: 'var(--fg-2)' }}>{it.summary}</p>
                      </div>
                    </div>
                    <div className="flex items-center gap-3 shrink-0 text-[11px] font-mono tabular-nums" style={{ color: 'var(--fg-muted)' }}>
                      <span>+{it.usefulVotes} / -{it.failVotes}</span>
                      <span>{formatRelativeTime(it.updatedAt)}</span>
                    </div>
                  </button>

                  {open && (
                    <div className="px-4 pb-3.5 pt-2 border-t space-y-3 text-xs" style={{ background: 'var(--bg)' }}>
                      {det?.loading ? (
                        <div className="py-4 text-center" style={{ color: 'var(--fg-muted)' }}><Loader2 className="w-3.5 h-3.5 animate-spin inline mr-1.5" /> Loading...</div>
                      ) : (
                        <>
                          {doNotCopy && (
                            <div className="sw-callout-warn px-3 py-2 space-y-0.5">
                              <div className="font-medium" style={{ color: 'var(--warn)' }}>Do not copy blindly</div>
                              <div className="whitespace-pre-wrap" style={{ color: 'var(--fg-2)' }}>{doNotCopy}</div>
                            </div>
                          )}
                          {reproCmd && (
                            <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded font-mono text-[11px]" style={{ background: 'var(--surface)' }}>
                              <code className="truncate">$ {reproCmd}</code>
                              <button type="button" onClick={() => copy(`repro-${it.id}`, reproCmd)} className="sw-icon-btn w-6 h-6">
                                {copiedKey === `repro-${it.id}` ? <Check className="w-3 h-3" style={{ color: 'var(--ok)' }} /> : <Copy className="w-3 h-3" />}
                              </button>
                            </div>
                          )}
                          <pre className="p-3 rounded-md border text-xs font-mono whitespace-pre-wrap break-words max-h-64 overflow-auto m-0" style={{ background: 'var(--surface)' }}>
                            {det?.detailDoc || it.detailDoc || '(no detail document)'}
                          </pre>
                          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              {it.status !== 'ACTIVE' && <button type="button" disabled={mutating} onClick={() => changeStatus(it.id, 'ACTIVE')} className="sw-btn sw-btn-ok h-6 px-2 text-[11px]">Activate</button>}
                              {it.status !== 'QUARANTINED' && <button type="button" disabled={mutating} onClick={() => changeStatus(it.id, 'QUARANTINED')} className="sw-btn h-6 px-2 text-[11px]">Quarantine</button>}
                              {it.status !== 'DEPRECATED' && <button type="button" disabled={mutating} onClick={() => changeStatus(it.id, 'DEPRECATED')} className="sw-btn sw-btn-danger h-6 px-2 text-[11px]">Deprecate</button>}
                              {it.sourceItemId && onJumpToItem && <button type="button" onClick={() => onJumpToItem(it.sourceItemId!)} className="sw-btn sw-btn-ghost h-6 px-2 text-[11px]">Source item</button>}
                            </div>
                            <button type="button" onClick={() => setDetails((d) => ({ ...d, [it.id]: { ...d[it.id]!, showHistory: !d[it.id]?.showHistory } }))} className="sw-btn sw-btn-ghost h-6 px-2 text-[11px]">
                              {det?.showHistory ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />} History ({det?.deltas.length ?? 0})
                            </button>
                          </div>
                          {det?.showHistory && (
                            <div className="border-t pt-2 space-y-1.5">
                              {det.deltas.length === 0 ? <div style={{ color: 'var(--fg-muted)' }}>No revision history.</div> : [...det.deltas].reverse().map((delta) => (
                                <div key={delta.id} className="flex flex-wrap items-center justify-between gap-2 py-1 px-2 rounded" style={{ background: 'var(--surface)' }}>
                                  <div className="min-w-0">
                                    <span className="font-mono font-medium">rev {delta.revision}</span>
                                    <span className="mx-1.5" style={{ color: 'var(--fg-muted)' }}>· {delta.action.toLowerCase()} · {delta.authorName} · {formatRelativeTime(delta.createdAt)}</span>
                                    {delta.rationale && <span style={{ color: 'var(--fg-2)' }}>— {delta.rationale}</span>}
                                  </div>
                                  {delta.revision !== it.revision && (
                                    <button type="button" disabled={mutating} onClick={() => rollback(it.id, delta.revision)} className="sw-btn h-6 px-2 text-[11px] shrink-0">
                                      <RotateCcw className="w-3 h-3" /> Rollback
                                    </button>
                                  )}
                                </div>
                              ))}
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {exportPreview !== null && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={() => setExportPreview(null)}>
          <div className="sw-surface w-full max-w-3xl max-h-[82vh] rounded-lg shadow-2xl flex flex-col overflow-hidden" onClick={(e) => e.stopPropagation()}>
            <div className="px-4 py-2.5 border-b flex items-center justify-between">
              <span className="text-xs font-mono font-medium">SKILL.md</span>
              <div className="flex items-center gap-1.5">
                <button type="button" onClick={() => copy('export-md', exportPreview)} className="sw-btn h-7 px-2.5 text-xs">
                  {copiedKey === 'export-md' ? <Check className="w-3.5 h-3.5" style={{ color: 'var(--ok)' }} /> : <Copy className="w-3.5 h-3.5" />} Copy
                </button>
                <button type="button" onClick={() => setExportPreview(null)} className="sw-icon-btn" aria-label="Close"><X className="w-4 h-4" /></button>
              </div>
            </div>
            <pre className="flex-1 overflow-auto p-4 text-xs font-mono whitespace-pre-wrap break-words m-0">{exportPreview}</pre>
          </div>
        </div>
      )}
    </div>
  );
}
