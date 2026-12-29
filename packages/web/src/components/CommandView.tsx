import { useState } from 'react';
import { ArrowLeft, Check, Copy, Eye, EyeOff, Flag, Loader2, Package, Pause, Pencil, Play } from 'lucide-react';
import { exportItemBundle, setItemPaused } from '../api';
import { useCopy } from '../hooks/useUi';
import type { BoardEvent, ExportBundle, NoticeTone, WorkItem, WorkItemDetail } from '../types';
import { extractVerifiedFlag, maskFlag, statusDotClass } from '../utils/format';
import { CaseFilePane } from './CaseFilePane';
import { LiveBoard } from './LiveBoard';
import { ExportBundleModal, ItemFormModal } from './Modals';

interface CommandViewProps {
  detail: WorkItemDetail | null;
  projectSlug: string;
  loading: boolean;
  onBack: () => void;
  onRequestMarkSolved: (item: WorkItem) => void;
  onRefresh: () => void;
  onAppendBoardEvent: (evt: BoardEvent | null) => void;
  onNotify: (tone: NoticeTone, title: string, detail?: string) => void;
}

export function CommandView({
  detail, projectSlug, loading, onBack, onRequestMarkSolved, onRefresh, onAppendBoardEvent, onNotify,
}: CommandViewProps) {
  const [mobilePane, setMobilePane] = useState<'case' | 'board'>('case');
  const [flagShown, setFlagShown] = useState(false);
  const [pausing, setPausing] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [bundle, setBundle] = useState<ExportBundle | null>(null);
  const [editing, setEditing] = useState(false);
  const { copiedKey, copy } = useCopy();

  if (!detail) {
    return (
      <div className="max-w-[1440px] mx-auto px-4 py-12 text-center text-xs" style={{ color: 'var(--fg-muted)' }}>
        {loading ? 'Loading case file...' : 'Item not found.'}
      </div>
    );
  }

  const { item, project } = detail;
  const isPaused = item.status.toUpperCase() === 'PAUSED';
  const verifiedFlag = extractVerifiedFlag(item, detail.flagSubmissions);

  const togglePause = async () => {
    setPausing(true);
    try {
      await setItemPaused(item.id, { paused: !isPaused, reason: isPaused ? 'Resumed by supervisor' : 'Paused by supervisor' });
      onNotify(isPaused ? 'info' : 'warn', isPaused ? 'Resumed item' : 'Paused item', item.slug);
      onRefresh();
    } catch (err) {
      onNotify('err', 'Pause toggle failed', err instanceof Error ? err.message : undefined);
    } finally {
      setPausing(false);
    }
  };

  const openExport = async () => {
    setExporting(true);
    try { setBundle(await exportItemBundle(item.id)); }
    catch (err) { onNotify('err', 'Export failed', err instanceof Error ? err.message : undefined); }
    finally { setExporting(false); }
  };

  return (
    <div className="max-w-[1440px] mx-auto px-4 py-3 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <button type="button" onClick={onBack} className="sw-btn sw-btn-ghost h-7 px-2 text-xs font-mono">
            <ArrowLeft className="w-3.5 h-3.5" /> {project?.slug || projectSlug}
          </button>
          <span className="text-xs" style={{ color: 'var(--fg-faint)' }}>/</span>
          <span className={statusDotClass(item.isTerminal ? 'SOLVED' : item.status)} title={item.status} />
          <h1 className="text-sm font-semibold m-0 truncate max-w-[260px] sm:max-w-[380px]">{item.title}</h1>
          <span className="text-xs font-mono hidden md:inline" style={{ color: 'var(--fg-muted)' }}>
            {item.category} · {item.status.toLowerCase()}
          </span>
          {item.endpoints.slice(0, 2).map((ep) => (
            <button key={ep} type="button" onClick={() => copy(`ep-${ep}`, ep)} className="text-[11px] font-mono px-1.5 py-0.5 rounded hover:bg-[var(--hover)] hidden xl:inline-flex items-center gap-1" style={{ color: 'var(--fg-muted)' }} title="Copy endpoint">
              {ep} {copiedKey === `ep-${ep}` && <Check className="w-3 h-3" style={{ color: 'var(--ok)' }} />}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {verifiedFlag && (
            <div className="inline-flex items-center gap-1 h-7 px-2 rounded-md border text-xs font-mono" style={{ borderColor: 'color-mix(in srgb, var(--ok) 35%, transparent)', background: 'var(--ok-soft)', color: 'var(--ok)' }}>
              <span className="max-w-[160px] truncate">{flagShown ? verifiedFlag : maskFlag(verifiedFlag)}</span>
              <button type="button" onClick={() => setFlagShown((v) => !v)} className="p-0.5" title="Toggle flag">{flagShown ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}</button>
              <button type="button" onClick={() => copy('flag', verifiedFlag)} className="p-0.5" title="Copy flag">{copiedKey === 'flag' ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}</button>
            </div>
          )}
          <button type="button" onClick={() => setEditing(true)} className="sw-icon-btn" title="Edit item"><Pencil className="w-3.5 h-3.5" /></button>
          {!item.isTerminal && (
            <button type="button" disabled={pausing} onClick={togglePause} className="sw-btn h-7 px-2.5 text-xs">
              {pausing ? <Loader2 className="w-3 h-3 animate-spin" /> : isPaused ? <Play className="w-3 h-3" /> : <Pause className="w-3 h-3" />}
              {isPaused ? 'Resume' : 'Pause'}
            </button>
          )}
          {!item.isTerminal && (
            <button type="button" onClick={() => onRequestMarkSolved(item)} className="sw-btn sw-btn-ok h-7 px-2.5 text-xs">
              <Flag className="w-3 h-3" /> Mark Solved
            </button>
          )}
          <button type="button" disabled={exporting} onClick={openExport} className="sw-btn h-7 px-2.5 text-xs">
            {exporting ? <Loader2 className="w-3 h-3 animate-spin" /> : <Package className="w-3 h-3" style={{ color: 'var(--fg-muted)' }} />}
            Export Bundle
          </button>
        </div>
      </div>

      <div className="lg:hidden flex items-center gap-5 border-b">
        <button type="button" className="sw-tab h-9" data-active={mobilePane === 'case'} onClick={() => setMobilePane('case')}>Case File</button>
        <button type="button" className="sw-tab h-9" data-active={mobilePane === 'board'} onClick={() => setMobilePane('board')}>Live Board ({detail.board.length})</button>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-3">
        <div className={`lg:col-span-5 ${mobilePane === 'case' ? 'block' : 'hidden lg:block'}`}>
          <CaseFilePane
            item={item} project={project} claims={detail.claims} resourceLeases={detail.resourceLeases}
            findings={detail.findings} deadEnds={detail.deadEnds} artifacts={detail.artifacts}
            flagSubmissions={detail.flagSubmissions} sessions={detail.sessions} onRefresh={onRefresh} onNotify={onNotify}
          />
        </div>
        <div className={`lg:col-span-7 ${mobilePane === 'board' ? 'block' : 'hidden lg:block'}`}>
          <LiveBoard projectId={item.projectId} itemId={item.id} events={detail.board} sessions={detail.sessions} onPosted={onAppendBoardEvent} onNotify={onNotify} />
        </div>
      </div>

      <ExportBundleModal bundle={bundle} itemId={item.id} onClose={() => setBundle(null)} />
      <ItemFormModal open={editing} project={project} editItem={item} onClose={() => setEditing(false)} onDone={() => { onNotify('ok', 'Updated item'); onRefresh(); }} />
    </div>
  );
}
