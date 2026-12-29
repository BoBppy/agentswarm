import { useEffect, useState, type FormEvent } from 'react';
import { Check, Copy, Download, Loader2, X } from 'lucide-react';
import { ApiError, createProject, ensureWorkItem, getItemMarkdownExportUrl, loginWithToken, markItemTerminal, updateWorkItem } from '../api';
import { useCopy } from '../hooks/useUi';
import type { AuthMember, ExportBundle, Project, WorkItem } from '../types';
import { downloadTextFile } from '../utils/format';

export function AuthModal({ open, initialMessage, edgeGateRequired = false, onAuthenticated }: {
  open: boolean; initialMessage?: string | null; edgeGateRequired?: boolean; onAuthenticated: (m: AuthMember) => void;
}) {
  const [token, setToken] = useState('');
  const [gateSecret, setGateSecret] = useState('');
  const [showGate, setShowGate] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!open) return null;
  const gateVisible = edgeGateRequired || showGate;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!token.trim()) return setError('Enter an access token.');
    if (edgeGateRequired && !gateSecret.trim()) return setError('请输入门禁密钥 (X-Swarm-Gate)。');
    setBusy(true);
    setError(null);
    try {
      const m = await loginWithToken(token, gateVisible ? gateSecret : undefined);
      setToken(''); setGateSecret(''); setShowGate(false); onAuthenticated(m);
    } catch (err) { setError(err instanceof ApiError ? err.message : 'Unable to reach server'); }
    finally { setBusy(false); }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4">
      <div className="sw-surface w-full max-w-sm rounded-lg shadow-2xl p-5 space-y-4">
        <div className="space-y-1">
          <h2 className="text-sm font-semibold m-0">Sign in to AgentSwarm</h2>
          <p className="text-xs m-0" style={{ color: 'var(--fg-muted)' }}>Enter your member token or <code className="font-mono">AGENTSWARM_ADMIN_TOKEN</code>.</p>
        </div>
        {(error || initialMessage) && <div className="sw-deadend px-3 py-2 text-xs" style={{ color: 'var(--err)' }}>{error ?? initialMessage}</div>}
        <form onSubmit={submit} className="space-y-3">
          <input type="password" autoFocus autoComplete="off" spellCheck={false} value={token} onChange={(e) => setToken(e.target.value)} placeholder="asw_..." className="sw-field w-full h-9 px-3 text-xs font-mono" />
          {gateVisible && <input type="password" autoComplete="off" spellCheck={false} value={gateSecret} onChange={(e) => setGateSecret(e.target.value)} placeholder="门禁密钥 (X-Swarm-Gate)" aria-label="门禁密钥 (X-Swarm-Gate)" className="sw-field w-full h-9 px-3 text-xs font-mono" />}
          {!edgeGateRequired && (
            <button type="button" onClick={() => setShowGate((v) => !v)} className="text-[11px] bg-transparent border-0 p-0 hover:underline" style={{ color: 'var(--fg-muted)' }}>{showGate ? '隐藏门禁密钥' : '使用门禁密钥'}</button>
          )}
          <button type="submit" disabled={busy} className="sw-btn sw-btn-primary w-full h-9 text-xs">
            {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />} Continue
          </button>
        </form>
      </div>
    </div>
  );
}

export function CreateProjectModal({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (p: Project) => void }) {
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [packId, setPackId] = useState('ctf');
  const [isDefault, setIsDefault] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!open) return null;
  const toSlug = (v: string) => v.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const s = (slug.trim() || toSlug(name)).trim();
    if (!name.trim() || !s) return setError('Name and slug are required.');
    setBusy(true);
    setError(null);
    try {
      const p = await createProject({ name: name.trim(), slug: s, packId, isDefault });
      setName(''); setSlug(''); onCreated(p); onClose();
    } catch (err) { setError(err instanceof Error ? err.message : 'Failed to create project'); }
    finally { setBusy(false); }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div className="sw-surface w-full max-w-md rounded-lg shadow-2xl overflow-hidden" onClick={(e) => e.stopPropagation()}>
        <div className="px-4 py-3 border-b flex items-center justify-between">
          <h3 className="text-sm font-semibold m-0">New project</h3>
          <button type="button" onClick={onClose} className="sw-icon-btn"><X className="w-4 h-4" /></button>
        </div>
        <form onSubmit={submit} className="p-4 space-y-3 text-xs">
          {error && <div className="sw-deadend px-3 py-2" style={{ color: 'var(--err)' }}>{error}</div>}
          <input type="text" required autoFocus value={name} onChange={(e) => { setName(e.target.value); if (!slug) setSlug(toSlug(e.target.value)); }} placeholder="Project name (e.g. CTF 2026)" className="sw-field w-full h-8 px-2.5" />
          <div className="grid grid-cols-2 gap-2.5">
            <input type="text" required value={slug} onChange={(e) => setSlug(e.target.value)} placeholder="slug" className="sw-field h-8 px-2.5 font-mono" />
            <select value={packId} onChange={(e) => setPackId(e.target.value)} className="sw-field h-8 px-2 font-mono">
              <option value="ctf">ctf</option><option value="dev">dev</option><option value="generic">generic</option>
            </select>
          </div>
          <label className="flex items-center gap-2 cursor-pointer" style={{ color: 'var(--fg-2)' }}>
            <input type="checkbox" checked={isDefault} onChange={(e) => setIsDefault(e.target.checked)} />
            <span>Set as default active project</span>
          </label>
          <div className="flex justify-end gap-2 pt-2 border-t">
            <button type="button" onClick={onClose} className="sw-btn">Cancel</button>
            <button type="submit" disabled={busy} className="sw-btn sw-btn-primary">{busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />} Create</button>
          </div>
        </form>
      </div>
    </div>
  );
}

