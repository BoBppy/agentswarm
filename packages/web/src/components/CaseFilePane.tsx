import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronRight, Copy, Download, Eye, EyeOff, Loader2, MoreVertical, Radio } from 'lucide-react';
import { getArtifactDownloadUrl, issueDirective, stopSession } from '../api';
import { useArtifactPreview, useCopy, useTick } from '../hooks/useUi';
import type { Artifact, Claim, DeadEnd, DirectiveKind, Finding, FlagSubmission, NoticeTone, Project, ResourceLease, Session, WorkItem } from '../types';
import { formatBytes, formatCountdown, formatRelativeTime, maskFlag, secondsUntil, statusDotClass } from '../utils/format';

interface CaseFilePaneProps {
  item: WorkItem;
  project: Project | null;
  claims: Claim[];
  resourceLeases: ResourceLease[];
  findings: Finding[];
  deadEnds: DeadEnd[];
  artifacts: Artifact[];
  flagSubmissions: FlagSubmission[];
  sessions: Session[];
  onRefresh: () => void;
  onNotify: (tone: NoticeTone, title: string, detail?: string) => void;
}

const DEFAULT_MSG: Record<DirectiveKind, string> = {
  CONTINUE: 'Continue current plan',
  STEER: 'Check latest findings in Case File and converge',
  PIVOT: 'Pivot to an unclaimed scope',
  PAUSE: 'Paused by supervisor',
  STOP_IMMEDIATELY: 'Stop immediately and release claims',
  DUMP_STATE_AND_STOP: 'Budget reached; save state and stop',
};

// Isolated 15s clock components so the Case File never re-renders on a 1s interval
function LeaseCountdown({ expiresAt, warnUnder = 60, tone }: { expiresAt: string; warnUnder?: number; tone?: 'warn' }) {
  const now = useTick(15_000);
  const rem = secondsUntil(expiresAt, now);
  return (
    <span className="font-mono text-[11px] tabular-nums shrink-0" style={{ color: tone === 'warn' ? 'var(--warn)' : rem <= warnUnder ? 'var(--err)' : 'var(--fg-muted)' }}>
      {formatCountdown(rem)}
    </span>
  );
}

function AgentStatusMeta({ s }: { s: Session }) {
  const now = useTick(15_000);
  const hbAge = Math.floor((now - Date.parse(s.lastHeartbeatAt)) / 1000);
  const stale = Number.isFinite(hbAge) && hbAge > 120 && s.status === 'ACTIVE';
  return (
    <div className="min-w-0 space-y-0.5 text-xs">
      <div className="flex items-center gap-2 min-w-0">
        <span className={statusDotClass(stale ? 'PAUSED' : s.status)} />
        <span className="font-medium truncate">{s.memberName}@{s.host || 'local'}</span>
        <span className="font-mono text-[11px] truncate" style={{ color: 'var(--fg-muted)' }}>{s.harness} · {s.reliabilityTier}</span>
      </div>
      <div className="pl-3.5 text-[11px] font-mono truncate" style={{ color: 'var(--fg-muted)' }}>
        {s.model || 'unknown'} · step {s.stepCount}{s.maxSteps ? `/${s.maxSteps}` : ''} · {formatRelativeTime(s.lastHeartbeatAt, now)}
      </div>
      {s.capabilities && s.capabilities.length > 0 && (
        <div className="pl-3.5 text-[11px] font-mono" style={{ color: 'var(--fg-faint)' }}>{s.capabilities.join(' · ')}</div>
      )}
    </div>
  );
}

