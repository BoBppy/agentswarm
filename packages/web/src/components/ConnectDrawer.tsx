import { useEffect, useState, type FormEvent } from 'react';
import { Check, Copy, Loader2, Trash2, UserPlus, X } from 'lucide-react';
import { createMember, deleteMember, getSecurityAllowlist, getSetupInfo, listMembers, updateSecurityAllowlist } from '../api';
import { useCopy } from '../hooks/useUi';
import type { AuthMember, IpAllowlistState, MemberRole, NoticeTone, SetupInfo } from '../types';
import { formatRelativeTime } from '../utils/format';

const ipBits = (raw: string): [number, bigint] | null => {
  const s = raw.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '').replace(/^::ffff:(?=\d+\.)/, '');
  if (/^\d+(\.\d+){3}$/.test(s)) {
    const p = s.split('.').map(Number);
    return p.some((n) => n > 255) ? null : [32, BigInt((((p[0]! << 24) | (p[1]! << 16) | (p[2]! << 8) | p[3]!) >>> 0))];
  }
  const h = s.split('::');
  if (!s.includes(':') || h.length > 2) return null;
  const lp = h[0] ? h[0].split(':') : [], rp = h[1] !== undefined ? (h[1] ? h[1].split(':') : []) : [];
  if (h[1] !== undefined ? lp.length + rp.length > 8 : lp.length !== 8) return null;
  const gs = [...lp, ...Array<string>(8 - lp.length - rp.length).fill('0'), ...rp];
  return gs.some((g) => !/^[0-9a-f]{1,4}$/.test(g)) ? null : [128, gs.reduce((a, g) => (a << 16n) | BigInt(parseInt(g, 16)), 0n)];
};
const ipInCidrs = (ip: string, cidrs: string[]) => {
  const a = ipBits(ip);
  return Boolean(a && cidrs.some((c) => {
    const [addr = '', pfx] = c.split('/'), b = ipBits(addr), p = pfx === undefined ? a[0] : /^\d{1,3}$/.test(pfx) ? Number(pfx) : -1;
    return Boolean(b && b[0] === a[0] && p >= 0 && p <= a[0] && (a[1] >> BigInt(a[0] - p)) === (b[1] >> BigInt(a[0] - p)));
  }));
};

interface ConnectDrawerProps {
  open: boolean;
  currentMember: AuthMember | null;
  onClose: () => void;
  onNotify: (tone: NoticeTone, title: string, detail?: string) => void;
}

const HARNESSES = [
  { id: 'agy', path: '~/.gemini/config/mcp_config.json' },
  { id: 'dsh', path: '~/.dsh/profiles/{desktop,web}/cordis.patch.yml' },
  { id: 'dshu', path: '~/.dsh-uncensored/profiles/{desktop,web}/cordis.patch.yml' },
  { id: 'pi', path: '~/.pi/agent/mcp.json' },
  { id: 'codex', path: '~/.codex/config.toml' },
  { id: 'claude', path: '~/.claude.json' },
] as const;