const CTF_CATS = ['web', 'pwn', 'reverse', 'crypto', 'misc', 'forensics', 'mobile', 'ai', 'blockchain', 'other'];
const DEV_CATS = ['feature', 'bugfix', 'refactor', 'security', 'infra', 'docs', 'other'];

export function ItemFormModal({ open, project, editItem, onClose, onDone }: {
  open: boolean; project: Project | null; editItem?: WorkItem | null; onClose: () => void; onDone: (item: WorkItem, action?: string) => void;
}) {
  const cats = project?.packId === 'dev' ? DEV_CATS : CTF_CATS;
  const [title, setTitle] = useState('');
  const [category, setCategory] = useState(cats[0] ?? 'web');
  const [endpoint, setEndpoint] = useState('');
  const [description, setDescription] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setTitle(editItem?.title ?? '');
    setCategory(editItem?.category || cats[0] || 'web');
    setEndpoint(editItem?.endpoints.join(', ') ?? '');
    setDescription(editItem?.description ?? '');
    setError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editItem?.id]);

  if (!open) return null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return setError('Title is required.');
    setBusy(true);
    setError(null);
    try {
      if (editItem) {
        onDone(await updateWorkItem(editItem.id, { title: title.trim(), category, description, endpoints: endpoint.split(',').map((s) => s.trim()).filter(Boolean) }), 'UPDATED');
      } else {
        const res = await ensureWorkItem({ project: project?.slug, title: title.trim(), category, endpoint: endpoint.trim() || undefined, description: description.trim() || undefined });
        onDone(res.item, res.action);
      }
      onClose();
    } catch (err) { setError(err instanceof Error ? err.message : 'Save failed'); }
    finally { setBusy(false); }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div className="sw-surface w-full max-w-md rounded-lg shadow-2xl overflow-hidden" onClick={(e) => e.stopPropagation()}>
        <div className="px-4 py-3 border-b flex items-center justify-between">
          <h3 className="text-sm font-semibold m-0">{editItem ? 'Edit work item' : 'New work item'}</h3>
          <button type="button" onClick={onClose} className="sw-icon-btn"><X className="w-4 h-4" /></button>
        </div>
        <form onSubmit={submit} className="p-4 space-y-3 text-xs">
          {error && <div className="sw-deadend px-3 py-2" style={{ color: 'var(--err)' }}>{error}</div>}
          <div className="grid grid-cols-3 gap-2">
            <input type="text" required autoFocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Title" className="sw-field col-span-2 h-8 px-2.5" />
            <select value={category} onChange={(e) => setCategory(e.target.value)} className="sw-field h-8 px-2 font-mono">{cats.map((c) => <option key={c} value={c}>{c}</option>)}</select>
          </div>
          <input type="text" value={endpoint} onChange={(e) => setEndpoint(e.target.value)} placeholder="Endpoint(s), optional" className="sw-field w-full h-8 px-2.5 font-mono" />
          <textarea rows={3} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Description (optional)" className="sw-field w-full p-2.5 resize-y" />
          <div className="flex justify-end gap-2 pt-2 border-t">
            <button type="button" onClick={onClose} className="sw-btn">Cancel</button>
            <button type="submit" disabled={busy} className="sw-btn sw-btn-primary">{busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />} {editItem ? 'Save' : 'Create'}</button>
          </div>
        </form>
      </div>
    </div>
  );
}

