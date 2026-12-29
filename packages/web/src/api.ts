import type {
  ApprovalTicket, Artifact, AuthConfig, AuthMember, BoardEvent, Claim, DeadEnd, DirectiveKind,
  ExportBundle, Finding, FlagSubmission, IpAllowlistState, MemberRole, MemoryItem, MemoryScope,
  Project, ResourceLease, Session, SetupInfo, SkillDelta, WorkItem, WorkItemDetail,
} from './types';

export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) {
    super(message);
    this.name = 'ApiError';
  }
}

let onUnauthorized: (() => void) | null = null;
export const setUnauthorizedHandler = (fn: (() => void) | null) => { onUnauthorized = fn; };

async function req<T>(path: string, init: RequestInit = {}, skipAuth = false): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('X-Requested-With', 'AgentSwarm-Web');
  if (init.body !== undefined && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');

  const res = await fetch(path, { ...init, credentials: 'same-origin', headers });
  if (res.status === 401 && !skipAuth) onUnauthorized?.();

  const ct = res.headers.get('content-type') ?? '';
  const payload = ct.includes('application/json') ? await res.json().catch(() => null) : await res.text().catch(() => '');
  if (!res.ok) {
    const o = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null;
    const ne = o?.error && typeof o.error === 'object' ? (o.error as Record<string, unknown>) : null;
    const msg =
      (typeof o?.message === 'string' && o.message) ||
      (typeof o?.error === 'string' && o.error) ||
      (typeof ne?.message === 'string' && ne.message) ||
      (typeof payload === 'string' && payload.trim()) ||
      `HTTP ${res.status}`;
    throw new ApiError(res.status, msg, (typeof o?.code === 'string' ? o.code : typeof ne?.code === 'string' ? ne.code : undefined));
  }
  return payload as T;
}

const post = <T = unknown>(path: string, body?: unknown, skipAuth = false) =>
  req<T>(path, { method: 'POST', body: body !== undefined ? JSON.stringify(body) : undefined }, skipAuth);

function arr<T>(val: unknown, ...keys: string[]): T[] {
  if (Array.isArray(val)) return val as T[];
  if (val && typeof val === 'object') {
    for (const k of keys) if (Array.isArray((val as Record<string, unknown>)[k])) return (val as Record<string, unknown>)[k] as T[];
  }
  return [];
}

function normFlag(raw: unknown): FlagSubmission | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const src = o.record && typeof o.record === 'object' ? (o.record as Record<string, unknown>) : o;
  const p = src.payload && typeof src.payload === 'object' ? (src.payload as Record<string, unknown>) : {};
  return {
    id: String(src.id ?? o.submissionId ?? Math.random().toString(36).slice(2)),
    flag: String(o.flag ?? p.flag ?? src.dedupKey ?? ''),
    flagPreview: typeof o.flagPreview === 'string' ? o.flagPreview : typeof p.flagPreview === 'string' ? p.flagPreview : undefined,
    status: String(o.status ?? src.status ?? 'UNKNOWN'),
    reason: typeof o.reason === 'string' ? o.reason : typeof p.reason === 'string' ? p.reason : undefined,
    createdAt: String(src.createdAt ?? o.createdAt ?? ''),
  };
}

// Auth
export const getAuthConfig = async (): Promise<AuthConfig> =>
  req<Partial<AuthConfig>>('/api/v1/auth/config', {}, true).then((d) => ({ edgeGateRequired: Boolean(d?.edgeGateRequired) })).catch(() => ({ edgeGateRequired: false }));
export async function getAuthMe(): Promise<AuthMember> {
  const d = await req<{ member?: AuthMember } & Partial<AuthMember>>('/api/v1/auth/me', {}, true);
  if (d.member) return d.member;
  if (d.id && d.name && d.role) return { id: d.id, name: d.name, displayName: d.displayName, role: d.role };
  throw new ApiError(401, 'Not authenticated');
}
export async function loginWithToken(token: string, gateSecret?: string): Promise<AuthMember> {
  const d = await post<{ member?: AuthMember }>('/api/v1/auth/login', gateSecret?.trim() ? { token: token.trim(), gateSecret: gateSecret.trim() } : { token: token.trim() }, true);
  return d.member ?? getAuthMe();
}
export const logoutSession = () => post('/api/v1/auth/logout', undefined, true);

