import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  NotFoundError,
  UnauthorizedError,
  ValidationError,
  normalizeEndpoint,
  parseCsvOrArray,
  type ApprovalStatus,
  type ArtifactKind,
  type BoardEventKind,
  type DirectiveKind,
  type MemberRole,
  type MemoryItem,
  type MemoryKind,
  type MemoryScope,
  type MemoryStatus,
  type MemoryVoteType,
  type ReliabilityTier,
  type SessionRole,
  type SwarmEngine,
  type WorkItem,
} from '@agentswarm/core';
import { markChallengeSolved } from '@agentswarm/packs';
import type { AuthService } from '../auth.js';
import type { IpAllowlistManager } from '../ipAllowlist.js';
import { resolveClientIp } from '../ipAllowlist.js';
import {
  asNonEmptyString,
  parseBoolParam,
  parseIntParam,
  readJsonBody,
  resolveExternalBaseUrl,
  sendJson,
  sendText,
} from '../httpUtils.js';
import { buildSetupPayload } from '../setupSnippets.js';
import { enrichWorkItem, getFlatFlagSubmissions } from './enrich.js';

const STARTED_AT_MS = Date.now();

const VALID_ARTIFACT_KINDS = new Set<ArtifactKind>([
  'SOLVE_SCRIPT',
  'EXPLOIT',
  'WRITEUP',
  'LOG',
  'REPRO',
  'BINARY',
  'PATCH',
  'ATTACHMENT',
  'OTHER',
]);

const VALID_DIRECTIVE_KINDS = new Set<DirectiveKind>([
  'CONTINUE',
  'HANDOVER_SOON',
  'STEER',
  'PIVOT',
  'PAUSE',
  'STOP_IMMEDIATELY',
  'DUMP_STATE_AND_STOP',
]);

export function normalizeArtifactKind(raw: unknown): ArtifactKind {
  if (typeof raw !== 'string' || !raw.trim()) return 'OTHER';
  const upper = raw.trim().toUpperCase();
  if (VALID_ARTIFACT_KINDS.has(upper as ArtifactKind)) {
    return upper as ArtifactKind;
  }
  if (upper === 'SOLVE' || upper === 'SCRIPT') return 'SOLVE_SCRIPT';
  if (upper === 'WP' || upper === 'REPORT') return 'WRITEUP';
  if (upper === 'DIFF') return 'PATCH';
  return 'OTHER';
}

export function normalizeMemoryStatus(raw: unknown): MemoryStatus {
  const upper = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (upper === 'ACTIVE' || upper === 'PROMOTED' || upper === 'VERIFIED') return 'ACTIVE';
  if (upper === 'DRAFT' || upper === 'CANDIDATE') return 'DRAFT';
  if (upper === 'QUARANTINED') return 'QUARANTINED';
  if (upper === 'DEPRECATED') return 'DEPRECATED';
  throw new ValidationError(
    `Invalid KB status "${String(raw)}". Allowed: ACTIVE, DRAFT, QUARANTINED, DEPRECATED`,
  );
}

export function normalizeApprovalStatus(raw: string | null): ApprovalStatus | undefined {
  if (!raw || !raw.trim()) return undefined;
  const upper = raw.trim().toUpperCase();
  if (upper === 'PENDING' || upper === 'PENDING_APPROVAL') return 'PENDING_APPROVAL';
  if (upper === 'APPROVED' || upper === 'REJECTED' || upper === 'EXPIRED' || upper === 'CANCELLED') {
    return upper as ApprovalStatus;
  }
  return undefined;
}

export interface ApiRouterDeps {
  engine: SwarmEngine;
  auth: AuthService;
  publicUrl: string;
  getServerBaseUrl: () => string;
  maxUploadBytes?: number;
  allowlist?: IpAllowlistManager;
  trustProxy?: boolean;
}