export function CaseFilePane({
  item, project, claims, resourceLeases, findings, deadEnds, artifacts, flagSubmissions, sessions, onRefresh, onNotify,
}: CaseFilePaneProps) {
  const [openSec, setOpenSec] = useState({ findings: true, artifacts: false, flags: false });
  const [docs, setDocs] = useState<Record<string, boolean>>({});
  const [flagsShown, setFlagsShown] = useState<Record<string, boolean>>({});
  const [showPastClaims, setShowPastClaims] = useState(false);
  const [showStopped, setShowStopped] = useState(false);
  const [menuId, setMenuId] = useState<string | 'broadcast' | null>(null);
  const [dirMsg, setDirMsg] = useState('');
  const [busyDir, setBusyDir] = useState(false);
  const popRef = useRef<HTMLDivElement>(null);
  const { copiedKey, copy } = useCopy();
  const { previews, togglePreview } = useArtifactPreview();

  useEffect(() => {
    const onOut = (e: MouseEvent) => { if (popRef.current && !popRef.current.contains(e.target as Node)) setMenuId(null); };
    document.addEventListener('mousedown', onOut);
    return () => document.removeEventListener('mousedown', onOut);
  }, []);

  const isCtf = !project || project.packId === 'ctf';
  const activeClaims = useMemo(() => claims.filter((c) => c.status === 'ACTIVE'), [claims]);
  const pastClaims = useMemo(() => claims.filter((c) => c.status !== 'ACTIVE'), [claims]);
  const handovers = useMemo(() => pastClaims.filter((c) => c.handoverNote || c.outcome === 'REFUSED_BY_FILTER' || c.exactBlocker?.startsWith('BLOCKED_BY_FILTER:')).slice(0, 3), [pastClaims]);
  const activeLeases = useMemo(() => resourceLeases.filter((l) => l.status === 'ACTIVE'), [resourceLeases]);
  const activeDeadEnds = useMemo(() => deadEnds.filter((d) => !d.invalidatedAt), [deadEnds]);
  const visibleAgents = useMemo(() => sessions.filter((s) => showStopped || s.status === 'ACTIVE' || s.status === 'IDLE'), [sessions, showStopped]);
  const stoppedCount = sessions.length - sessions.filter((s) => s.status === 'ACTIVE' || s.status === 'IDLE').length;
  const attemptsLeft = typeof item.metadata.attempts_remaining === 'number' ? item.metadata.attempts_remaining : null;
  const rejectedFlags = useMemo(() => [...new Set(flagSubmissions.filter((s) => s.status.toUpperCase().startsWith('REJECTED') && s.flag).map((s) => s.flag))], [flagSubmissions]);

  const sendDirective = async (kind: DirectiveKind, target?: Session) => {
    setBusyDir(true);
    const message = dirMsg.trim() || DEFAULT_MSG[kind];
    try {
      await issueDirective({ projectId: item.projectId, itemId: item.id, sessionId: target?.id, kind, message });
      if (kind === 'STOP_IMMEDIATELY' && target) await stopSession(target.id, message).catch(() => undefined);
      setDirMsg('');
      setMenuId(null);
      onNotify(kind === 'STOP_IMMEDIATELY' ? 'err' : 'info', target ? `${kind} → ${target.memberName}` : `Broadcast ${kind}`);
      onRefresh();
    } catch (err) {
      onNotify('err', 'Directive failed', err instanceof Error ? err.message : undefined);
    } finally {
      setBusyDir(false);
    }
  };

  return (
    <section className="sw-surface rounded-lg lg:h-[calc(100vh-8.5rem)] overflow-y-auto divide-y" style={{ borderColor: 'var(--border)' }}>
      {/* 1. Active Claims & Target Leases */}
      <div className="p-3.5 space-y-2">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold m-0">Claims & Leases <span className="font-normal tabular-nums" style={{ color: 'var(--fg-muted)' }}>{activeClaims.length + activeLeases.length}</span></h2>
          {pastClaims.length > 0 && (
            <button type="button" onClick={() => setShowPastClaims((v) => !v)} className="text-[11px]" style={{ color: 'var(--fg-muted)' }}>
              {showPastClaims ? 'Hide history' : `History (${pastClaims.length})`}
            </button>
          )}
        </div>
        {activeLeases.length === 0 && activeClaims.length === 0 ? (
          <p className="text-xs m-0" style={{ color: 'var(--fg-muted)' }}>No active claims or target leases.</p>
        ) : (
          <div className="space-y-1.5">
            {activeLeases.map((l) => (
              <div key={l.id} className="sw-callout-warn px-2.5 py-1.5 flex items-center justify-between gap-2 text-xs">
                <div className="min-w-0">
                  <div className="font-mono font-medium truncate">{l.resourceKey}</div>
                  <div className="text-[11px]" style={{ color: 'var(--fg-muted)' }}>lease · {l.memberName}{l.maxUses ? ` · ${l.usesCount}/${l.maxUses}` : ''}</div>
                </div>
                <LeaseCountdown expiresAt={l.expiresAt} tone="warn" />
              </div>
            ))}
            {activeClaims.map((c) => (
              <div key={c.id} className="flex items-center justify-between gap-2 py-0.5 text-xs">
                <div className="flex items-center gap-2 min-w-0">
                  <span className={`sw-dot ${c.mode === 'RACE_LOTTERY' ? 'sw-dot-warn' : 'sw-dot-accent'}`} />
                  <span className="font-mono truncate">{c.scopeKey}</span>
                  <span className="truncate" style={{ color: 'var(--fg-muted)' }}>{c.memberName}{c.mode === 'RACE_LOTTERY' ? ' · race' : ''}</span>
                </div>
                <LeaseCountdown expiresAt={c.expiresAt} />
              </div>
            ))}
          </div>
        )}
        {handovers.map((h) => (
          <div key={h.id} className="sw-callout-warn px-2.5 py-1.5 text-xs">
            <span className="font-medium">{h.outcome === 'REFUSED_BY_FILTER' || h.exactBlocker?.startsWith('BLOCKED_BY_FILTER:') ? 'Filter handoff' : 'Handover'}</span>{' '}
            <span className="font-mono" style={{ color: 'var(--fg-muted)' }}>{h.scopeKey}</span>
            <div style={{ color: 'var(--fg-2)' }}>{h.handoverNote || h.exactBlocker}</div>
          </div>
        ))}
        {showPastClaims && pastClaims.length > 0 && (
          <div className="pt-1.5 space-y-1 border-t">
            {pastClaims.map((c) => (
              <div key={c.id} className="text-[11px] flex justify-between gap-2" style={{ color: 'var(--fg-muted)' }}>
                <span className="truncate font-mono">{c.scopeKey} · {c.memberName}</span>
                <span className="shrink-0">{(c.outcome || c.status).toLowerCase()}</span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 2. Dead-Ends / 避坑墙 */}
      <div className="p-3.5 space-y-2">
        <h2 className="text-xs font-semibold m-0">Dead-Ends <span className="font-normal tabular-nums" style={{ color: activeDeadEnds.length > 0 ? 'var(--err)' : 'var(--fg-muted)' }}>{activeDeadEnds.length}</span></h2>
        {deadEnds.length === 0 ? (
          <p className="text-xs m-0" style={{ color: 'var(--fg-muted)' }}>No dead-ends recorded yet.</p>
        ) : (
          <div className="space-y-2">
            {deadEnds.map((de) => (
              <article key={de.id} className={`sw-deadend px-3 py-2 space-y-1 text-xs ${de.invalidatedAt ? 'opacity-55' : ''}`}>
                <div className="flex items-baseline justify-between gap-2">
                  <span className={`font-medium ${de.invalidatedAt ? 'line-through' : ''}`}>{de.title}</span>
                  <span className="text-[11px] font-mono shrink-0" style={{ color: 'var(--fg-muted)' }}>{de.authorName} · {formatRelativeTime(de.createdAt)}</span>
                </div>
                <p className="m-0 leading-relaxed" style={{ color: 'var(--fg-2)' }}>{de.summary}</p>
                <div className="text-[11px] pt-0.5"><span style={{ color: 'var(--err)' }}>Reopen only if: </span>{de.invalidationCond}</div>
                {de.detailDoc && (
                  <button type="button" onClick={() => setDocs((d) => ({ ...d, [de.id]: !d[de.id] }))} className="text-[11px] font-mono" style={{ color: 'var(--accent)' }}>
                    {docs[de.id] ? 'Hide detail' : 'Show detail'}
                  </button>
                )}
                {docs[de.id] && de.detailDoc && <pre className="p-2 rounded text-[11px] font-mono whitespace-pre-wrap break-words max-h-56 overflow-auto m-0" style={{ background: 'var(--bg)' }}>{de.detailDoc}</pre>}
              </article>
            ))}
          </div>
        )}
      </div>

      {/* 3. Findings (collapsible) */}
      <div className="p-3.5 space-y-2">
        <button type="button" onClick={() => setOpenSec((s) => ({ ...s, findings: !s.findings }))} className="w-full flex items-center gap-1.5 text-xs font-semibold">
          {openSec.findings ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
          Findings <span className="font-normal tabular-nums" style={{ color: 'var(--fg-muted)' }}>{findings.length}</span>
        </button>
        {openSec.findings && (findings.length === 0 ? (
          <p className="text-xs m-0" style={{ color: 'var(--fg-muted)' }}>No findings reported yet.</p>
        ) : (
          <div className="divide-y" style={{ borderColor: 'var(--border)' }}>
            {findings.map((f) => (
              <div key={f.id} className="py-2 first:pt-0 last:pb-0 space-y-1 text-xs">
                <div className="flex items-baseline justify-between gap-2">
                  <button type="button" onClick={() => f.detailDoc && setDocs((d) => ({ ...d, [f.id]: !d[f.id] }))} className="flex items-center gap-2 text-left min-w-0">
                    <span className={statusDotClass(f.trustState)} title={f.trustState} />
                    <span className="font-medium truncate">{f.title}</span>
                  </button>
                  <span className="text-[11px] font-mono shrink-0" style={{ color: 'var(--fg-muted)' }}>{f.authorName} · {formatRelativeTime(f.createdAt)}</span>
                </div>
                <p className="m-0 pl-3.5 leading-relaxed" style={{ color: 'var(--fg-2)' }}>{f.summary}</p>
                {f.reproCmd && (
                  <div className="ml-3.5 flex items-center justify-between gap-2 px-2 py-1 rounded text-[11px] font-mono" style={{ background: 'var(--field)' }}>
                    <code className="truncate">$ {f.reproCmd}</code>
                    <button type="button" onClick={() => copy(`repro-${f.id}`, f.reproCmd!)} className="sw-icon-btn w-5 h-5">
                      {copiedKey === `repro-${f.id}` ? <Check className="w-3 h-3" style={{ color: 'var(--ok)' }} /> : <Copy className="w-3 h-3" />}
                    </button>
                  </div>
                )}
                {f.detailDoc && (
                  <div className="pl-3.5">
                    <button type="button" onClick={() => setDocs((d) => ({ ...d, [f.id]: !d[f.id] }))} className="text-[11px]" style={{ color: 'var(--accent)' }}>
                      {docs[f.id] ? 'Hide L3 doc' : 'Expand L3 doc'}
                    </button>
                    {docs[f.id] && <pre className="mt-1 p-2 rounded text-[11px] font-mono whitespace-pre-wrap break-words max-h-56 overflow-auto m-0" style={{ background: 'var(--bg)' }}>{f.detailDoc}</pre>}
                  </div>
                )}
              </div>
            ))}
          </div>
        ))}
      </div>

      {/* 4. Artifacts (collapsible) */}
      <div className="p-3.5 space-y-2">
        <button type="button" onClick={() => setOpenSec((s) => ({ ...s, artifacts: !s.artifacts }))} className="w-full flex items-center gap-1.5 text-xs font-semibold">
          {openSec.artifacts ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
          Artifacts <span className="font-normal tabular-nums" style={{ color: 'var(--fg-muted)' }}>{artifacts.length}</span>
        </button>
        {openSec.artifacts && (artifacts.length === 0 ? (
          <p className="text-xs m-0" style={{ color: 'var(--fg-muted)' }}>No artifacts uploaded.</p>
        ) : (
          <div className="space-y-2">
            {artifacts.map((art) => {
              const pv = previews[art.id];
              return (
                <div key={art.id} className="space-y-1 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-mono truncate">{art.logicalPath || art.filename}</div>
                      <div className="text-[11px] font-mono flex items-center gap-1.5" style={{ color: 'var(--fg-muted)' }}>
                        <button type="button" onClick={() => copy(`sha-${art.id}`, art.sha256)} className="hover:underline">{copiedKey === `sha-${art.id}` ? 'copied' : art.sha256.slice(0, 10)}</button>
                        <span>· {formatBytes(art.sizeBytes)}</span>
                        {art.verified && <span style={{ color: 'var(--ok)' }}>· verified</span>}
                      </div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button type="button" onClick={() => togglePreview(art.id)} className="sw-btn h-6 px-2 text-[11px]">
                        {pv?.loading ? <Loader2 className="w-3 h-3 animate-spin" /> : pv?.text ? 'Hide' : 'Preview'}
                      </button>
                      <a href={getArtifactDownloadUrl(art.id)} target="_blank" rel="noreferrer" className="sw-icon-btn" title="Download"><Download className="w-3.5 h-3.5" /></a>
                    </div>
                  </div>
                  {pv?.err && <div className="text-[11px]" style={{ color: 'var(--err)' }}>{pv.err}</div>}
                  {pv?.text && <pre className="p-2 rounded text-[11px] font-mono whitespace-pre-wrap break-words max-h-56 overflow-auto m-0" style={{ background: 'var(--bg)' }}>{pv.text}</pre>}
                </div>
              );
            })}
          </div>
        ))}
      </div>

      {/* 5. Flag Submissions (pack-ctf) */}
      {(isCtf || flagSubmissions.length > 0) && (
        <div className="p-3.5 space-y-2">
          <button type="button" onClick={() => setOpenSec((s) => ({ ...s, flags: !s.flags }))} className="w-full flex items-center gap-1.5 text-xs font-semibold">
            {openSec.flags ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
            Flag Submissions <span className="font-normal tabular-nums" style={{ color: 'var(--fg-muted)' }}>{flagSubmissions.length}{attemptsLeft !== null ? ` · ${attemptsLeft} left` : ''}</span>
          </button>
          {openSec.flags && (
            <div className="space-y-1.5 text-xs">
              {rejectedFlags.length > 0 && <div className="text-[11px] font-mono" style={{ color: 'var(--err)' }}>Rejected: {rejectedFlags.map(maskFlag).join(', ')}</div>}
              {flagSubmissions.length === 0 ? <p className="m-0" style={{ color: 'var(--fg-muted)' }}>No submissions yet.</p> : flagSubmissions.map((sub) => (
                <div key={sub.id} className="flex items-center justify-between gap-2 py-0.5">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className={statusDotClass(sub.status)} title={sub.status} />
                    <code className="font-mono truncate">{flagsShown[sub.id] ? sub.flag : sub.flagPreview || maskFlag(sub.flag)}</code>
                    <button type="button" onClick={() => setFlagsShown((r) => ({ ...r, [sub.id]: !r[sub.id] }))} className="sw-icon-btn w-5 h-5">
                      {flagsShown[sub.id] ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                    </button>
                  </div>
                  <span className="text-[11px] font-mono shrink-0" style={{ color: 'var(--fg-muted)' }}>{sub.status.toLowerCase()} · {formatRelativeTime(sub.createdAt)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 6. Agents — flat 3-line rows + compact ⋮ directive popover */}
      <div className="p-3.5 space-y-2" ref={popRef}>
        <div className="flex items-center justify-between gap-2 relative">
          <h2 className="text-xs font-semibold m-0">Agents <span className="font-normal tabular-nums" style={{ color: 'var(--fg-muted)' }}>{visibleAgents.length}</span></h2>
          <div className="flex items-center gap-2">
            {stoppedCount > 0 && (
              <button type="button" onClick={() => setShowStopped((v) => !v)} className="text-[11px]" style={{ color: 'var(--fg-muted)' }}>
                {showStopped ? 'Active only' : `+${stoppedCount} stopped`}
              </button>
            )}
            <button type="button" onClick={() => { setDirMsg(''); setMenuId((m) => (m === 'broadcast' ? null : 'broadcast')); }} className="sw-btn sw-btn-ghost h-6 px-1.5 text-[11px]">
              <Radio className="w-3 h-3" /> Broadcast
            </button>
          </div>
          {menuId === 'broadcast' && (
            <div className="sw-surface absolute right-0 top-7 w-60 p-2.5 rounded-lg shadow-xl z-20 space-y-2">
              <input type="text" autoFocus value={dirMsg} onChange={(e) => setDirMsg(e.target.value)} placeholder="Broadcast note..." className="sw-field w-full h-7 px-2 text-xs" />
              <div className="grid grid-cols-2 gap-1.5">
                {(['STEER', 'PIVOT', 'PAUSE', 'STOP_IMMEDIATELY'] as const).map((k) => (
                  <button key={k} type="button" disabled={busyDir} onClick={() => sendDirective(k)} className={`sw-btn h-6 text-[11px] ${k === 'STOP_IMMEDIATELY' ? 'sw-btn-danger' : ''}`}>
                    {k === 'STOP_IMMEDIATELY' ? 'Stop all' : k[0] + k.slice(1).toLowerCase()}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        {visibleAgents.length === 0 ? (
          <p className="text-xs m-0" style={{ color: 'var(--fg-muted)' }}>No active agents on this item.</p>
        ) : (
          <div className="divide-y" style={{ borderColor: 'var(--border)' }}>
            {visibleAgents.map((s) => {
              const active = s.status !== 'STOPPED' && s.status !== 'EXPIRED';
              return (
                <div key={s.id} className="py-2 first:pt-0 last:pb-0 flex items-start justify-between gap-2 relative">
                  <AgentStatusMeta s={s} />
                  {active && (
                    <button type="button" onClick={() => { setDirMsg(''); setMenuId((m) => (m === s.id ? null : s.id)); }} className="sw-icon-btn shrink-0" aria-label={`Actions for ${s.memberName}`}>
                      <MoreVertical className="w-3.5 h-3.5" />
                    </button>
                  )}
                  {menuId === s.id && (
                    <div className="sw-surface absolute right-0 top-8 w-56 p-2.5 rounded-lg shadow-xl z-20 space-y-2">
                      <input type="text" autoFocus value={dirMsg} onChange={(e) => setDirMsg(e.target.value)} placeholder={`Directive for ${s.memberName}...`} className="sw-field w-full h-7 px-2 text-xs" />
                      <div className="grid grid-cols-2 gap-1.5">
                        <button type="button" disabled={busyDir} onClick={() => sendDirective('STEER', s)} className="sw-btn h-6 text-[11px]">Steer</button>
                        <button type="button" disabled={busyDir} onClick={() => sendDirective('PIVOT', s)} className="sw-btn h-6 text-[11px]">Pivot</button>
                        <button type="button" disabled={busyDir} onClick={() => sendDirective('PAUSE', s)} className="sw-btn h-6 text-[11px]">Pause</button>
                        <button type="button" disabled={busyDir} onClick={() => sendDirective('STOP_IMMEDIATELY', s)} className="sw-btn sw-btn-danger h-6 text-[11px]">Stop</button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
