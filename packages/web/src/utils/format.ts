export function formatRelativeTime(iso: string | null | undefined, nowMs = Date.now()): string {
  if (!iso) return '—';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const s = Math.round((nowMs - ts) / 1000);
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

export function formatClockTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit' });
}

export function secondsUntil(iso: string | null | undefined, nowMs = Date.now()): number {
  const ts = iso ? Date.parse(iso) : NaN;
  return Number.isNaN(ts) ? 0 : Math.max(0, Math.floor((ts - nowMs) / 1000));
}

export function formatCountdown(sec: number): string {
  if (sec <= 0) return 'expired';
  const m = Math.floor(sec / 60);
  if (m >= 60) return `${Math.floor(m / 60)}h ${m % 60}m`;
  return m >= 1 ? `${m}m ${sec % 60}s` : `${sec}s`;
}

export function formatBytes(b: number | null | undefined): string {
  if (!b || Number.isNaN(b)) return '0 B';
  if (b < 1024) return `${b} B`;
  return b < 1024 * 1024 ? `${(b / 1024).toFixed(1)} KB` : `${(b / (1024 * 1024)).toFixed(2)} MB`;
}

export function maskFlag(flag: string): string {
  const t = flag.trim();
  if (t.length <= 10) return `${t.slice(0, 3)}***${t.slice(-2)}`;
  const a = t.indexOf('{');
  const b = t.lastIndexOf('}');
  if (a > 0 && b > a + 4) return `${t.slice(0, a + 1)}${t.slice(a + 1, a + 4)}••••${t.slice(b - 3, b)}}`;
  return `${t.slice(0, 5)}••••${t.slice(-4)}`;
}

export const isApprovalPending = (s: string) => s.toUpperCase() === 'PENDING_APPROVAL' || s.toUpperCase() === 'PENDING';

export function statusDotClass(status: string): string {
  const s = status.toUpperCase();
  if (['SOLVED', 'MERGED', 'DONE', 'ACCEPTED', 'APPROVED', 'VERIFIED', 'ACTIVE', 'PROMOTED'].includes(s)) return 'sw-dot sw-dot-ok';
  if (['PAUSED', 'PENDING', 'PENDING_APPROVAL', 'UNVERIFIED', 'DRAFT', 'CANDIDATE', 'IDLE', 'QUARANTINED', 'REFUSED_BY_FILTER'].includes(s)) return 'sw-dot sw-dot-warn';
  if (['BLOCKED', 'DEAD_END', 'STOPPED', 'REJECTED', 'DISPUTED', 'REVOKED', 'EXPIRED', 'DEPRECATED'].includes(s) || s.startsWith('REJECTED_')) return 'sw-dot sw-dot-err';
  return ['OPEN', 'IN_PROGRESS'].includes(s) ? 'sw-dot sw-dot-accent' : 'sw-dot';
}

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; }
  } catch { /* fallback */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;left:-9999px';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch { return false; }
}

export function downloadTextFile(filename: string, content: string, mime = 'text/plain;charset=utf-8'): void {
  const url = URL.createObjectURL(new Blob([content], { type: mime }));
  const a = Object.assign(document.createElement('a'), { href: url, download: filename });
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export interface BoardToken { type: 'text' | 'seq' | 'mention' | 'channel'; value: string; seq?: number; }

export function tokenizeBoardBody(body: string): BoardToken[] {
  const out: BoardToken[] = [];
  const re = /(#[0-9]+\b|@[a-zA-Z0-9._-]+\b|#[a-zA-Z][a-zA-Z0-9_-]*\b)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    if (m.index > last) out.push({ type: 'text', value: body.slice(last, m.index) });
    const raw = m[0];
    out.push(/^#[0-9]+$/.test(raw) ? { type: 'seq', value: raw, seq: Number(raw.slice(1)) } : raw.startsWith('@') ? { type: 'mention', value: raw } : { type: 'channel', value: raw });
    last = m.index + raw.length;
  }
  if (last < body.length) out.push({ type: 'text', value: body.slice(last) });
  return out;
}

export function extractDoNotCopy(item: { detailDoc?: string | null; metadata?: Record<string, unknown> }): string | null {
  const meta = item.metadata ?? {};
  const v = meta.do_not_copy ?? meta.doNotCopy ?? meta.boundary;
  if (typeof v === 'string' && v.trim()) return v.trim();
  if (Array.isArray(v) && v.length > 0) return v.map(String).join('\n');
  const m = item.detailDoc?.match(/(?:^|\n)(?:##\s*)?(?:do[_\s-]?not[_\s-]?copy|boundary|避坑边界)[\s:：]*\n?([\s\S]{4,400}?)(?:\n##|\n\n|$)/i);
  return m?.[1]?.trim() || null;
}

export function extractVerifiedFlag(item: { metadata?: Record<string, unknown>; verifiedFlag?: string | null }, subs?: Array<{ flag: string; status: string }>): string | null {
  if (item.verifiedFlag) return item.verifiedFlag;
  const raw = item.metadata?.verifiedFlag ?? item.metadata?.verified_flag ?? item.metadata?.flag;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : subs?.find((s) => s.status.toUpperCase() === 'ACCEPTED')?.flag ?? null;
}