// Projects & lazy warboard
export const listProjects = async () => arr<Project>(await req('/api/v1/projects'), 'projects', 'data');
export const createProject = async (input: { slug: string; name: string; packId: string; isDefault?: boolean }) => {
  const d = await post<{ project?: Project }>('/api/v1/projects', input);
  return (d.project ?? d) as Project;
};
export const setDefaultProject = async (id: string) => {
  const d = await post<{ project?: Project }>(`/api/v1/projects/${encodeURIComponent(id)}/default`);
  return (d.project ?? d) as Project;
};
export async function getProjectWarboardText(projectId: string): Promise<string> {
  const d = await req<Record<string, unknown>>(`/api/v1/projects/${encodeURIComponent(projectId)}/warboard`);
  return typeof d.rendered === 'string' ? d.rendered : typeof d.warBoard === 'string' ? d.warBoard : typeof d.text === 'string' ? d.text : '';
}

// WorkItems
export const listItems = async (projectId?: string) =>
  arr<WorkItem>(await req(`/api/v1/items${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`), 'items', 'data');

export async function ensureWorkItem(input: { project?: string; title: string; category?: string; description?: string; endpoint?: string }) {
  const d = await post<Record<string, unknown>>('/api/v1/items/ensure', input);
  return { action: typeof d.action === 'string' ? d.action : undefined, item: (d.item ?? d) as WorkItem };
}

export async function updateWorkItem(itemId: string, patch: { title?: string; category?: string; description?: string; endpoints?: string[] }) {
  const d = await req<{ item?: WorkItem }>(`/api/v1/items/${encodeURIComponent(itemId)}`, { method: 'PATCH', body: JSON.stringify(patch) });
  return (d.item ?? d) as WorkItem;
}

export async function getItemDetail(itemId: string): Promise<WorkItemDetail> {
  const r = await req<Record<string, unknown>>(`/api/v1/items/${encodeURIComponent(itemId)}`);
  return {
    item: r.item as WorkItem,
    project: (r.project as Project | undefined) ?? null,
    claims: arr<Claim>(r, 'claims'),
    resourceLeases: arr<ResourceLease>(r, 'resourceLeases', 'leases'),
    findings: arr<Finding>(r, 'findings'),
    deadEnds: arr<DeadEnd>(r, 'deadEnds'),
    artifacts: arr<Artifact>(r, 'artifacts'),
    board: arr<BoardEvent>(r, 'board', 'events'),
    sessions: arr<Session>(r, 'sessions'),
    approvals: arr<ApprovalTicket>(r, 'approvals', 'tickets'),
    flagSubmissions: arr<unknown>(r, 'flagSubmissions').map(normFlag).filter((x): x is FlagSubmission => x !== null),
  };
}

export const markItemTerminal = (id: string, body: { status: string; summary: string; verifiedFlag?: string }) =>
  post(`/api/v1/items/${encodeURIComponent(id)}/terminal`, body);
export const setItemPaused = (id: string, body: { paused: boolean; reason: string }) =>
  post(`/api/v1/items/${encodeURIComponent(id)}/pause`, body);
export async function exportItemBundle(id: string): Promise<ExportBundle> {
  const d = await req<Record<string, unknown>>(`/api/v1/items/${encodeURIComponent(id)}/export`);
  return {
    itemSlug: typeof d.itemSlug === 'string' ? d.itemSlug : id,
    files: arr<ExportBundle['files'][number]>(d, 'files'),
    redactionCount: typeof d.redactionCount === 'number' ? d.redactionCount : undefined,
  };
}
export const getItemMarkdownExportUrl = (id: string) => `/api/v1/items/${encodeURIComponent(id)}/export?format=markdown`;