export async function handleApiRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: ApiRouterDeps,
): Promise<boolean> {
  const pathname = url.pathname;
  if (!pathname.startsWith('/api/v1/')) {
    return false;
  }

  const method = (req.method || 'GET').toUpperCase();
  const { engine, auth } = deps;
  const baseUrl = resolveExternalBaseUrl(req, deps.publicUrl, deps.getServerBaseUrl());

  const resolveItemByIdOrSlug = (rawRef: string, projectHint?: string | null): WorkItem => {
    const trimmed = decodeURIComponent(rawRef).trim();
    const direct = engine.workItems.getById(trimmed);
    if (direct) return direct;
    const project = projectHint
      ? engine.resolveProject(projectHint)
      : engine.getOrBootstrapDefaultProject();
    const bySlug = engine.workItems.getByProjectAndSlug(project.id, trimmed);
    if (bySlug) return bySlug;
    throw new NotFoundError(`WorkItem not found: ${trimmed}`);
  };

  // --------------------------------------------------------------------------
  // Public Health Check (zero unauthenticated metadata leak!)
  // --------------------------------------------------------------------------
  if (pathname === '/api/v1/health' && method === 'GET') {
    const authCtx = auth.authenticate(req, url, { trackFailures: false });
    if (!authCtx) {
      sendJson(res, 200, { ok: true });
      return true;
    }
    const defaultProj = engine.getOrBootstrapDefaultProject();
    sendJson(res, 200, {
      ok: true,
      status: 'ok',
      version: '0.2.0',
      uptimeSec: Math.floor((Date.now() - STARTED_AT_MS) / 1000),
      defaultProject: defaultProj.slug,
      packs: engine.packs.list().map((p) => p.id),
      latestEventId: engine.eventBus.getLatestEventId(),
    });
    return true;
  }

  // --------------------------------------------------------------------------
  // Auth Endpoints
  // --------------------------------------------------------------------------
  // Unauthenticated minimal auth config (zero project/version/secret leak!)
  if (pathname === '/api/v1/auth/config' && method === 'GET') {
    sendJson(res, 200, { edgeGateRequired: auth.edgeGateEnabled });
    return true;
  }

  if (pathname === '/api/v1/auth/login' && method === 'POST') {
    auth.rateLimiter.assertAllowed(req);
    const body = await readJsonBody<{ token?: unknown; gateSecret?: unknown }>(req);
    if (auth.edgeGateEnabled) {
      const headerGate =
        typeof req.headers['x-swarm-gate'] === 'string' ? req.headers['x-swarm-gate'].trim() : '';
      const bodyGate = asNonEmptyString(body.gateSecret) ?? '';
      const headerValid = headerGate.length > 0 && auth.verifyEdgeGateSecret(headerGate);
      const bodyValid = bodyGate.length > 0 && auth.verifyEdgeGateSecret(bodyGate);
      if (!headerValid && !bodyValid) {
        auth.rateLimiter.recordFailure(req);
        sendJson(res, 403, {
          error: 'EDGE_GATE_FORBIDDEN',
          message: 'Missing or invalid gateSecret / X-Swarm-Gate',
        });
        return true;
      }
    }
    const rawToken = asNonEmptyString(body.token);
    if (!rawToken) {
      auth.rateLimiter.recordFailure(req);
      throw new ValidationError('token is required');
    }
    const member = engine.authenticateToken(rawToken);
    if (!member) {
      auth.rateLimiter.recordFailure(req);
      throw new UnauthorizedError('Invalid or revoked token');
    }
    const setCookie = auth.buildSetCookieHeader(member, req);
    sendJson(
      res,
      200,
      { ok: true, member, serverFingerprint: auth.serverFingerprint },
      { 'Set-Cookie': setCookie },
    );
    return true;
  }

  if (pathname === '/api/v1/auth/logout' && method === 'POST') {
    const clearCookie = auth.buildClearCookieHeader(req);
    sendJson(res, 200, { ok: true }, { 'Set-Cookie': clearCookie });
    return true;
  }

  if (pathname === '/api/v1/auth/me' && method === 'GET') {
    const ctx = auth.requireAuth(req, url);
    sendJson(res, 200, { member: ctx.member, serverFingerprint: auth.serverFingerprint });
    return true;
  }

  // --------------------------------------------------------------------------
  // Signed Artifact Download (supports Bearer/Cookie OR HMAC ?exp=&sig=)
  // --------------------------------------------------------------------------
  const artifactDownloadMatch = /^\/api\/v1\/artifacts\/([^/]+)\/download$/.exec(pathname);
  if (artifactDownloadMatch && method === 'GET') {
    const artifactId = decodeURIComponent(artifactDownloadMatch[1]!);
    const hasSignedUrl = auth.verifyArtifactDownloadSignature(artifactId, url);
    if (!hasSignedUrl) {
      auth.requireAuth(req, url, { allowQueryToken: true });
    }
    const { artifact, content } = engine.getArtifactContent(artifactId);
    const disposition = parseBoolParam(url.searchParams.get('download')) ? 'attachment' : 'inline';
    const safeFile = artifact.filename.replace(/["\r\n]/g, '_');
    res.writeHead(200, {
      'Content-Type': artifact.mimeType || 'application/octet-stream',
      'Content-Length': String(content.length),
      'Content-Disposition': `${disposition}; filename="${safeFile}"`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=300',
    });
    res.end(content);
    return true;
  }

  // All remaining /api/v1/* endpoints require authentication
  const authCtx = auth.requireAuth(req, url);

  // --------------------------------------------------------------------------
  // Setup & Onboarding Snippets
  // --------------------------------------------------------------------------
  if (pathname === '/api/v1/setup' && method === 'GET') {
    const defaultProject = engine.getOrBootstrapDefaultProject();
    const payload = buildSetupPayload(
      baseUrl,
      defaultProject,
      authCtx.member.name,
      auth.serverFingerprint,
    );
    sendJson(res, 200, payload);
    return true;
  }

  // --------------------------------------------------------------------------
  // Snapshot Status (Preliminary VPS -> Offline Semifinal LAN Migration)
  // --------------------------------------------------------------------------
  if (pathname === '/api/v1/snapshot/status' && method === 'GET') {
    sendJson(res, 200, engine.getSnapshotStatus());
    return true;
  }

  // --------------------------------------------------------------------------
  // Runtime IP/CIDR Allowlist Security Management (Admin-only)
  // --------------------------------------------------------------------------
  if (pathname === '/api/v1/security/allowlist' && method === 'GET') {
    auth.requireAdmin(authCtx);
    const state = deps.allowlist
      ? deps.allowlist.getState()
      : { enabled: false, staticCidrs: [], dynamicCidrs: [], effectiveCidrs: [] };
    sendJson(res, 200, {
      ...state,
      trustProxy: Boolean(deps.trustProxy),
      clientIp: resolveClientIp(req, Boolean(deps.trustProxy)),
    });
    return true;
  }

  if (pathname === '/api/v1/security/allowlist' && method === 'POST') {
    auth.requireAdmin(authCtx);
    if (!deps.allowlist) {
      throw new ValidationError('Allowlist manager is not configured on this server');
    }
    const body = await readJsonBody<{
      action?: unknown;
      cidr?: unknown;
      includeCurrentIp?: unknown;
      force?: unknown;
    }>(req);
    const action = asNonEmptyString(body.action)?.toUpperCase();
    const cidr = asNonEmptyString(body.cidr);
    if (action !== 'ADD' && action !== 'REMOVE') {
      throw new ValidationError('action must be ADD or REMOVE');
    }
    if (!cidr) {
      throw new ValidationError('cidr is required');
    }
    const clientIp = resolveClientIp(req, Boolean(deps.trustProxy));
    if (action === 'ADD') {
      const added = deps.allowlist.add(cidr, {
        includeCurrentIp: body.includeCurrentIp === true,
        clientIp,
      });
      sendJson(res, 200, {
        action: 'ADD',
        cidr: added.cidr,
        added: added.added,
        ...(added.autoAddedClientCidr ? { autoAddedClientCidr: added.autoAddedClientCidr } : {}),
        ...added.state,
        clientIp,
        trustProxy: Boolean(deps.trustProxy),
      });
      return true;
    }
    const removed = deps.allowlist.remove(cidr, {
      clientIp,
      force: body.force === true,
    });
    sendJson(res, 200, {
      action: 'REMOVE',
      cidr: removed.cidr,
      removed: removed.removed,
      inStatic: removed.inStatic,
      ...removed.state,
      clientIp,
      trustProxy: Boolean(deps.trustProxy),
    });
    return true;
  }

  // --------------------------------------------------------------------------
  // Members & Tokens (Admin mutations)
  // --------------------------------------------------------------------------
  if (pathname === '/api/v1/members' && method === 'GET') {
    const includeRevoked = parseBoolParam(url.searchParams.get('includeRevoked'));
    const members = engine.listMembers(includeRevoked);
    sendJson(res, 200, { members });
    return true;
  }

  if (pathname === '/api/v1/members' && method === 'POST') {
    auth.requireAdmin(authCtx);
    const body = await readJsonBody<{
      name?: unknown;
      displayName?: unknown;
      role?: unknown;
      fixedToken?: unknown;
    }>(req);
    const name = asNonEmptyString(body.name);
    if (!name) throw new ValidationError('name is required');
    const roleRaw = asNonEmptyString(body.role) ?? 'member';
    if (roleRaw !== 'admin' && roleRaw !== 'member' && roleRaw !== 'readonly') {
      throw new ValidationError('role must be admin, member, or readonly');
    }
    const created = engine.issueMemberToken({
      name,
      displayName: asNonEmptyString(body.displayName),
      role: roleRaw as MemberRole,
      fixedToken: asNonEmptyString(body.fixedToken),
    });
    sendJson(res, 201, created);
    return true;
  }

  const memberDeleteMatch = /^\/api\/v1\/members\/([^/]+)$/.exec(pathname);
  if (memberDeleteMatch && method === 'DELETE') {
    auth.requireAdmin(authCtx);
    const target = decodeURIComponent(memberDeleteMatch[1]!);
    if (target === authCtx.member.id || target.toLowerCase() === authCtx.member.name) {
      throw new ValidationError('Cannot revoke your own active admin account');
    }
    const revoked = engine.revokeMemberToken(target);
    sendJson(res, 200, { member: revoked });
    return true;
  }

  // --------------------------------------------------------------------------
  // Projects & War-Board
  // --------------------------------------------------------------------------
  if (pathname === '/api/v1/projects' && method === 'GET') {
    const defaultProject = engine.getOrBootstrapDefaultProject();
    const projects = engine.listProjects().map((p) => ({
      ...p,
      description:
        typeof p.config.description === 'string' ? p.config.description : undefined,
    }));
    sendJson(res, 200, { projects, defaultProject });
    return true;
  }

  if (pathname === '/api/v1/projects' && method === 'POST') {
    auth.requireWritable(authCtx);
    const body = await readJsonBody<{
      slug?: unknown;
      name?: unknown;
      packId?: unknown;
      isDefault?: unknown;
      description?: unknown;
      config?: unknown;
    }>(req);
    const name = asNonEmptyString(body.name) ?? asNonEmptyString(body.slug);
    if (!name) throw new ValidationError('Project name is required');
    const configObj =
      body.config && typeof body.config === 'object' && !Array.isArray(body.config)
        ? { ...(body.config as Record<string, unknown>) }
        : {};
    const desc = asNonEmptyString(body.description);
    if (desc) configObj.description = desc;

    const project = engine.createProject({
      slug: asNonEmptyString(body.slug),
      name,
      packId: asNonEmptyString(body.packId) ?? 'ctf',
      isDefault: Boolean(body.isDefault),
      config: configObj,
    });
    sendJson(res, 201, {
      project: {
        ...project,
        description:
          typeof project.config.description === 'string'
            ? project.config.description
            : undefined,
      },
    });
    return true;
  }

  const projectDefaultMatch = /^\/api\/v1\/projects\/([^/]+)\/default$/.exec(pathname);
  if (projectDefaultMatch && method === 'POST') {
    auth.requireWritable(authCtx);
    const project = engine.setDefaultProject(decodeURIComponent(projectDefaultMatch[1]!));
    sendJson(res, 200, { project });
    return true;
  }

  const projectWarboardMatch = /^\/api\/v1\/projects\/([^/]+)\/warboard$/.exec(pathname);
  if (projectWarboardMatch && method === 'GET') {
    const rawProj = decodeURIComponent(projectWarboardMatch[1]!);
    const project =
      rawProj === 'default'
        ? engine.getOrBootstrapDefaultProject()
        : engine.resolveProject(rawProj);
    const rendered = engine.formatWarBoard(project.id);
    if (url.searchParams.get('format') === 'text') {
      sendText(res, 200, rendered);
      return true;
    }
    const items = engine.workItems
      .listByProject(project.id)
      .map((item) => enrichWorkItem(engine, item));
    const sessions = engine.sessions.listByProject(project.id, false);
    const pendingApprovals = engine.control.listApprovals({
      projectId: project.id,
      status: 'PENDING_APPROVAL',
    });
    sendJson(res, 200, {
      project,
      warBoard: rendered,
      rendered,
      items,
      sessions,
      stats: {
        totalItems: items.length,
        solvedItems: items.filter((i) => i.isTerminal).length,
        activeSessions: sessions.filter((s) => s.status === 'ACTIVE').length,
        pendingApprovals: pendingApprovals.length,
      },
    });
    return true;
  }

  // --------------------------------------------------------------------------
  // WorkItems
  // --------------------------------------------------------------------------
  if (pathname === '/api/v1/items' && method === 'GET') {
    const projectRef = url.searchParams.get('projectId') || url.searchParams.get('project');
    const project = engine.resolveProject(projectRef);
    const items = engine.workItems
      .listByProject(project.id)
      .map((item) => enrichWorkItem(engine, item));
    sendJson(res, 200, { project, items });
    return true;
  }

  if (pathname === '/api/v1/items/ensure' && method === 'POST') {
    auth.requireWritable(authCtx);
    const body = await readJsonBody<Record<string, unknown>>(req);
    const title = asNonEmptyString(body.title);
    if (!title) throw new ValidationError('title is required');

    const result = engine.ensureWorkItem({
      project: asNonEmptyString(body.project) ?? asNonEmptyString(body.projectId),
      title,
      category: asNonEmptyString(body.category),
      description: typeof body.description === 'string' ? body.description : undefined,
      attachmentNames:
        (body.attachmentNames as string[] | string | undefined) ??
        (body.attachment_names as string[] | string | undefined),
      attachmentHashes:
        (body.attachmentHashes as string[] | string | undefined) ??
        (body.attachment_hashes as string[] | string | undefined),
      endpoint: asNonEmptyString(body.endpoint),
      endpoints: body.endpoints as string[] | string | undefined,
      aliases: body.aliases as string[] | string | undefined,
      metadata:
        body.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata)
          ? (body.metadata as Record<string, unknown>)
          : undefined,
      sessionId: asNonEmptyString(body.sessionId) ?? asNonEmptyString(body.session_id),
      memberId: authCtx.member.id,
    });

    sendJson(res, result.action === 'CREATED' ? 201 : 200, {
      ...result,
      item: enrichWorkItem(engine, result.item),
    });
    return true;
  }

  const itemExportMatch = /^\/api\/v1\/items\/([^/]+)\/export$/.exec(pathname);
  if (itemExportMatch && method === 'GET') {
    const item = resolveItemByIdOrSlug(
      itemExportMatch[1]!,
      url.searchParams.get('projectId') || url.searchParams.get('project'),
    );
    const includeUnverified = parseBoolParam(url.searchParams.get('includeUnverified'));
    const bundle = engine.exportWorkItem(item.id, {
      includeUnverifiedScripts: includeUnverified,
    });
    const format = (url.searchParams.get('format') || 'json').toLowerCase();
    if (format === 'markdown' || format === 'md') {
      const combined = [
        `# AgentSwarm Sanitized Bundle: ${bundle.itemSlug}`,
        '',
        `- Pack: \`${bundle.packId}\``,
        `- Exported At: \`${bundle.exportedAt}\``,
        `- Sanitized: \`${bundle.sanitized}\` (redactions: ${bundle.redactionCount})`,
        '',
        ...bundle.files.flatMap((f) => [
          `---`,
          '',
          `## File: \`${f.path}\``,
          '',
          f.path.endsWith('.md')
            ? f.content
            : `\`\`\`\n${f.content}\n\`\`\``,
          '',
        ]),
      ].join('\n');
      const safeSlug = bundle.itemSlug.replace(/[^a-zA-Z0-9._-]/g, '_');
      sendText(res, 200, combined, 'text/markdown; charset=utf-8', {
        'Content-Disposition': `attachment; filename="${safeSlug}-bundle.md"`,
      });
      return true;
    }
    sendJson(res, 200, bundle);
    return true;
  }

  const itemTerminalMatch = /^\/api\/v1\/items\/([^/]+)\/terminal$/.exec(pathname);
  if (itemTerminalMatch && method === 'POST') {
    auth.requireWritable(authCtx);
    const item = resolveItemByIdOrSlug(itemTerminalMatch[1]!);
    const project = engine.projects.getById(item.projectId)!;
    const body = await readJsonBody<{
      status?: unknown;
      reason?: unknown;
      summary?: unknown;
      verifiedFlag?: unknown;
      flag?: unknown;
      sessionId?: unknown;
    }>(req);

    const status = asNonEmptyString(body.status);
    const reason =
      asNonEmptyString(body.reason) ??
      asNonEmptyString(body.summary) ??
      `Marked terminal by ${authCtx.member.name}`;
    const verifiedFlag = asNonEmptyString(body.verifiedFlag) ?? asNonEmptyString(body.flag);

    if (project.packId === 'ctf' && (!status || status === 'SOLVED')) {
      const result = markChallengeSolved(engine, {
        itemId: item.id,
        memberId: authCtx.member.id,
        actorLabel: authCtx.member.name,
        flag: verifiedFlag,
        reason,
      });
      sendJson(res, 200, {
        ...result,
        item: enrichWorkItem(engine, result.item),
      });
      return true;
    }

    const result = engine.markWorkItemTerminal(item.id, {
      status,
      sessionId: asNonEmptyString(body.sessionId) ?? null,
      memberId: authCtx.member.id,
      actorLabel: authCtx.member.name,
      reason,
      metadata: verifiedFlag ? { verifiedFlag } : undefined,
    });
    sendJson(res, 200, {
      ...result,
      item: enrichWorkItem(engine, result.item),
    });
    return true;
  }

  const itemPauseMatch = /^\/api\/v1\/items\/([^/]+)\/pause$/.exec(pathname);
  if (itemPauseMatch && method === 'POST') {
    auth.requireWritable(authCtx);
    const item = resolveItemByIdOrSlug(itemPauseMatch[1]!);
    const body = await readJsonBody<{ paused?: unknown; reason?: unknown }>(req);
    const paused = typeof body.paused === 'boolean' ? body.paused : item.status !== 'PAUSED';
    const reason = asNonEmptyString(body.reason);

    const updated = engine.setWorkItemPaused(item.id, paused, authCtx.member.name);

    if (paused) {
      engine.issueDirective({
        projectId: updated.projectId,
        itemId: updated.id,
        targetSessionId: null,
        kind: 'PAUSE',
        reason: reason ?? `Paused by ${authCtx.member.name}`,
        issuedBy: authCtx.member.name,
      });
    } else {
      // Ack active item-level PAUSE directives when operator resumes the WorkItem
      const activePauseDirectives = engine.control
        .listDirectives({ projectId: updated.projectId, itemId: updated.id })
        .filter(
          (d) =>
            d.kind === 'PAUSE' &&
            (d.status === 'PENDING' || d.status === 'DELIVERED') &&
            d.targetSessionId === null,
        );
      for (const d of activePauseDirectives) {
        engine.control.ackDirective(d.id);
      }
    }

    const envelope = engine.buildEnvelopeForContext({
      projectId: updated.projectId,
      itemId: updated.id,
    });
    sendJson(res, 200, { item: enrichWorkItem(engine, updated), paused, envelope });
    return true;
  }

  const itemArtifactsMatch = /^\/api\/v1\/items\/([^/]+)\/artifacts$/.exec(pathname);
  if (itemArtifactsMatch && method === 'GET') {
    const item = resolveItemByIdOrSlug(itemArtifactsMatch[1]!);
    const artifacts = engine.stele.listArtifactsForItem(item.id);
    sendJson(res, 200, { artifacts });
    return true;
  }

  if (itemArtifactsMatch && method === 'POST') {
    auth.requireWritable(authCtx);
    const item = resolveItemByIdOrSlug(itemArtifactsMatch[1]!);
    const body = await readJsonBody<{
      kind?: unknown;
      filename?: unknown;
      contentText?: unknown;
      content_text?: unknown;
      contentBase64?: unknown;
      content_base64?: unknown;
      mimeType?: unknown;
      reproCmd?: unknown;
      repro_cmd?: unknown;
      sessionId?: unknown;
      verified?: unknown;
    }>(req, deps.maxUploadBytes);

    const filename = asNonEmptyString(body.filename);
    if (!filename) throw new ValidationError('filename is required');

    const b64 = asNonEmptyString(body.contentBase64) ?? asNonEmptyString(body.content_base64);
    const txt =
      typeof body.contentText === 'string'
        ? body.contentText
        : typeof body.content_text === 'string'
          ? body.content_text
          : undefined;

    if (b64 === undefined && txt === undefined) {
      throw new ValidationError('contentText or contentBase64 is required');
    }

    const content: Buffer | string = b64 !== undefined ? Buffer.from(b64, 'base64') : txt!;
    const result = engine.uploadArtifact({
      itemId: item.id,
      sessionId: asNonEmptyString(body.sessionId) ?? null,
      memberId: authCtx.member.id,
      authorName: authCtx.member.name,
      kind: normalizeArtifactKind(body.kind),
      filename,
      content,
      mimeType:
        asNonEmptyString(body.mimeType) ??
        (b64 !== undefined ? 'application/octet-stream' : 'text/plain; charset=utf-8'),
      reproCmd: asNonEmptyString(body.reproCmd) ?? asNonEmptyString(body.repro_cmd) ?? null,
      verified: Boolean(body.verified),
    });

    const downloadUrl = auth.signArtifactDownloadUrl(baseUrl, result.artifact.id);
    sendJson(res, 201, {
      artifact: result.artifact,
      downloadUrl,
      envelope: result.envelope,
    });
    return true;
  }

  const itemDetailMatch = /^\/api\/v1\/items\/([^/]+)$/.exec(pathname);
  if (itemDetailMatch && method === 'GET') {
    const item = resolveItemByIdOrSlug(
      itemDetailMatch[1]!,
      url.searchParams.get('projectId') || url.searchParams.get('project'),
    );
    const project = engine.projects.getById(item.projectId)!;
    const caseFile = engine.buildCaseFile(item.id, { sinceSeq: 0 });
    const claims = engine.claims.listClaimsForItem(item.id, false);
    const resourceLeases = engine.claims.listResourceLeasesForItem(item.id, true);
    const findings = engine.stele.listFindingsForItem(item.id);
    const deadEnds = engine.stele.listDeadEndsForItem(item.id);
    const artifacts = engine.stele.listArtifactsForItem(item.id);
    const board = engine.board.list({ projectId: item.projectId, itemId: item.id, limit: 200 });
    const sessions = engine.sessions.listByItem(item.id, false);
    const approvals = engine.control.listApprovals({ itemId: item.id });
    const flagSubmissions = getFlatFlagSubmissions(engine, item.id);
    const envelope = engine.buildEnvelopeForContext({
      projectId: item.projectId,
      itemId: item.id,
    });

    sendJson(res, 200, {
      item: enrichWorkItem(engine, item),
      project,
      caseFile,
      claims,
      resourceLeases,
      findings,
      deadEnds,
      artifacts,
      board,
      sessions,
      approvals,
      flagSubmissions,
      envelope,
    });
    return true;
  }

  if (itemDetailMatch && method === 'PATCH') {
    auth.requireWritable(authCtx);
    const item = resolveItemByIdOrSlug(
      itemDetailMatch[1]!,
      url.searchParams.get('projectId') || url.searchParams.get('project'),
    );
    const project = engine.projects.getById(item.projectId)!;
    const pack = engine.packs.getOrGeneric(project.packId);
    const body = await readJsonBody<{
      title?: unknown;
      category?: unknown;
      description?: unknown;
      endpoints?: unknown;
      aliases?: unknown;
      metadata?: unknown;
    }>(req);

    if (body.metadata !== undefined && (typeof body.metadata !== 'object' || body.metadata === null || Array.isArray(body.metadata))) {
      throw new ValidationError('metadata must be a JSON object');
    }

    const nextTitle =
      body.title !== undefined ? asNonEmptyString(body.title) : undefined;
    if (body.title !== undefined && !nextTitle) {
      throw new ValidationError('title cannot be empty');
    }
    const nextCategory =
      body.category !== undefined ? asNonEmptyString(body.category)?.toLowerCase() : undefined;
    if (body.category !== undefined && !nextCategory) {
      throw new ValidationError('category cannot be empty');
    }
    const nextDescription =
      typeof body.description === 'string' ? body.description : undefined;

    let nextEndpoints: string[] | undefined;
    if (body.endpoints !== undefined) {
      if (typeof body.endpoints === 'string' || Array.isArray(body.endpoints)) {
        const rawList = parseCsvOrArray(
          Array.isArray(body.endpoints)
            ? body.endpoints.map((v) => String(v))
            : body.endpoints,
        );
        nextEndpoints = [...new Set(rawList.map(normalizeEndpoint).filter(Boolean))];
      } else {
        throw new ValidationError('endpoints must be a string or array of strings');
      }
    }

    let nextAliases: string[] | undefined;
    if (body.aliases !== undefined) {
      if (typeof body.aliases === 'string' || Array.isArray(body.aliases)) {
        nextAliases = parseCsvOrArray(
          Array.isArray(body.aliases)
            ? body.aliases.map((v) => String(v))
            : body.aliases,
        );
      } else {
        throw new ValidationError('aliases must be a string or array of strings');
      }
    }

    let nextMetadata: Record<string, unknown> | undefined;
    if (body.metadata !== undefined || nextCategory !== undefined) {
      const merged = {
        ...item.metadata,
        ...(body.metadata ? (body.metadata as Record<string, unknown>) : {}),
        ...(nextCategory ? { category: nextCategory } : {}),
      };
      const validation = pack.validateItemMetadata(merged, project.config);
      if (!validation.valid) {
        throw new ValidationError(
          `Pack "${pack.id}" rejected WorkItem metadata: ${validation.errors.join('; ')}`,
        );
      }
      nextMetadata = validation.normalized;
    }

    const updated = engine.workItems.updateFields(item.id, {
      title: nextTitle,
      category: nextCategory,
      description: nextDescription,
      endpoints: nextEndpoints,
      aliases: nextAliases,
      metadata: nextMetadata,
    });

    engine.eventBus.emit(
      'item_updated',
      { item: updated },
      { projectId: project.id, itemId: updated.id },
    );

    sendJson(res, 200, { item: enrichWorkItem(engine, updated) });
    return true;
  }

  // --------------------------------------------------------------------------
  // Board (Live Feed & Human Composer)
  // --------------------------------------------------------------------------
  if (pathname === '/api/v1/board' && method === 'GET') {
    const project = engine.resolveProject(
      url.searchParams.get('projectId') || url.searchParams.get('project'),
    );
    const rawItemId = url.searchParams.get('itemId') || url.searchParams.get('item');
    const itemId = rawItemId ? resolveItemByIdOrSlug(rawItemId, project.id).id : undefined;
    const channel = url.searchParams.get('channel') || undefined;
    const kind = (url.searchParams.get('kind') as BoardEventKind | null) || undefined;
    const sinceSeq =
      parseIntParam(url.searchParams.get('sinceSeq')) ??
      parseIntParam(url.searchParams.get('since_seq')) ??
      0;
    const limit = parseIntParam(url.searchParams.get('limit')) ?? 100;

    const events = engine.board.list({
      projectId: project.id,
      itemId,
      channel,
      kind,
      sinceSeq,
      limit,
    });
    const latestSeq = engine.board.getLatestSeq(project.id);
    sendJson(res, 200, { project, events, latestSeq });
    return true;
  }

  if (pathname === '/api/v1/board' && method === 'POST') {
    auth.requireWritable(authCtx);
    const body = await readJsonBody<{
      projectId?: unknown;
      project?: unknown;
      itemId?: unknown;
      item_id?: unknown;
      channel?: unknown;
      kind?: unknown;
      text?: unknown;
      body?: unknown;
      requestId?: unknown;
      request_id?: unknown;
      sessionId?: unknown;
      session_id?: unknown;
    }>(req);

    const text = asNonEmptyString(body.text) ?? asNonEmptyString(body.body);
    if (!text) throw new ValidationError('text is required');

    const rawItem = asNonEmptyString(body.itemId) ?? asNonEmptyString(body.item_id);
    const projectRef = asNonEmptyString(body.projectId) ?? asNonEmptyString(body.project);

    let item: WorkItem | null = null;
    if (rawItem) {
      item = resolveItemByIdOrSlug(rawItem, projectRef);
    }
    const project = item
      ? engine.projects.getById(item.projectId)!
      : engine.resolveProject(projectRef);

    const result = engine.postBoardMessage({
      projectId: project.id,
      itemId: item?.id ?? null,
      channel: asNonEmptyString(body.channel) ?? 'main',
      kind: (asNonEmptyString(body.kind) as BoardEventKind | undefined) ?? 'MESSAGE',
      sessionId: asNonEmptyString(body.sessionId) ?? asNonEmptyString(body.session_id) ?? null,
      memberId: authCtx.member.id,
      authorName: authCtx.member.name,
      body: text,
      requestId: asNonEmptyString(body.requestId) ?? asNonEmptyString(body.request_id) ?? null,
    });

    sendJson(res, 201, result);
    return true;
  }

  // --------------------------------------------------------------------------
  // Sessions
  // --------------------------------------------------------------------------
  if (pathname === '/api/v1/sessions' && method === 'GET') {
    const activeOnly = parseBoolParam(url.searchParams.get('activeOnly'));
    const rawItemId = url.searchParams.get('itemId');
    if (rawItemId && rawItemId.trim()) {
      const item = resolveItemByIdOrSlug(rawItemId);
      const sessions = engine.sessions.listByItem(item.id, activeOnly);
      sendJson(res, 200, { sessions });
      return true;
    }
    const projectRef = url.searchParams.get('projectId') || url.searchParams.get('project');
    const sessions = engine.listSessions(projectRef ?? undefined, activeOnly);
    sendJson(res, 200, { sessions });
    return true;
  }

  if (pathname === '/api/v1/sessions/register' && method === 'POST') {
    auth.requireWritable(authCtx);
    const body = await readJsonBody<{
      id?: unknown;
      projectId?: unknown;
      project?: unknown;
      itemId?: unknown;
      item_id?: unknown;
      host?: unknown;
      os?: unknown;
      harness?: unknown;
      model?: unknown;
      reliabilityTier?: unknown;
      tier?: unknown;
      role?: unknown;
      capabilities?: unknown;
      maxSteps?: unknown;
      max_steps?: unknown;
      maxDurationSec?: unknown;
      max_duration_sec?: unknown;
    }>(req);

    const project = engine.resolveProject(
      asNonEmptyString(body.projectId) ?? asNonEmptyString(body.project),
    );
    const rawItem = asNonEmptyString(body.itemId) ?? asNonEmptyString(body.item_id);
    const item = rawItem ? resolveItemByIdOrSlug(rawItem, project.id) : null;

    const tierRaw = asNonEmptyString(body.reliabilityTier) ?? asNonEmptyString(body.tier);
    const reliabilityTier: ReliabilityTier | undefined =
      tierRaw === 'high' || tierRaw === 'standard' || tierRaw === 'lottery'
        ? tierRaw
        : undefined;

    const roleRaw = asNonEmptyString(body.role);
    const role: SessionRole | undefined =
      roleRaw === 'solver' || roleRaw === 'verifier' || roleRaw === 'distiller' || roleRaw === 'advisor'
        ? roleRaw
        : undefined;

    const headerCaps =
      typeof req.headers['x-swarm-capabilities'] === 'string'
        ? req.headers['x-swarm-capabilities']
        : undefined;
    const rawCaps =
      Array.isArray(body.capabilities)
        ? body.capabilities.map((c) => String(c))
        : typeof body.capabilities === 'string'
          ? body.capabilities
          : headerCaps;

    const maxStepsRaw = body.maxSteps ?? body.max_steps;
    const maxDurRaw = body.maxDurationSec ?? body.max_duration_sec;

    const session = engine.registerSession({
      id: asNonEmptyString(body.id),
      memberId: authCtx.member.id,
      projectId: project.id,
      itemId: item?.id ?? null,
      host: asNonEmptyString(body.host),
      os: asNonEmptyString(body.os),
      harness: asNonEmptyString(body.harness),
      model: asNonEmptyString(body.model),
      reliabilityTier,
      role,
      capabilities: rawCaps,
      maxSteps: typeof maxStepsRaw === 'number' && Number.isFinite(maxStepsRaw) ? maxStepsRaw : null,
      maxDurationSec: typeof maxDurRaw === 'number' && Number.isFinite(maxDurRaw) ? maxDurRaw : null,
    });

    sendJson(res, 201, { session });
    return true;
  }

  const sessionHbMatch = /^\/api\/v1\/sessions\/([^/]+)\/heartbeat$/.exec(pathname);
  if (sessionHbMatch && method === 'POST') {
    auth.requireWritable(authCtx);
    const sessionId = decodeURIComponent(sessionHbMatch[1]!);
    const body = await readJsonBody<{
      incrementSteps?: unknown;
      projectId?: unknown;
      itemId?: unknown;
      lastSeenSeq?: unknown;
    }>(req);

    const hb = engine.heartbeatSession(sessionId, {
      incrementSteps: typeof body.incrementSteps === 'number' ? body.incrementSteps : 0,
      projectId: asNonEmptyString(body.projectId),
      itemId: asNonEmptyString(body.itemId),
      lastSeenSeq: typeof body.lastSeenSeq === 'number' ? body.lastSeenSeq : undefined,
    });

    const projectId = hb.session.projectId ?? engine.getOrBootstrapDefaultProject().id;
    const envelope = engine.buildEnvelopeForContext({
      projectId,
      itemId: hb.session.itemId,
      sessionId: hb.session.id,
    });

    sendJson(res, 200, { ...hb, envelope });
    return true;
  }

  const sessionStopMatch = /^\/api\/v1\/sessions\/([^/]+)\/stop$/.exec(pathname);
  if (sessionStopMatch && method === 'POST') {
    auth.requireWritable(authCtx);
    const sessionId = decodeURIComponent(sessionStopMatch[1]!);
    const body = await readJsonBody<{ reason?: unknown }>(req);
    const reason = asNonEmptyString(body.reason) ?? `Stopped by ${authCtx.member.name}`;
    const session = engine.stopSession(sessionId, reason);
    sendJson(res, 200, { session });
    return true;
  }

  // --------------------------------------------------------------------------
  // Directives
  // --------------------------------------------------------------------------
  if (pathname === '/api/v1/directives' && method === 'GET') {
    const projectRef = url.searchParams.get('projectId') || url.searchParams.get('project');
    const project = projectRef ? engine.resolveProject(projectRef) : null;
    const directives = engine.control.listDirectives({
      projectId: project?.id,
      itemId: url.searchParams.get('itemId') || undefined,
      targetSessionId:
        url.searchParams.get('sessionId') || url.searchParams.get('targetSessionId') || undefined,
    });
    sendJson(res, 200, { directives });
    return true;
  }

  if (pathname === '/api/v1/directives' && method === 'POST') {
    auth.requireWritable(authCtx);
    const body = await readJsonBody<{
      projectId?: unknown;
      project?: unknown;
      itemId?: unknown;
      item_id?: unknown;
      targetSessionId?: unknown;
      sessionId?: unknown;
      session_id?: unknown;
      kind?: unknown;
      reason?: unknown;
      message?: unknown;
      metadata?: unknown;
    }>(req);

    const kindRaw = asNonEmptyString(body.kind)?.toUpperCase();
    if (!kindRaw || !VALID_DIRECTIVE_KINDS.has(kindRaw as DirectiveKind)) {
      throw new ValidationError(
        `Invalid directive kind "${String(body.kind)}". Allowed: ${[...VALID_DIRECTIVE_KINDS].join(', ')}`,
      );
    }

    const rawItem = asNonEmptyString(body.itemId) ?? asNonEmptyString(body.item_id);
    const projectRef = asNonEmptyString(body.projectId) ?? asNonEmptyString(body.project);
    const item = rawItem ? resolveItemByIdOrSlug(rawItem, projectRef) : null;
    const project = item
      ? engine.projects.getById(item.projectId)!
      : engine.resolveProject(projectRef);

    const targetSessionId =
      asNonEmptyString(body.targetSessionId) ??
      asNonEmptyString(body.sessionId) ??
      asNonEmptyString(body.session_id) ??
      null;
    const reason =
      asNonEmptyString(body.reason) ?? asNonEmptyString(body.message) ?? '';

    const directive = engine.issueDirective({
      projectId: project.id,
      itemId: item?.id ?? null,
      targetSessionId,
      kind: kindRaw as DirectiveKind,
      reason,
      issuedBy: authCtx.member.name,
      metadata:
        body.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata)
          ? (body.metadata as Record<string, unknown>)
          : undefined,
    });

    // Also record on the board feed so teammates and web dashboard see the directive timeline
    engine.postBoardMessage({
      projectId: project.id,
      itemId: item?.id ?? null,
      channel: 'main',
      kind: 'DIRECTIVE',
      memberId: authCtx.member.id,
      authorName: authCtx.member.name,
      body: `[DIRECTIVE:${directive.kind}]${targetSessionId ? ` -> session ${targetSessionId}` : ''}${reason ? `: ${reason}` : ''}`,
      metadata: { directiveId: directive.id, targetSessionId, directiveKind: directive.kind },
    });

    sendJson(res, 201, { directive });
    return true;
  }

  // --------------------------------------------------------------------------
  // Approvals (Needs-You Inbox)
  // --------------------------------------------------------------------------
  if (pathname === '/api/v1/approvals' && method === 'GET') {
    const projectRef = url.searchParams.get('projectId') || url.searchParams.get('project');
    const project = projectRef ? engine.resolveProject(projectRef) : null;
    const status = normalizeApprovalStatus(url.searchParams.get('status'));
    const rawItemId = url.searchParams.get('itemId');
    const itemId = rawItemId ? resolveItemByIdOrSlug(rawItemId, project?.id).id : undefined;

    const approvals = engine.listApprovalTickets({
      projectId: project?.id,
      itemId,
      status,
    });
    const pendingCount = approvals.filter((a) => a.status === 'PENDING_APPROVAL').length;
    sendJson(res, 200, { approvals, pendingCount });
    return true;
  }

  const approvalResolveMatch = /^\/api\/v1\/approvals\/([^/]+)\/resolve$/.exec(pathname);
  if (approvalResolveMatch && method === 'POST') {
    auth.requireWritable(authCtx);
    const ticketId = decodeURIComponent(approvalResolveMatch[1]!);
    const body = await readJsonBody<{
      decision?: unknown;
      note?: unknown;
      resolutionNote?: unknown;
    }>(req);

    const decision = asNonEmptyString(body.decision)?.toUpperCase();
    if (decision !== 'APPROVED' && decision !== 'REJECTED') {
      throw new ValidationError('decision must be APPROVED or REJECTED');
    }

    const result = engine.resolveApprovalTicket(ticketId, {
      decision,
      resolvedByMemberId: authCtx.member.id,
      resolutionNote: asNonEmptyString(body.resolutionNote) ?? asNonEmptyString(body.note) ?? null,
    });
    sendJson(res, 200, result);
    return true;
  }

  // --------------------------------------------------------------------------
  // Knowledge Base (`/api/v1/kb`)
  // --------------------------------------------------------------------------
  if (pathname === '/api/v1/kb/export-skills' && method === 'GET') {
    const scopeParam = url.searchParams.get('scope') as MemoryScope | 'all' | null;
    const projectRef = url.searchParams.get('projectId') || url.searchParams.get('project');
    const project = projectRef ? engine.resolveProject(projectRef) : null;
    const markdown = engine.kb.exportSkillsMarkdown({
      name: url.searchParams.get('name') || undefined,
      description: url.searchParams.get('description') || undefined,
      scope: scopeParam || 'team',
      projectId: project?.id,
      category: url.searchParams.get('category') || undefined,
    });

    if (url.searchParams.get('format') === 'json') {
      sendJson(res, 200, { filename: 'SKILL.md', content: markdown, markdown });
      return true;
    }
    sendText(res, 200, markdown, 'text/markdown; charset=utf-8', {
      'Content-Disposition': 'attachment; filename="SKILL.md"',
    });
    return true;
  }

  if (pathname === '/api/v1/kb' && method === 'GET') {
    const q = url.searchParams.get('q')?.trim() || '';
    const category = url.searchParams.get('category')?.trim() || undefined;
    const scopeRaw = url.searchParams.get('scope')?.trim() || undefined;
    const scope = (scopeRaw || 'all') as MemoryScope | 'all';
    const projectRef = url.searchParams.get('projectId') || url.searchParams.get('project');
    const project = projectRef ? engine.resolveProject(projectRef) : null;
    const includeQuarantined =
      parseBoolParam(url.searchParams.get('includeQuarantined')) ||
      parseBoolParam(url.searchParams.get('includeInactive'));
    const statusParam = url.searchParams.get('status');
    const explicitStatus = statusParam ? normalizeMemoryStatus(statusParam) : undefined;
    const limit = parseIntParam(url.searchParams.get('limit')) ?? 50;

    if (q) {
      const searchRes = engine.kb.search({
        query: q,
        category,
        scope,
        projectId: project?.id,
        limit: Math.min(20, limit),
        maxTokens: 2000,
        includeInactive: includeQuarantined || Boolean(explicitStatus),
      });
      const items: MemoryItem[] = [];
      for (const hit of searchRes.hits) {
        const full = engine.kb.getById(hit.id);
        if (!full) continue;
        if (explicitStatus && full.status !== explicitStatus) continue;
        if (!includeQuarantined && !explicitStatus && full.status === 'QUARANTINED') continue;
        items.push(full);
      }
      sendJson(res, 200, {
        query: q,
        items,
        hits: searchRes.hits,
        rendered: searchRes.rendered,
      });
      return true;
    }

    let items = engine.kb.list({
      scope,
      status: explicitStatus,
      category,
      projectId: project?.id,
      limit,
    });
    if (!includeQuarantined && !explicitStatus) {
      items = items.filter((item) => item.status !== 'QUARANTINED');
    }
    sendJson(res, 200, { items });
    return true;
  }

  if (pathname === '/api/v1/kb' && method === 'POST') {
    auth.requireWritable(authCtx);
    const body = await readJsonBody<Record<string, unknown>>(req);
    const action = (asNonEmptyString(body.action) ?? 'PROPOSE').toUpperCase();
    if (action !== 'PROPOSE' && action !== 'PATCH' && action !== 'VOTE') {
      throw new ValidationError('action must be PROPOSE, PATCH, or VOTE');
    }

    const result = engine.kb.propose({
      action,
      scope: asNonEmptyString(body.scope) as MemoryScope | undefined,
      projectId: asNonEmptyString(body.projectId) ?? null,
      sourceItemId: asNonEmptyString(body.sourceItemId) ?? asNonEmptyString(body.source_item_id) ?? null,
      kind: asNonEmptyString(body.kind) as MemoryKind | undefined,
      category: asNonEmptyString(body.category),
      title: asNonEmptyString(body.title),
      summary: asNonEmptyString(body.summary),
      detailDoc:
        typeof body.detailDoc === 'string'
          ? body.detailDoc
          : typeof body.detail_doc === 'string'
            ? body.detail_doc
            : undefined,
      tags: body.tags as string[] | string | undefined,
      rationale: asNonEmptyString(body.rationale),
      targetKbId: asNonEmptyString(body.targetKbId) ?? asNonEmptyString(body.target_kb_id),
      vote: asNonEmptyString(body.vote) as MemoryVoteType | undefined,
      voterKey: authCtx.member.id,
      authorMemberId: authCtx.member.id,
      authorName: authCtx.member.name,
      forceActivate: Boolean(body.forceActivate) && authCtx.member.role === 'admin',
    });

    sendJson(res, action === 'PROPOSE' ? 201 : 200, result);
    return true;
  }

  const kbDeltasMatch = /^\/api\/v1\/kb\/([^/]+)\/deltas$/.exec(pathname);
  if (kbDeltasMatch && method === 'GET') {
    const kbId = decodeURIComponent(kbDeltasMatch[1]!);
    const item = engine.kb.getById(kbId);
    if (!item) throw new NotFoundError(`MemoryItem not found: ${kbId}`);
    const deltas = engine.kb.listDeltas(kbId);
    sendJson(res, 200, { item, deltas });
    return true;
  }

  const kbRollbackMatch = /^\/api\/v1\/kb\/([^/]+)\/rollback$/.exec(pathname);
  if (kbRollbackMatch && method === 'POST') {
    auth.requireWritable(authCtx);
    const kbId = decodeURIComponent(kbRollbackMatch[1]!);
    const body = await readJsonBody<{
      targetRevision?: unknown;
      revision?: unknown;
      rationale?: unknown;
    }>(req);
    const revRaw = body.targetRevision ?? body.revision;
    const targetRevision = typeof revRaw === 'number' ? revRaw : Number(revRaw);
    if (!Number.isInteger(targetRevision) || targetRevision < 1) {
      throw new ValidationError('targetRevision must be a positive integer');
    }
    const result = engine.kb.rollback(
      kbId,
      targetRevision,
      authCtx.member.name,
      asNonEmptyString(body.rationale),
    );
    sendJson(res, 200, result);
    return true;
  }

  const kbStatusMatch = /^\/api\/v1\/kb\/([^/]+)\/status$/.exec(pathname);
  if (kbStatusMatch && method === 'POST') {
    auth.requireWritable(authCtx);
    const kbId = decodeURIComponent(kbStatusMatch[1]!);
    const body = await readJsonBody<{
      status?: unknown;
      rationale?: unknown;
      scope?: unknown;
    }>(req);
    const status = normalizeMemoryStatus(body.status);
    const scopeRaw = asNonEmptyString(body.scope);
    const promoteScope: MemoryScope | undefined =
      scopeRaw === 'work_item' || scopeRaw === 'project' || scopeRaw === 'team'
        ? scopeRaw
        : undefined;
    const result = engine.kb.setStatus(
      kbId,
      status,
      authCtx.member.name,
      asNonEmptyString(body.rationale) ?? `Status changed to ${status} by ${authCtx.member.name}`,
      promoteScope,
    );
    sendJson(res, 200, result);
    return true;
  }

  const kbDetailMatch = /^\/api\/v1\/kb\/([^/]+)$/.exec(pathname);
  if (kbDetailMatch && method === 'GET') {
    const kbId = decodeURIComponent(kbDetailMatch[1]!);
    const detail = engine.kb.get(kbId);
    const deltas = engine.kb.listDeltas(kbId);
    sendJson(res, 200, { ...detail, deltas });
    return true;
  }

  sendJson(res, 404, {
    error: 'NOT_FOUND',
    message: `API endpoint not found: ${method} ${pathname}`,
  });
  return true;
}