export function MarkSolvedModal({ item, packId, onClose, onMarked }: { item: WorkItem | null; packId?: string; onClose: () => void; onMarked: () => void }) {
  const isDev = packId === 'dev';
  const status = isDev ? 'MERGED' : 'SOLVED';
  const [flag, setFlag] = useState('');
  const [summary, setSummary] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!item) return null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await markItemTerminal(item.id, { status, summary: summary.trim() || `Marked ${status} by supervisor`, verifiedFlag: flag.trim() || undefined });
      setFlag(''); setSummary(''); onMarked(); onClose();
    } catch (err) { setError(err instanceof Error ? err.message : 'Failed to mark solved'); }
    finally { setBusy(false); }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div className="sw-surface w-full max-w-md rounded-lg shadow-2xl overflow-hidden" onClick={(e) => e.stopPropagation()}>
        <div className="px-4 py-3 border-b flex items-center justify-between">
          <h3 className="text-sm font-semibold m-0">Mark {status.toLowerCase()} · {item.slug}</h3>
          <button type="button" onClick={onClose} className="sw-icon-btn"><X className="w-4 h-4" /></button>
        </div>
        <form onSubmit={submit} className="p-4 space-y-3 text-xs">
          <p className="m-0" style={{ color: 'var(--fg-muted)' }}>Releases active claims/leases and broadcasts a hard stop to running agents.</p>
          {error && <div className="sw-deadend px-3 py-2" style={{ color: 'var(--err)' }}>{error}</div>}
          {!isDev && <input type="text" autoFocus value={flag} onChange={(e) => setFlag(e.target.value)} placeholder="Verified flag (optional)" className="sw-field w-full h-8 px-2.5 font-mono" />}
          <textarea rows={3} value={summary} onChange={(e) => setSummary(e.target.value)} placeholder="Short summary (optional)" className="sw-field w-full p-2.5 resize-none" />
          <div className="flex justify-end gap-2 pt-2 border-t">
            <button type="button" onClick={onClose} className="sw-btn">Cancel</button>
            <button type="submit" disabled={busy} className="sw-btn sw-btn-ok">{busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />} Confirm {status}</button>
          </div>
        </form>
      </div>
    </div>
  );
}

export function ExportBundleModal({ bundle, itemId, onClose }: { bundle: ExportBundle | null; itemId: string; onClose: () => void }) {
  const [idx, setIdx] = useState(0);
  const { copiedKey, copy } = useCopy();
  if (!bundle) return null;
  const file = bundle.files[idx] ?? bundle.files[0];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4" onClick={onClose}>
      <div className="sw-surface w-full max-w-4xl max-h-[85vh] rounded-lg shadow-2xl flex flex-col overflow-hidden" onClick={(e) => e.stopPropagation()}>
        <div className="px-4 py-2.5 border-b flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="font-medium font-mono">{bundle.itemSlug} · sanitized{typeof bundle.redactionCount === 'number' ? ` (${bundle.redactionCount} redacted)` : ''}</span>
          <div className="flex items-center gap-1.5">
            <a href={getItemMarkdownExportUrl(itemId)} download={`${bundle.itemSlug}-bundle.md`} className="sw-btn sw-btn-ok h-7 px-2.5 text-xs no-underline"><Download className="w-3.5 h-3.5" /> .md</a>
            <button type="button" onClick={() => downloadTextFile(`${bundle.itemSlug}-bundle.json`, JSON.stringify(bundle, null, 2), 'application/json;charset=utf-8')} className="sw-btn h-7 px-2.5 text-xs"><Download className="w-3.5 h-3.5" /> JSON</button>
            <button type="button" onClick={onClose} className="sw-icon-btn"><X className="w-4 h-4" /></button>
          </div>
        </div>
        <div className="flex-1 min-h-0 flex flex-col sm:flex-row">
          <div className="sm:w-52 border-b sm:border-b-0 sm:border-r p-2 flex sm:flex-col gap-1 overflow-auto shrink-0">
            {bundle.files.map((f, i) => (
              <button key={f.path} type="button" onClick={() => setIdx(i)} className="px-2 py-1.5 rounded text-xs font-mono text-left truncate shrink-0" style={{ background: i === idx ? 'var(--fill)' : 'transparent', color: i === idx ? 'var(--fg)' : 'var(--fg-muted)' }}>
                {f.path}
              </button>
            ))}
          </div>
          {file && (
            <div className="flex-1 min-w-0 flex flex-col min-h-0">
              <div className="px-3 py-1.5 border-b flex items-center justify-between text-xs font-mono">
                <span className="truncate" style={{ color: 'var(--fg-muted)' }}>{file.path}</span>
                <button type="button" onClick={() => copy('file', file.content)} className="sw-btn h-6 px-2 text-[11px]">
                  {copiedKey === 'file' ? <Check className="w-3 h-3" style={{ color: 'var(--ok)' }} /> : <Copy className="w-3 h-3" />} Copy
                </button>
              </div>
              <pre className="flex-1 overflow-auto p-4 text-xs font-mono whitespace-pre-wrap break-words m-0">{file.content}</pre>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