// Board, Sessions, Directives, Approvals
export async function postBoardMessage(input: { projectId: string; itemId?: string | null; channel?: string; text: string }) {
  const d = await post<Record<string, unknown>>('/api/v1/board', {
    projectId: input.projectId, itemId: input.itemId ?? undefined, channel: input.channel || 'main', text: input.text,
  });
  return (d.event ?? d.boardEvent ?? (typeof d.seq === 'number' ? d : null)) as BoardEvent | null;
}
export const listSessions = async (projectId?: string) =>
  arr<Session>(await req(`/api/v1/sessions${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`), 'sessions', 'data');
export const issueDirective = (body: { projectId: string; itemId?: string | null; sessionId?: string | null; kind: DirectiveKind; message: string }) =>
  post('/api/v1/directives', { ...body, itemId: body.itemId ?? undefined, sessionId: body.sessionId ?? undefined });
export const stopSession = (id: string, reason?: string) =>
  post(`/api/v1/sessions/${encodeURIComponent(id)}/stop`, reason ? { reason } : {});
export const listApprovals = async (projectId?: string) =>
  arr<ApprovalTicket>(await req(`/api/v1/approvals${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`), 'approvals', 'tickets', 'data');
export const resolveApproval = (id: string, body: { decision: 'APPROVED' | 'REJECTED'; note: string }) =>
  post(`/api/v1/approvals/${encodeURIComponent(id)}/resolve`, body);

// Artifacts
export const getArtifactDownloadUrl = (id: string) => `/api/v1/artifacts/${encodeURIComponent(id)}/download`;
export async function fetchArtifactTextPreview(id: string, maxBytes = 120_000): Promise<string> {
  const res = await fetch(getArtifactDownloadUrl(id), { credentials: 'same-origin', headers: { 'X-Requested-With': 'AgentSwarm-Web' } });
  if (res.status === 401) { onUnauthorized?.(); throw new ApiError(401, 'Unauthorized'); }
  if (!res.ok) throw new ApiError(res.status, `HTTP ${res.status}`);
  const buf = await res.arrayBuffer();
  const txt = new TextDecoder('utf-8', { fatal: false }).decode(buf.byteLength > maxBytes ? buf.slice(0, maxBytes) : buf);
  return buf.byteLength > maxBytes ? `${txt}\n... [truncated]` : txt;
}

// KB
export async function listKbItems(p: { q?: string; scope?: MemoryScope | ''; includeQuarantined?: boolean }): Promise<MemoryItem[]> {
  const qs = new URLSearchParams();
  if (p.q?.trim()) qs.set('q', p.q.trim());
  if (p.scope) qs.set('scope', p.scope);
  if (p.includeQuarantined) qs.set('includeQuarantined', '1');
  const rows = arr<Record<string, unknown>>(await req(`/api/v1/kb${qs.size ? `?${qs}` : ''}`), 'items', 'hits', 'entries', 'data');
  return rows.map((r) => ({
    id: String(r.id ?? ''),
    scope: (r.scope as MemoryScope) ?? 'team',
    sourceItemId: typeof r.sourceItemId === 'string' ? r.sourceItemId : null,
    kind: String(r.kind ?? 'NOTE'),
    category: String(r.category ?? 'general'),
    title: String(r.title ?? ''),
    summary: String(r.summary ?? ''),
    detailDoc: typeof r.detailDoc === 'string' ? r.detailDoc : null,
    status: String(r.status ?? 'ACTIVE'),
    revision: typeof r.revision === 'number' ? r.revision : 1,
    usefulVotes: typeof r.usefulVotes === 'number' ? r.usefulVotes : 0,
    failVotes: typeof r.failVotes === 'number' ? r.failVotes : 0,
    metadata: r.metadata && typeof r.metadata === 'object' ? (r.metadata as Record<string, unknown>) : {},
    updatedAt: String(r.updatedAt ?? ''),
  }));
}
export async function getKbItemDetail(id: string): Promise<{ item: MemoryItem; detailDoc: string }> {
  const r = await req<Record<string, unknown>>(`/api/v1/kb/${encodeURIComponent(id)}`);
  const item = (r.item ?? r) as MemoryItem;
  return { item, detailDoc: typeof r.detailDoc === 'string' ? r.detailDoc : item.detailDoc ?? '' };
}
export const getKbDeltas = async (id: string) =>
  arr<SkillDelta>(await req(`/api/v1/kb/${encodeURIComponent(id)}/deltas`), 'deltas', 'history', 'data');
