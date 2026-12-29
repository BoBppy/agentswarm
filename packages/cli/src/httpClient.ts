import type { Member, Project } from '@agentswarm/core';

export class CliHttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly body: unknown;

  constructor(status: number, code: string, message: string, body?: unknown) {
    super(message);
    this.name = 'CliHttpError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

export interface HttpRequestOptions {
  method?: string;
  body?: unknown;
  timeoutMs?: number;
  acceptText?: boolean;
}

export interface EnsureItemRequest {
  project?: string;
  title: string;
  category?: string;
  description?: string;
  endpoint?: string;
  harness?: string;
  model?: string;
  tier?: string;
  role?: string;
  host?: string;
  os?: string;
}

export interface EnsureItemResponse {
  action?: string;
  isTerminal?: boolean;
  matchReason?: string | null;
  project?: Project;
  item?: {
    id: string;
    slug?: string;
    title?: string;
    status?: string;
    isTerminal?: boolean;
    projectId?: string;
  };
  session?: {
    id: string;
  } | null;
  envelope?: {
    directive?: string;
    directiveReason?: string | null;
  };
}

export interface RegisterSessionRequest {
  project?: string;
  projectId?: string;
  itemId?: string;
  host: string;
  os: string;
  harness: string;
  model: string;
  reliabilityTier: string;
  tier?: string;
  role: string;
  maxSteps?: number;
  maxDurationSec?: number;
}

export interface RegisterSessionResponse {
  id?: string;
  session?: {
    id: string;
    projectId?: string | null;
    itemId?: string | null;
    status?: string;
  };
}

export interface HeartbeatResponse {
  status?: string;
  shouldStop?: boolean;
  budgetExceeded?: boolean;
  directive?: string | { kind?: string; reason?: string };
  reason?: string;
  session?: {
    id: string;
    status?: string;
  };
  envelope?: {
    directive?: string;
    directiveReason?: string | null;
  };
}

export interface ExportSkillsResponse {
  markdown?: string;
  content?: string;
  files?: Array<{ path: string; content: string }>;
}

export interface SwarmHttpClientOptions {
  serverFingerprint?: string;
  edgeSecret?: string;
  trustNewServer?: boolean;
}

export class SwarmHttpClient {
  readonly baseUrl: string;
  readonly token: string;
  readonly expectedFingerprint?: string;
  readonly edgeSecret?: string;
  readonly trustNewServer: boolean;

  constructor(baseUrl: string, token: string, opts: SwarmHttpClientOptions = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.token = token;
    this.expectedFingerprint = opts.serverFingerprint?.trim() || undefined;
    this.edgeSecret = opts.edgeSecret?.trim() || undefined;
    this.trustNewServer = Boolean(opts.trustNewServer);
  }

  private assertFingerprintHeader(observedRaw: string | null): void {
    const observed = observedRaw?.trim();
    if (!this.trustNewServer && this.expectedFingerprint && observed) {
      if (observed.toLowerCase() !== this.expectedFingerprint.toLowerCase()) {
        throw new CliHttpError(
          0,
          'SERVER_FINGERPRINT_MISMATCH',
          `[SECURITY] TOFU server fingerprint mismatch for ${this.baseUrl}! Expected "${this.expectedFingerprint}" but server presented "${observed}". Possible MITM, proxy hijack, or server re-keying. Verify server identity, then re-run "agentswarm join --trust-new-server" or pass "--trust-new-server".`,
        );
      }
    }
  }

  async probeServerFingerprint(timeoutMs = 2_500): Promise<string | null> {
    const candidates = ['/api/v1/auth/me', '/api/v1/setup'];
    for (const apiPath of candidates) {
      const url = `${this.baseUrl}${apiPath}`;
      const headers: Record<string, string> = {
        Accept: 'application/json',
        'X-Requested-With': 'agentswarm-cli',
      };
      if (this.token) {
        headers['Authorization'] = `Bearer ${this.token}`;
      }
      if (this.edgeSecret) {
        headers['X-Swarm-Gate'] = this.edgeSecret;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      timer.unref();
      try {
        const res = await fetch(url, { method: 'GET', headers, signal: controller.signal });
        const headerFp = res.headers.get('x-swarm-server-fp')?.trim();
        if (headerFp) return headerFp;
        if (res.ok) {
          const text = await res.text();
          if (text.startsWith('{')) {
            const parsed = JSON.parse(text) as Record<string, unknown>;
            if (typeof parsed['serverFingerprint'] === 'string' && parsed['serverFingerprint'].trim()) {
              return parsed['serverFingerprint'].trim();
            }
          }
        }
      } catch {
        // Server unreachable or offline; non-fatal during probe
        return null;
      } finally {
        clearTimeout(timer);
      }
    }
    return null;
  }

  async request<T = unknown>(
    apiPath: string,
    opts: HttpRequestOptions = {},
  ): Promise<{ data: T; contentType: string; status: number }> {
    const url = `${this.baseUrl}${apiPath.startsWith('/') ? apiPath : `/${apiPath}`}`;
    const headers: Record<string, string> = {
      Accept: opts.acceptText ? 'text/markdown, text/plain, application/json' : 'application/json',
      'X-Requested-With': 'agentswarm-cli',
    };
    if (this.token) {
      headers['Authorization'] = `Bearer ${this.token}`;
    }
    if (this.edgeSecret) {
      headers['X-Swarm-Gate'] = this.edgeSecret;
    }

    let body: string | undefined;
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(opts.body);
    }

    const controller = new AbortController();
    const timeoutMs = opts.timeoutMs ?? 15_000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref();

    let res: Response;
    try {
      res = await fetch(url, {
        method: opts.method ?? 'GET',
        headers,
        body,
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      const msg = err instanceof Error ? err.message : String(err);
      throw new CliHttpError(0, 'NETWORK_ERROR', `Failed to reach ${url}: ${msg}`);
    } finally {
      clearTimeout(timer);
    }

    // Verify TOFU server identity BEFORE trusting response payload or errors
    this.assertFingerprintHeader(res.headers.get('x-swarm-server-fp'));

    const contentType = res.headers.get('content-type') ?? '';
    const rawText = await res.text();

    let parsed: unknown = rawText;
    if (contentType.includes('application/json') || (rawText.startsWith('{') || rawText.startsWith('['))) {
      try {
        parsed = rawText.length > 0 ? JSON.parse(rawText) : {};
      } catch {
        parsed = rawText;
      }
    }

    if (!res.ok) {
      let code = `HTTP_${res.status}`;
      let message = `${res.status} ${res.statusText}`;
      if (parsed && typeof parsed === 'object') {
        const obj = parsed as Record<string, unknown>;
        if (typeof obj['code'] === 'string') code = obj['code'];
        else if (typeof obj['error'] === 'string') code = obj['error'];
        if (typeof obj['message'] === 'string') message = obj['message'];
        else if (typeof obj['error'] === 'string') message = obj['error'];
      } else if (typeof parsed === 'string' && parsed.trim().length > 0) {
        message = parsed.trim().slice(0, 300);
      }
      throw new CliHttpError(res.status, code, message, parsed);
    }

    return { data: parsed as T, contentType, status: res.status };
  }

  async listMembers(): Promise<Member[]> {
    const { data } = await this.request<{ members?: Member[] } | Member[]>('/api/v1/members');
    if (Array.isArray(data)) return data;
    return data.members ?? [];
  }

  async createMember(input: {
    name: string;
    displayName?: string;
    role?: string;
  }): Promise<{ member: Member; token: string }> {
    const { data } = await this.request<Record<string, unknown>>('/api/v1/members', {
      method: 'POST',
      body: input,
    });
    const member = (data['member'] ?? data) as Member;
    const token = typeof data['token'] === 'string' ? data['token'] : '';
    return { member, token };
  }

  async revokeMember(id: string): Promise<void> {
    await this.request(`/api/v1/members/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  async listProjects(): Promise<Project[]> {
    const { data } = await this.request<{ projects?: Project[] } | Project[]>('/api/v1/projects');
    if (Array.isArray(data)) return data;
    return data.projects ?? [];
  }

  async createProject(input: {
    slug: string;
    name: string;
    packId: string;
    description?: string;
    isDefault?: boolean;
  }): Promise<Project> {
    const { data } = await this.request<{ project?: Project } | Project>('/api/v1/projects', {
      method: 'POST',
      body: input,
    });
    if (data && typeof data === 'object' && 'project' in data && data.project) {
      return data.project;
    }
    return data as Project;
  }

  async setDefaultProject(idOrSlug: string): Promise<Project | Record<string, unknown>> {
    const { data } = await this.request<{ project?: Project } | Project>(
      `/api/v1/projects/${encodeURIComponent(idOrSlug)}/default`,
      { method: 'POST', body: {} },
    );
    if (data && typeof data === 'object' && 'project' in data && data.project) {
      return data.project;
    }
    return data as Project;
  }

  async getWarboard(projectIdOrSlug: string): Promise<Record<string, unknown> | string> {
    const { data } = await this.request<Record<string, unknown> | string>(
      `/api/v1/projects/${encodeURIComponent(projectIdOrSlug)}/warboard`,
      { acceptText: true },
    );
    return data;
  }

  async ensureItem(input: EnsureItemRequest): Promise<EnsureItemResponse> {
    const { data } = await this.request<EnsureItemResponse>('/api/v1/items/ensure', {
      method: 'POST',
      body: input,
    });
    return data;
  }

  async registerSession(input: RegisterSessionRequest): Promise<{
    id: string;
    projectId?: string | null;
    itemId?: string | null;
  }> {
    const { data } = await this.request<RegisterSessionResponse>('/api/v1/sessions/register', {
      method: 'POST',
      body: input,
    });
    if (data.session?.id) {
      return {
        id: data.session.id,
        projectId: data.session.projectId,
        itemId: data.session.itemId,
      };
    }
    if (data.id) {
      return { id: data.id };
    }
    throw new CliHttpError(500, 'INVALID_RESPONSE', 'Server did not return a session id');
  }

  async heartbeatSession(
    sessionId: string,
    payload: { incrementSteps?: number; stepDelta?: number; projectId?: string; itemId?: string } = {},
  ): Promise<HeartbeatResponse> {
    const { data } = await this.request<HeartbeatResponse>(
      `/api/v1/sessions/${encodeURIComponent(sessionId)}/heartbeat`,
      { method: 'POST', body: payload, timeoutMs: 8_000 },
    );
    return data;
  }

  async stopSession(sessionId: string, reason?: string): Promise<void> {
    await this.request(`/api/v1/sessions/${encodeURIComponent(sessionId)}/stop`, {
      method: 'POST',
      body: reason ? { reason } : {},
      timeoutMs: 2_500,
    });
  }

  async exportKbSkills(params: {
    scope?: string;
    projectId?: string;
    category?: string;
  } = {}): Promise<ExportSkillsResponse> {
    const qs = new URLSearchParams();
    if (params.scope) qs.set('scope', params.scope);
    if (params.projectId) qs.set('projectId', params.projectId);
    if (params.category) qs.set('category', params.category);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';

    const { data, contentType } = await this.request<ExportSkillsResponse | string>(
      `/api/v1/kb/export-skills${suffix}`,
      { acceptText: true },
    );

    if (typeof data === 'string') {
      return { markdown: data };
    }
    if (contentType.includes('text/')) {
      return { markdown: String(data) };
    }
    return data;
  }

  async getAllowlist(): Promise<Record<string, unknown>> {
    const { data } = await this.request<Record<string, unknown>>('/api/v1/security/allowlist');
    return data;
  }

  async updateAllowlist(
    action: 'ADD' | 'REMOVE',
    cidr: string,
    opts: { includeCurrentIp?: boolean; force?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    const { data } = await this.request<Record<string, unknown>>('/api/v1/security/allowlist', {
      method: 'POST',
      body: {
        action,
        cidr,
        ...(opts.includeCurrentIp ? { includeCurrentIp: true } : {}),
        ...(opts.force ? { force: true } : {}),
      },
    });
    return data;
  }
}