export function ConnectDrawer({ open, currentMember, onClose, onNotify }: ConnectDrawerProps) {
  const [setup, setSetup] = useState<SetupInfo | null>(null);
  const [members, setMembers] = useState<AuthMember[]>([]);
  const [loading, setLoading] = useState(false);
  const [harness, setHarness] = useState<string>('agy');
  const [newName, setNewName] = useState('');
  const [newRole, setNewRole] = useState<MemberRole>('member');
  const [creating, setCreating] = useState(false);
  const [issued, setIssued] = useState<{ name: string; token: string } | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [allowlist, setAllowlist] = useState<IpAllowlistState | null>(null);
  const [newCidr, setNewCidr] = useState('');
  const [allowBusy, setAllowBusy] = useState(false);
  const [allowErr, setAllowErr] = useState<string | null>(null);
  const { copiedKey, copy } = useCopy();
  const isAdmin = currentMember?.role === 'admin';

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setLoading(true);
    setAllowErr(null);
    Promise.all([
      getSetupInfo(), listMembers().catch(() => [] as AuthMember[]),
      isAdmin ? getSecurityAllowlist().catch((e) => { if (alive) setAllowErr(e instanceof Error ? e.message : '加载白名单失败'); return null; }) : Promise.resolve(null),
    ])
      .then(([s, m, al]) => { if (alive) { setSetup(s); setMembers(m); setAllowlist(al); } })
      .catch((err) => onNotify('err', 'Failed to load setup', err instanceof Error ? err.message : undefined))
      .finally(() => { if (alive) setLoading(false); });
    const onEsc = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onEsc);
    return () => { alive = false; document.removeEventListener('keydown', onEsc); };
  }, [open, isAdmin, onClose, onNotify]);

  if (!open) return null;

  const joinCmd = setup?.snippets.joinUniversal || setup?.snippets.joinBash || setup?.snippets.joinPowerShell || '';
  const meta = HARNESSES.find((h) => h.id === harness) ?? HARNESSES[0];
  const snippet =
    setup?.snippets.harnesses[harness] ||
    (harness === 'dshu' && setup
      ? `- insert:\n    id: agentswarm-mcp\n    name: "@deepseek-ai/dsh-mcp-client"\n    config:\n      serverName: agentswarm\n      transport: streamable-http\n      url: "${setup.mcpUrl}"\n      headers:\n        Authorization: "Bearer <YOUR_TOKEN>"\n        X-Swarm-Harness: dshu\n        X-Swarm-Capabilities: uncensored`
      : '');

  const issue = async (e: FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    setCreating(true);
    try {
      const res = await createMember({ name: newName.trim(), role: newRole });
      setIssued({ name: res.member.name, token: res.token });
      setNewName('');
      setNewRole('member');
      setMembers(await listMembers());
      onNotify('ok', `Issued token for ${res.member.name}`);
    } catch (err) { onNotify('err', 'Failed to issue token', err instanceof Error ? err.message : undefined); }
    finally { setCreating(false); }
  };

  const revoke = async (m: AuthMember) => {
    setRevokingId(m.id);
    try {
      await deleteMember(m.id);
      setMembers(await listMembers());
      onNotify('warn', `Revoked ${m.name}`);
    } catch (err) { onNotify('err', 'Revoke failed', err instanceof Error ? err.message : undefined); }
    finally { setRevokingId(null); }
  };

  const mutateAllowlist = async (action: 'ADD' | 'REMOVE', cidr: string, clearInput = false) => {
    setAllowBusy(true); setAllowErr(null);
    try {
      const next = await updateSecurityAllowlist(action === 'ADD' ? { action, cidr, includeCurrentIp: !allowlist?.enabled } : { action, cidr }, allowlist?.clientIp ?? '');
      setAllowlist(next);
      if (clearInput) setNewCidr('');
    } catch (err) { setAllowErr(err instanceof Error ? err.message : '更新 IP 白名单失败'); }
    finally { setAllowBusy(false); }
  };
  const staticSet = new Set(allowlist?.staticCidrs ?? []);
  const selfMatched = Boolean(allowlist?.clientIp && ipInCidrs(allowlist.clientIp, allowlist.effectiveCidrs));

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/55" onClick={onClose}>
      <aside className="sw-surface w-full max-w-xl h-full flex flex-col border-l shadow-2xl" style={{ background: 'var(--bg)' }} onClick={(e) => e.stopPropagation()} aria-label="Connect and team tokens">
        <div className="h-12 px-4 border-b flex items-center justify-between shrink-0">
          <h2 className="text-sm font-semibold m-0">Connect & Team Tokens</h2>
          <button type="button" onClick={onClose} className="sw-icon-btn" aria-label="Close"><X className="w-4 h-4" /></button>
        </div>

        <div className="flex-1 overflow-y-auto p-4 space-y-5 text-xs">
          {loading && !setup ? (
            <div className="py-12 text-center" style={{ color: 'var(--fg-muted)' }}>Loading...</div>
          ) : (
            <>
              {joinCmd && (
                <section className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="font-medium">One-command join</span>
                    <button type="button" onClick={() => copy('join', joinCmd)} className="sw-btn h-6 px-2 text-[11px]">
                      {copiedKey === 'join' ? <Check className="w-3 h-3" style={{ color: 'var(--ok)' }} /> : <Copy className="w-3 h-3" />} Copy
                    </button>
                  </div>
                  <pre className="p-2.5 rounded-md border text-[11px] font-mono overflow-x-auto m-0" style={{ background: 'var(--surface)' }}>{joinCmd}</pre>
                </section>
              )}

              {setup && (
                <section className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1 overflow-x-auto">
                      {HARNESSES.map((h) => (
                        <button key={h.id} type="button" onClick={() => setHarness(h.id)} className="px-2.5 h-6 rounded text-xs font-mono shrink-0" style={{ background: harness === h.id ? 'var(--fill)' : 'transparent', color: harness === h.id ? 'var(--fg)' : 'var(--fg-muted)' }}>
                          {h.id}
                        </button>
                      ))}
                    </div>
                    <button type="button" onClick={() => copy(`h-${harness}`, snippet)} className="sw-btn h-6 px-2 text-[11px] shrink-0">
                      {copiedKey === `h-${harness}` ? <Check className="w-3 h-3" style={{ color: 'var(--ok)' }} /> : <Copy className="w-3 h-3" />} Copy
                    </button>
                  </div>
                  <div className="text-[11px] font-mono" style={{ color: 'var(--fg-muted)' }}>
                    {meta.path} · project: {setup.defaultProject}{setup.serverFingerprint ? ` · fp: ${setup.serverFingerprint.slice(0, 12)}` : ''}
                  </div>
                  <pre className="p-2.5 rounded-md border text-[11px] font-mono overflow-x-auto m-0 leading-relaxed" style={{ background: 'var(--surface)' }}>{snippet}</pre>
                </section>
              )}

              {setup?.snippets.noProxy && (
                <section className="space-y-1">
                  <div className="flex items-center justify-between">
                    <span style={{ color: 'var(--fg-muted)' }}>Bypass proxy for LAN / Tailscale</span>
                    <button type="button" onClick={() => copy('noproxy', setup.snippets.noProxy)} className="sw-btn sw-btn-ghost h-6 px-2 text-[11px]">
                      {copiedKey === 'noproxy' ? <Check className="w-3 h-3" style={{ color: 'var(--ok)' }} /> : <Copy className="w-3 h-3" />} Copy
                    </button>
                  </div>
                  <pre className="p-2 rounded border text-[11px] font-mono overflow-x-auto m-0" style={{ background: 'var(--surface)' }}>{setup.snippets.noProxy}</pre>
                </section>
              )}

              <section className="space-y-2.5 pt-2 border-t">
                <div className="flex items-center justify-between">
                  <span className="font-medium">Team tokens ({members.length})</span>
                  {!isAdmin && <span style={{ color: 'var(--fg-muted)' }}>Admin required to manage</span>}
                </div>
                {issued && (
                  <div className="sw-callout-warn p-2.5 space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="font-medium">Token for {issued.name} (shown once)</span>
                      <button type="button" onClick={() => setIssued(null)} className="text-[11px] underline">Dismiss</button>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <code className="flex-1 px-2 py-1 rounded text-[11px] font-mono truncate" style={{ background: 'var(--surface)' }}>{issued.token}</code>
                      <button type="button" onClick={() => copy('tok', issued.token)} className="sw-btn h-6 px-2 text-[11px]">{copiedKey === 'tok' ? <Check className="w-3 h-3" style={{ color: 'var(--ok)' }} /> : <Copy className="w-3 h-3" />} Token</button>
                      {joinCmd && (
                        <button type="button" onClick={() => copy('tok-join', joinCmd.replace('<YOUR_TOKEN>', issued.token).replace(/--member\s+"[^"]*"/, `--member "${issued.name}"`))} className="sw-btn h-6 px-2 text-[11px]">
                          {copiedKey === 'tok-join' ? <Check className="w-3 h-3" style={{ color: 'var(--ok)' }} /> : <Copy className="w-3 h-3" />} Join
                        </button>
                      )}
                    </div>
                  </div>
                )}
                {isAdmin && (
                  <form onSubmit={issue} className="flex items-center gap-2">
                    <input type="text" required value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="member name (e.g. alice)" className="sw-field flex-1 h-7 px-2.5 text-xs font-mono" />
                    <select value={newRole} onChange={(e) => setNewRole(e.target.value as MemberRole)} className="sw-field h-7 px-2 text-xs font-mono">
                      <option value="member">member</option><option value="admin">admin</option><option value="readonly">readonly</option>
                    </select>
                    <button type="submit" disabled={creating} className="sw-btn sw-btn-primary h-7 px-2.5 text-xs">
                      {creating ? <Loader2 className="w-3 h-3 animate-spin" /> : <UserPlus className="w-3 h-3" />} Issue
                    </button>
                  </form>
                )}
                <div className="sw-surface rounded-md divide-y" style={{ borderColor: 'var(--border)' }}>
                  {members.map((m) => (
                    <div key={m.id} className="px-3 py-2 flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="font-medium truncate">{m.displayName || m.name} <span className="font-mono font-normal" style={{ color: 'var(--fg-muted)' }}>@{m.name} · {m.role}</span></div>
                        <div className="text-[11px] font-mono" style={{ color: 'var(--fg-faint)' }}>{m.tokenPrefix ? `${m.tokenPrefix}••••` : '—'} · {formatRelativeTime(m.createdAt)}</div>
                      </div>
                      {isAdmin && currentMember?.id !== m.id && (
                        <button type="button" disabled={revokingId === m.id} onClick={() => revoke(m)} className="sw-icon-btn" style={{ color: 'var(--err)' }} title="Revoke">
                          {revokingId === m.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Trash2 className="w-3.5 h-3.5" />}
                        </button>
                      )}
                    </div>
                  ))}
                  {members.length === 0 && <div className="py-5 text-center" style={{ color: 'var(--fg-muted)' }}>No members</div>}
                </div>
              </section>

              {isAdmin && (
                <section className="space-y-2 pt-2 border-t">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2 min-w-0">
                      <span className="font-medium">IP 白名单</span>
                      <span className="inline-flex items-center gap-1.5 tabular-nums" style={{ color: allowlist?.enabled ? 'var(--fg)' : 'var(--fg-muted)' }}>
                        <span className={`sw-dot ${allowlist?.enabled ? 'sw-dot-ok' : ''}`} />
                        {allowlist?.enabled ? `已开启 (${allowlist.effectiveCidrs.length})` : '未限制'}
                      </span>
                      <span className="font-mono text-[11px] truncate" style={{ color: 'var(--fg-muted)' }}>当前 IP: {allowlist?.clientIp || '—'}</span>
                    </div>
                    <button type="button" disabled={allowBusy || !allowlist?.clientIp || allowlist.clientIp === 'unknown' || selfMatched} title={selfMatched ? '当前 IP 已在白名单内' : undefined} onClick={() => allowlist?.clientIp && void mutateAllowlist('ADD', allowlist.clientIp)} className="sw-btn h-6 px-2 text-[11px] shrink-0">+ 加入本机 IP</button>
                  </div>
                  {allowErr && <div className="sw-deadend px-2.5 py-1.5 text-[11px]" style={{ color: 'var(--err)' }}>{allowErr}</div>}
                  {allowlist && allowlist.effectiveCidrs.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {allowlist.staticCidrs.map((c) => (
                        <span key={`s-${c}`} className="inline-flex items-center gap-1.5 h-6 px-2 rounded border font-mono text-[11px]" style={{ background: 'var(--surface)' }}>{c}<span className="font-sans text-[10px]" style={{ color: 'var(--fg-faint)' }}>config</span></span>
                      ))}
                      {allowlist.dynamicCidrs.filter((c) => !staticSet.has(c)).map((c) => (
                        <span key={`d-${c}`} className="inline-flex items-center gap-1 h-6 pl-2 pr-1 rounded border font-mono text-[11px]" style={{ background: 'var(--surface)' }}>
                          {c}<button type="button" disabled={allowBusy} onClick={() => void mutateAllowlist('REMOVE', c)} className="sw-icon-btn w-4 h-4" aria-label={`移除 ${c}`} title={`移除 ${c}`}><X className="w-3 h-3" /></button>
                        </span>
                      ))}
                    </div>
                  )}
                  <form onSubmit={(e) => { e.preventDefault(); if (newCidr.trim()) void mutateAllowlist('ADD', newCidr.trim(), true); }} className="flex items-center gap-2">
                    <input type="text" value={newCidr} onChange={(e) => setNewCidr(e.target.value)} placeholder="IP / CIDR，如 198.51.100.0/24" className="sw-field flex-1 h-7 px-2.5 text-xs font-mono" />
                    <button type="submit" disabled={allowBusy || !newCidr.trim()} className="sw-btn sw-btn-primary h-7 px-2.5 text-xs">{allowBusy && <Loader2 className="w-3 h-3 animate-spin" />} 添加</button>
                  </form>
                </section>
              )}
            </>
          )}
        </div>
      </aside>
    </div>
  );
}