export const rollbackKbItem = (id: string, targetRevision: number) =>
  post(`/api/v1/kb/${encodeURIComponent(id)}/rollback`, { targetRevision });
export const setKbItemStatus = (id: string, status: string) =>
  post(`/api/v1/kb/${encodeURIComponent(id)}/status`, { status });
export async function exportKbSkillsMarkdown(scope?: MemoryScope | 'all'): Promise<string> {
  const res = await fetch(`/api/v1/kb/export-skills?scope=${encodeURIComponent(scope || 'all')}`, {
    credentials: 'same-origin', headers: { 'X-Requested-With': 'AgentSwarm-Web' },
  });
  if (res.status === 401) { onUnauthorized?.(); throw new ApiError(401, 'Unauthorized'); }
  if (!res.ok) throw new ApiError(res.status, `Export failed (${res.status})`);
  if ((res.headers.get('content-type') ?? '').includes('application/json')) {
    const j = (await res.json()) as Record<string, unknown>;
    return typeof j.markdown === 'string' ? j.markdown : typeof j.content === 'string' ? j.content : JSON.stringify(j, null, 2);
  }
  return res.text();
}

// Setup & Members
export async function getSetupInfo(): Promise<SetupInfo> {
  const r = await req<Record<string, unknown>>('/api/v1/setup');
  const sn = r.snippets && typeof r.snippets === 'object' ? (r.snippets as Record<string, unknown>) : {};
  const rawH = sn.harnesses && typeof sn.harnesses === 'object' ? (sn.harnesses as Record<string, unknown>) : {};
  const harnesses: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawH)) harnesses[k] = typeof v === 'string' ? v : JSON.stringify(v, null, 2);
  return {
    baseUrl: typeof r.baseUrl === 'string' ? r.baseUrl : window.location.origin,
    mcpUrl: typeof r.mcpUrl === 'string' ? r.mcpUrl : `${window.location.origin}/mcp`,
    defaultProject: typeof r.defaultProject === 'string' ? r.defaultProject : 'default',
    serverFingerprint: typeof r.serverFingerprint === 'string' ? r.serverFingerprint : undefined,
    snippets: {
      joinUniversal: typeof sn.joinUniversal === 'string' ? sn.joinUniversal : undefined,
      joinBash: typeof sn.joinBash === 'string' ? sn.joinBash : '',
      joinPowerShell: typeof sn.joinPowerShell === 'string' ? sn.joinPowerShell : '',
      noProxy: typeof sn.noProxy === 'string' ? sn.noProxy : '',
      harnesses,
    },
  };
}
export const listMembers = async () => arr<AuthMember>(await req('/api/v1/members'), 'members', 'data');
export async function createMember(input: { name: string; role: MemberRole }) {
  const d = await post<Record<string, unknown>>('/api/v1/members', input);
  return { member: (d.member ?? d) as AuthMember, token: String(d.token ?? '') };
}
export const deleteMember = (id: string) => req(`/api/v1/members/${encodeURIComponent(id)}`, { method: 'DELETE' });

// Admin IP Allowlist
const normAllowlist = (d: Record<string, unknown>, fallbackIp = ''): IpAllowlistState => ({
  enabled: Boolean(d.enabled), clientIp: typeof d.clientIp === 'string' && d.clientIp ? d.clientIp : fallbackIp,
  staticCidrs: arr<string>(d, 'staticCidrs'), dynamicCidrs: arr<string>(d, 'dynamicCidrs'), effectiveCidrs: arr<string>(d, 'effectiveCidrs'),
});
export const getSecurityAllowlist = async () => normAllowlist(await req<Record<string, unknown>>('/api/v1/security/allowlist'));
export const updateSecurityAllowlist = async (
  input: { action: 'ADD' | 'REMOVE'; cidr: string; includeCurrentIp?: boolean; force?: boolean }, fallbackIp = '',
) => normAllowlist(await post<Record<string, unknown>>('/api/v1/security/allowlist', input), fallbackIp);
