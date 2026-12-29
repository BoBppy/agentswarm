import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  ListToolsRequestSchema,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import { z, type ZodTypeAny } from 'zod';
import {
  estimateTokens,
  ForbiddenError,
  NotFoundError,
  parseCsvOrArray,
  truncateToTokens,
  ValidationError,
  type ClaimOutcome,
  type EnvelopeHeader,
  type Member,
  type MemoryKind,
  type MemoryScope,
  type MemoryVoteType,
  type Project,
  type ReliabilityTier,
  type Session,
  type SessionRole,
  type SwarmEngine,
  type SwarmEvent,
  type WorkItem,
} from '@agentswarm/core';
import {
  acquireTargetLease,
  type CtfFlagSubmitResult,
  type DevRequestReviewResult,
} from '@agentswarm/packs';
import type { AuthService } from '../auth.js';
import { normalizeArtifactKind } from '../routes/api.js';
import {
  clampPollWaitSec,
  formatMcpToolError,
  SWARM_POLL_MAX_TOKENS,
  SWARM_POLL_PROGRESS_INTERVAL_MS,
  textToolResult,
  WORK_ARTIFACT_LIST_MAX_ITEMS,
} from './compat.js';

export type McpProfile = 'lean' | 'full';

export interface McpClientIdentity {
  harness?: string;
  model?: string;
  tier?: ReliabilityTier;
  role?: SessionRole;
  host?: string;
  os?: string;
  capabilities?: string[];
}

export interface McpToolRuntimeContext {
  engine: SwarmEngine;
  auth: AuthService;
  member: Member;
  baseUrl: string;
  shutdownSignal: AbortSignal;
  profile?: McpProfile;
  projectHint?: string;
  clientIdentity?: McpClientIdentity;
}

interface ProgressExtra {
  signal?: AbortSignal;
  _meta?: { progressToken?: string | number };
  sendNotification?: (notification: {
    method: 'notifications/progress';
    params: {
      progressToken: string | number;
      progress: number;
      total?: number;
      message?: string;
    };
  }) => Promise<void>;
}

interface CleanToolEntry {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, Record<string, unknown>>;
    required?: string[];
  };
}

const POLL_WAKE_EVENT_TYPES = new Set([
  'board_event',
  'item_created',
  'item_updated',
  'item_terminal',
  'item_solved',
  'item_paused',
  'claim_created',
  'claim_released',
  'resource_lease_changed',
  'finding_reported',
  'dead_end_reported',
  'intel_broadcast',
  'artifact_uploaded',
  'directive_issued',
  'session_stop',
  'approval_created',
  'approval_resolved',
]);

const SWARM_CALL_HELP: Record<string, string> = {
  kb_search:
    'kb_search: Search shared KB (FTS5 BM25, <=400 tok). Pass query (top-level or args_json). args_json: {query:string, category?:string, scope?:"team"|"project"|"work_item"|"all", include_candidates?:bool, limit?:1..20}',
  kb_get:
    'kb_get: Fetch L3 KB card (<=1500 tok, [UNTRUSTED ADVISORY DATA]). Pass id=<kb_id> or args_json: {kb_id:string}',
  kb_propose:
    'kb_propose: Propose/patch/vote KB card (auto-promotes when anchored to terminal item & sanitizer-clean). action="PROPOSE"|"PATCH"|"VOTE", args_json: {kind?:"PITFALL"|"ENV_FIX"|"TRICK"|"SKILL_CARD"|"PLAYBOOK"|"NOTE", category?, title?, summary?, detail_doc?, tags?, repro_cmd?, do_not_copy?, source_item_id?, target_kb_id?, vote?:"useful"|"misleading"}',
  work_artifact:
    'work_artifact: Manage item artifacts (LIST capped to newest 15). Pass id=<item_id>, action="UPLOAD"|"LIST"|"GET_URL"|"VERIFY", args_json: {item_id?, kind?:"SOLVE_SCRIPT"|"EXPLOIT"|"WRITEUP"|"LOG"|"REPRO"|"BINARY"|"PATCH"|"ATTACHMENT"|"OTHER", filename?, content_text?, content_base64?, repro_cmd?, artifact_id?}',
  swarm_poll:
    'swarm_poll: Block-wait <=25s for new events (output capped <=600 tok). Pass id=<item_id?>, args_json: {project?, item_id?, since_seq?:int, wait_sec?:0..25}',
  target_lease:
    'target_lease: Acquire/release exclusive fragile target/resource lease. action="ACQUIRE"|"RELEASE". ACQUIRE: id=<item_id>, args_json: {endpoint:string, ttl_sec?:10..3600, max_uses?:int}. RELEASE: id=<lease_id>.',
  help: 'help: Return micro-schema for a secondary op. Pass id="<op>" (kb_search|kb_get|kb_propose|work_artifact|swarm_poll|target_lease) or omit id for summary.',
};

/**
 * Converts a flat Zod parameter shape to minimal JSON Schema without Zod's
 * `$schema` or `additionalProperties: false` boilerplate.
 */
function zodShapeToCleanJsonSchema(
  shape: Record<string, ZodTypeAny>,
): CleanToolEntry['inputSchema'] {
  const properties: Record<string, Record<string, unknown>> = {};
  const required: string[] = [];

  for (const [key, rawField] of Object.entries(shape)) {
    let field: ZodTypeAny = rawField;
    let isOptional = false;
    let desc = rawField.description;

    while (field instanceof z.ZodOptional || field instanceof z.ZodDefault) {
      if (field instanceof z.ZodOptional) isOptional = true;
      const inner = field._def.innerType as ZodTypeAny;
      desc = desc ?? inner.description;
      field = inner;
    }
    desc = desc ?? field.description;

    const prop: Record<string, unknown> = {};
    if (field instanceof z.ZodString) {
      prop.type = 'string';
    } else if (field instanceof z.ZodNumber) {
      prop.type = 'number';
    } else if (field instanceof z.ZodBoolean) {
      prop.type = 'boolean';
    } else if (field instanceof z.ZodEnum) {
      prop.type = 'string';
      prop.enum = [...(field._def.values as string[])];
    } else {
      prop.type = 'string';
    }
    if (desc) {
      prop.description = desc;
    }
    properties[key] = prop;
    if (!isOptional) {
      required.push(key);
    }
  }

  return required.length > 0
    ? { type: 'object', properties, required }
    : { type: 'object', properties };
}

/**
 * Parses compact `attachments` CSV supporting filenames, `name:sha256` pairs,
 * or bare SHA-256 hex digests.
 */
function parseCompactAttachments(raw?: string): {
  attachmentNames: string[];
  attachmentHashes: string[];
} {
  const names: string[] = [];
  const hashes: string[] = [];
  for (const entry of parseCsvOrArray(raw)) {
    const pairMatch = /^(.+?):([a-f0-9]{16,64})$/i.exec(entry);
    if (pairMatch && pairMatch[1] && pairMatch[2]) {
      names.push(pairMatch[1].trim());
      hashes.push(pairMatch[2].toLowerCase());
    } else if (/^[a-f0-9]{32,64}$/i.test(entry)) {
      hashes.push(entry.toLowerCase());
    } else {
      names.push(entry);
    }
  }
  return { attachmentNames: names, attachmentHashes: hashes };
}

function parseArgsJson(raw?: string): Record<string, unknown> {
  if (!raw || !raw.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ValidationError('args_json must be a valid JSON object string');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ValidationError('args_json must decode to a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function strArg(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function numArg(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function boolArg(v: unknown): boolean | undefined {
  if (typeof v === 'boolean') return v;
  if (v === 'true' || v === '1') return true;
  if (v === 'false' || v === '0') return false;
  return undefined;
}

export function createSwarmMcpServer(ctx: McpToolRuntimeContext): McpServer {
  const {
    engine,
    auth,
    member,
    baseUrl,
    shutdownSignal,
    profile = 'lean',
    projectHint,
    clientIdentity = {},
  } = ctx;

  const mcp = new McpServer(
    {
      name: 'agentswarm',
      version: '0.2.0',
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  // Resolve active project & packId for pack-scoped tool visibility
  let activeProject: Project;
  try {
    activeProject = projectHint
      ? engine.resolveProject(projectHint)
      : engine.getOrBootstrapDefaultProject();
  } catch {
    activeProject = engine.getOrBootstrapDefaultProject();
  }
  const activePackId = activeProject.packId;

  const cleanToolsList: CleanToolEntry[] = [];

  const registerLeanTool = <TShape extends Record<string, ZodTypeAny>>(
    name: string,
    description: string,
    shape: TShape,
    handler: (
      args: z.infer<z.ZodObject<TShape>>,
      extra: unknown,
    ) => Promise<CallToolResult> | CallToolResult,
  ): void => {
    mcp.registerTool(
      name,
      {
        description,
        inputSchema: shape,
      },
      handler as never,
    );
    cleanToolsList.push({
      name,
      description,
      inputSchema: zodShapeToCleanJsonSchema(shape),
    });
  };

  const assertWritable = (): void => {
    if (member.role === 'readonly') {
      throw new ForbiddenError('Read-only token cannot invoke mutating MCP tools');
    }
  };

  const resolveItem = (rawItemRef: string, projHint?: string): WorkItem => {
    const ref = rawItemRef.trim();
    if (!ref) throw new ValidationError('item_id is required');
    const byId = engine.workItems.getById(ref);
    if (byId) return byId;
    const project = engine.resolveProject(projHint ?? projectHint);
    const bySlug = engine.workItems.getByProjectAndSlug(project.id, ref);
    if (bySlug) return bySlug;
    throw new NotFoundError(`WorkItem not found: ${ref}`);
  };

  const ensureSession = (
    opts: {
      sessionId?: string;
      projectId?: string | null;
      itemId?: string | null;
      harness?: string;
      model?: string;
      tier?: ReliabilityTier;
      role?: SessionRole;
      host?: string;
      os?: string;
      capabilities?: string[] | string;
    } = {},
  ): Session => {
    const effectiveHarness = opts.harness ?? clientIdentity.harness ?? 'mcp';
    const effectiveModel = opts.model ?? clientIdentity.model ?? 'unknown';
    const effectiveTier = opts.tier ?? clientIdentity.tier ?? 'standard';
    const effectiveRole = opts.role ?? clientIdentity.role ?? 'solver';
    const effectiveHost = opts.host ?? clientIdentity.host ?? 'remote';
    const effectiveOs = opts.os ?? clientIdentity.os ?? 'unknown';
    const effectiveCaps = opts.capabilities ?? clientIdentity.capabilities;

    if (opts.sessionId?.trim()) {
      const existing = engine.sessions.getById(opts.sessionId.trim());
      if (existing) {
        return engine.sessions.touch(existing.id, {
          projectId: opts.projectId ?? existing.projectId,
          itemId: opts.itemId ?? existing.itemId,
          capabilities: effectiveCaps,
        });
      }
      return engine.registerSession({
        id: opts.sessionId.trim(),
        memberId: member.id,
        projectId: opts.projectId ?? null,
        itemId: opts.itemId ?? null,
        harness: effectiveHarness,
        model: effectiveModel,
        reliabilityTier: effectiveTier,
        role: effectiveRole,
        host: effectiveHost,
        os: effectiveOs,
        capabilities: effectiveCaps,
      });
    }

    if (opts.itemId) {
      const activeForItem = engine.sessions
        .listByItem(opts.itemId, true)
        .find((s) => s.memberId === member.id);
      if (activeForItem) {
        return engine.sessions.touch(activeForItem.id, {
          projectId: opts.projectId ?? activeForItem.projectId,
          itemId: opts.itemId,
          capabilities: effectiveCaps,
        });
      }
    }

    return engine.registerSession({
      memberId: member.id,
      projectId: opts.projectId ?? null,
      itemId: opts.itemId ?? null,
      harness: effectiveHarness,
      model: effectiveModel,
      reliabilityTier: effectiveTier,
      role: effectiveRole,
      host: effectiveHost,
      os: effectiveOs,
      capabilities: effectiveCaps,
    });
  };

  const buildFallbackEnvelope = (
    opts: {
      projectRef?: string;
      itemRef?: string;
      sessionId?: string;
    } = {},
  ): EnvelopeHeader => {
    try {
      let item: WorkItem | null = null;
      if (opts.itemRef) {
        item = engine.workItems.getById(opts.itemRef) ?? null;
      }
      const projRef = opts.projectRef ?? projectHint;
      const project = item
        ? engine.projects.getById(item.projectId) ?? engine.getOrBootstrapDefaultProject()
        : projRef
          ? engine.projects.getByIdOrSlug(projRef) ?? engine.getOrBootstrapDefaultProject()
          : engine.getOrBootstrapDefaultProject();
      if (!item && opts.itemRef) {
        item = engine.workItems.getByProjectAndSlug(project.id, opts.itemRef);
      }
      return engine.buildEnvelopeForContext({
        projectId: project.id,
        itemId: item?.id ?? null,
        sessionId: opts.sessionId ?? null,
      });
    } catch {
      const project = engine.getOrBootstrapDefaultProject();
      return engine.buildEnvelopeForContext({ projectId: project.id });
    }
  };

  const runTool = async (
    envHint: { projectRef?: string; itemRef?: string; sessionId?: string },
    fn: () => Promise<CallToolResult> | CallToolResult,
  ): Promise<CallToolResult> => {
    try {
      return await fn();
    } catch (err) {
      return formatMcpToolError(err, buildFallbackEnvelope(envHint));
    }
  };

  // ==========================================================================
  // Shared Blocking Event Wait Helper (capped <= 25s + 5s progress heartbeats)
  // ==========================================================================
  const waitForSwarmEvent = async (opts: {
    projectId: string;
    itemId?: string;
    sinceSeq: number;
    waitSec: number;
    sessionId?: string;
    extra?: unknown;
  }): Promise<{
    wokeBy: 'immediate' | 'event' | 'timeout' | 'aborted';
    trigger?: SwarmEvent;
  }> => {
    const existingNew = engine.board.list({
      projectId: opts.projectId,
      itemId: opts.itemId,
      sinceSeq: opts.sinceSeq,
      limit: 1,
    });
    const preEnv = engine.buildEnvelopeForContext({
      projectId: opts.projectId,
      itemId: opts.itemId ?? null,
      sessionId: opts.sessionId ?? null,
    });
    if (
      existingNew.length > 0 ||
      preEnv.directive === 'STOP_IMMEDIATELY' ||
      preEnv.directive === 'DUMP_STATE_AND_STOP' ||
      preEnv.directive === 'PAUSE' ||
      opts.waitSec === 0
    ) {
      return { wokeBy: 'immediate' };
    }

    const progressExtra = opts.extra as ProgressExtra | undefined;

    return new Promise<{
      wokeBy: 'event' | 'timeout' | 'aborted';
      trigger?: SwarmEvent;
    }>((resolve) => {
      let settled = false;
      let elapsedSec = 0;

      const finish = (wokeBy: 'event' | 'timeout' | 'aborted', trigger?: SwarmEvent) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        if (progressTimer) clearInterval(progressTimer);
        unsubscribe();
        progressExtra?.signal?.removeEventListener('abort', onAbort);
        shutdownSignal.removeEventListener('abort', onAbort);
        resolve({ wokeBy, trigger });
      };

      const onAbort = () => finish('aborted');

      const unsubscribe = engine.eventBus.subscribe(
        (evt) => {
          if (!POLL_WAKE_EVENT_TYPES.has(evt.type)) return;
          finish('event', evt);
        },
        {
          projectId: opts.projectId,
          itemId: opts.itemId,
        },
      );

      const raceCheck = engine.board.list({
        projectId: opts.projectId,
        itemId: opts.itemId,
        sinceSeq: opts.sinceSeq,
        limit: 1,
      });
      if (raceCheck.length > 0) {
        finish('event');
        return;
      }

      const timeoutTimer = setTimeout(() => {
        finish('timeout');
      }, opts.waitSec * 1000);
      timeoutTimer.unref();

      let progressTimer: ReturnType<typeof setInterval> | null = null;
      const progressToken = progressExtra?._meta?.progressToken;
      if (progressToken !== undefined && progressExtra?.sendNotification) {
        progressTimer = setInterval(() => {
          elapsedSec += Math.round(SWARM_POLL_PROGRESS_INTERVAL_MS / 1000);
          if (settled) return;
          void progressExtra
            .sendNotification!({
              method: 'notifications/progress',
              params: {
                progressToken,
                progress: Math.min(elapsedSec, opts.waitSec),
                total: opts.waitSec,
                message: `Waiting for swarm events (${elapsedSec}s/${opts.waitSec}s)...`,
              },
            })
            .catch(() => {});
        }, SWARM_POLL_PROGRESS_INTERVAL_MS);
        progressTimer.unref();
      }

      if (progressExtra?.signal?.aborted || shutdownSignal.aborted) {
        onAbort();
        return;
      }
      progressExtra?.signal?.addEventListener('abort', onAbort, { once: true });
      shutdownSignal.addEventListener('abort', onAbort, { once: true });
    });
  };

  // ==========================================================================
  // Shared Operation Implementations (used by both `lean` and `full` profiles)
  // ==========================================================================

  const execEnsure = (args: {
    title?: string;
    project?: string;
    category?: string;
    description?: string;
    attachments?: string;
    attachment_names?: string;
    attachment_hashes?: string;
    endpoint?: string;
    harness?: string;
    model?: string;
    tier?: ReliabilityTier;
    role?: SessionRole;
    host?: string;
    os?: string;
    session_id?: string;
  }): CallToolResult => {
    const title = args.title?.trim();
    const effectiveProjectRef = args.project ?? projectHint;

    if (!title) {
      const project = engine.resolveProject(effectiveProjectRef);
      const session =
        member.role !== 'readonly'
          ? ensureSession({
              sessionId: args.session_id,
              projectId: project.id,
              harness: args.harness,
              model: args.model,
              tier: args.tier,
              role: args.role,
              host: args.host,
              os: args.os,
            })
          : null;
      const brief = engine.getWorkBrief({
        project: project.id,
        sessionId: session?.id,
      });
      const latestSeq = engine.board.getLatestSeq(project.id);
      const lines = [
        brief.envelope.formatted,
        '',
        `Action: OVERVIEW | latest_seq=${latestSeq}`,
        `Project: ${project.slug} (${project.id}) [pack=${project.packId}]`,
        session
          ? `Session ID: ${session.id} (role=${session.role}, tier=${session.reliabilityTier}${session.capabilities.length > 0 ? `, caps=${session.capabilities.join(',')}` : ''})`
          : '',
        '',
        brief.mode === 'WAR_BOARD' ? brief.warBoard : brief.caseFile.rendered,
      ].filter((l) => l !== '');
      return textToolResult(lines.join('\n'));
    }

    assertWritable();

    const parsedCompact = parseCompactAttachments(args.attachments);
    const attachmentNames = [
      ...parsedCompact.attachmentNames,
      ...parseCsvOrArray(args.attachment_names),
    ];
    const attachmentHashes = [
      ...parsedCompact.attachmentHashes,
      ...parseCsvOrArray(args.attachment_hashes),
    ];

    const existingSession = args.session_id?.trim()
      ? engine.sessions.getById(args.session_id.trim())
      : null;

    if (existingSession && clientIdentity.capabilities?.length) {
      engine.sessions.touch(existingSession.id, {
        capabilities: clientIdentity.capabilities,
      });
    }

    const res = engine.ensureWorkItem({
      project: effectiveProjectRef,
      title,
      category: args.category,
      description: args.description,
      attachmentNames: attachmentNames.length > 0 ? attachmentNames : undefined,
      attachmentHashes: attachmentHashes.length > 0 ? attachmentHashes : undefined,
      endpoint: args.endpoint,
      memberId: member.id,
      sessionId: existingSession?.id,
      session: existingSession
        ? undefined
        : {
            id: args.session_id?.trim() || undefined,
            memberId: member.id,
            harness: args.harness ?? clientIdentity.harness ?? 'mcp',
            model: args.model ?? clientIdentity.model ?? 'unknown',
            reliabilityTier: args.tier ?? clientIdentity.tier ?? 'standard',
            role: args.role ?? clientIdentity.role ?? 'solver',
            host: args.host ?? clientIdentity.host ?? 'remote',
            os: args.os ?? clientIdentity.os ?? 'unknown',
            capabilities: clientIdentity.capabilities,
          },
    });

    const parts: string[] = [
      res.envelope.formatted,
      '',
      `Action: ${res.action}${res.matchReason ? ` (matched by ${res.matchReason})` : ''}`,
      `Project: ${res.project.slug} (${res.project.id}) | Pack: ${res.project.packId}`,
      `Item ID: ${res.item.id} | Slug: ${res.item.slug} | Status: ${res.item.status} v${res.item.version} | seq=#${res.caseFile.latestSeq}`,
      res.session ? `Session ID: ${res.session.id}` : '',
    ].filter(Boolean);

    if (res.isTerminal) {
      parts.push(
        '',
        'TERMINAL SHORT-CIRCUIT: This item is ALREADY SOLVED/TERMINAL. Do NOT run any commands or exploits; reply with a single-line exit summary and stop immediately.',
      );
    } else {
      // suggestedKb is already folded strictly INSIDE res.caseFile.rendered (<= 1,200 tokens)!
      parts.push('', res.caseFile.rendered);
    }

    return textToolResult(parts.join('\n'));
  };

  const execBrief = (args: {
    item_id?: string;
    project?: string;
    since_seq?: number;
    delta_only?: boolean;
    session_id?: string;
  }): CallToolResult => {
    const resolvedItem = args.item_id?.trim()
      ? resolveItem(args.item_id, args.project)
      : null;
    const res = engine.getWorkBrief({
      project: resolvedItem ? resolvedItem.projectId : args.project ?? projectHint,
      itemId: resolvedItem?.id,
      sinceSeq: args.since_seq,
      deltaOnly: args.delta_only,
      sessionId: args.session_id,
    });

    if (res.mode === 'WAR_BOARD') {
      return textToolResult(`${res.envelope.formatted}\n\n${res.warBoard}`);
    }
    return textToolResult(
      `${res.envelope.formatted}\n\nItem ID: ${res.item.id} | Slug: ${res.item.slug} | seq=#${res.caseFile.latestSeq}\n\n${res.caseFile.rendered}`,
    );
  };

  const execPoll = async (
    args: {
      project?: string;
      item_id?: string;
      since_seq?: number;
      wait_sec?: number;
      session_id?: string;
    },
    extra: unknown,
  ): Promise<CallToolResult> => {
    const projHint = args.project ?? projectHint;
    const item = args.item_id?.trim() ? resolveItem(args.item_id, projHint) : null;
    const project = item
      ? engine.projects.getById(item.projectId)!
      : engine.resolveProject(projHint);
    const session = args.session_id ? engine.sessions.getById(args.session_id) : null;
    const sinceSeq = args.since_seq ?? session?.lastSeenSeq ?? 0;
    const waitSec = clampPollWaitSec(args.wait_sec);

    const waited = await waitForSwarmEvent({
      projectId: project.id,
      itemId: item?.id,
      sinceSeq,
      waitSec,
      sessionId: args.session_id,
      extra,
    });

    const events = engine.board.list({
      projectId: project.id,
      itemId: item?.id,
      sinceSeq,
      limit: 30,
    });
    const latestSeq = engine.board.getLatestSeq(project.id);
    if (args.session_id && engine.sessions.getById(args.session_id)) {
      engine.sessions.touch(args.session_id, {
        projectId: project.id,
        itemId: item?.id ?? undefined,
        lastSeenSeq: latestSeq,
      });
    }
    const envelope = engine.buildEnvelopeForContext({
      projectId: project.id,
      itemId: item?.id ?? null,
      sessionId: args.session_id ?? null,
    });

    const headerLines = [
      envelope.formatted,
      '',
      `Poll result: woke_by=${waited.wokeBy} | wait_cap=${waitSec}s | latest_seq=${latestSeq} | new_events=${events.length}`,
      waited.trigger ? `Trigger event: #${waited.trigger.eventId} (${waited.trigger.type})` : '',
    ].filter(Boolean);

    const lines = [...headerLines];
    let usedTokens = estimateTokens(lines.join('\n') + '\n');

    if (events.length > 0) {
      const sectionHdr = '\n### New Board Events';
      const hdrCost = estimateTokens(sectionHdr + '\n');
      if (usedTokens + hdrCost < SWARM_POLL_MAX_TOKENS - 20) {
        lines.push('', '### New Board Events');
        usedTokens += hdrCost;
        let omitted = 0;
        for (const ev of events) {
          const compactBody = ev.body.replace(/\s+/g, ' ').trim().slice(0, 160);
          const line = `- #${ev.seq} [${ev.channel}/${ev.kind}] ${ev.authorName}: ${compactBody}`;
          const cost = estimateTokens(line + '\n');
          if (usedTokens + cost > SWARM_POLL_MAX_TOKENS - 18) {
            omitted++;
          } else {
            lines.push(line);
            usedTokens += cost;
          }
        }
        if (omitted > 0) {
          lines.push(`- ... (+${omitted} events omitted to stay <= ${SWARM_POLL_MAX_TOKENS} tok)`);
        }
      }
    }

    const finalOut = truncateToTokens(lines.join('\n'), SWARM_POLL_MAX_TOKENS).text;
    return textToolResult(finalOut);
  };

  const execClaim = (args: {
    item_id: string;
    scope_key?: string;
    mode?: 'EXCLUSIVE' | 'RACE_LOTTERY';
    target_id?: string;
    ttl_sec?: number;
    session_id?: string;
  }): CallToolResult => {
    assertWritable();
    const scopeKey = args.scope_key?.trim();
    if (!scopeKey) throw new ValidationError('scope_key is required for CLAIM');
    const item = resolveItem(args.item_id);
    const project = engine.projects.getById(item.projectId)!;
    const session = ensureSession({
      sessionId: args.session_id,
      projectId: project.id,
      itemId: item.id,
    });

    let resourceLeaseId: string | null = null;
    if (args.target_id && args.target_id.trim()) {
      if (project.packId === 'ctf') {
        const leaseRes = acquireTargetLease(engine, {
          itemId: item.id,
          endpoint: args.target_id.trim(),
          sessionId: session.id,
          ttlSec: args.ttl_sec ?? 180,
        });
        resourceLeaseId = leaseRes.lease.id;
      } else {
        const leaseRes = engine.acquireResourceLease({
          itemId: item.id,
          resourceKey: args.target_id.trim(),
          sessionId: session.id,
          ttlSec: args.ttl_sec ?? 180,
        });
        resourceLeaseId = leaseRes.lease.id;
      }
    }

    const res = engine.acquireClaim({
      itemId: item.id,
      scopeKey,
      mode: args.mode ?? 'EXCLUSIVE',
      sessionId: session.id,
      resourceLeaseId,
      ttlSec: args.ttl_sec ?? 300,
    });

    const lines = [
      res.envelope.formatted,
      '',
      `Claimed [${res.claim.mode}] scope="${res.claim.scopeKey}"`,
      `Claim ID: ${res.claim.id} | Session ID: ${session.id} | Expires: ${res.claim.expiresAt}`,
      resourceLeaseId ? `Resource Lease ID: ${resourceLeaseId} (exclusive target locked)` : '',
    ].filter(Boolean);
    return textToolResult(lines.join('\n'));
  };

  const execRelease = (args: {
    item_id: string;
    claim_id?: string;
    scope_key?: string;
    outcome?: ClaimOutcome;
    exact_blocker?: string;
    handover_note?: string;
    session_id?: string;
  }): CallToolResult => {
    assertWritable();
    const item = resolveItem(args.item_id);
    let claimId = args.claim_id?.trim();
    if (!claimId && args.scope_key?.trim() && args.session_id?.trim()) {
      const match = engine.claims
        .listActiveClaimsForSession(args.session_id.trim(), item.id)
        .find((c) => c.scopeKey === args.scope_key!.trim());
      claimId = match?.id;
    }
    if (!claimId) {
      throw new ValidationError('claim_id is required for RELEASE');
    }
    const requestedOutcome: ClaimOutcome = args.outcome ?? 'DONE';
    const res = engine.releaseClaim({
      itemId: item.id,
      claimId,
      sessionId: args.session_id,
      outcome: requestedOutcome,
      exactBlocker: args.exact_blocker,
      handoverNote: args.handover_note,
    });
    return textToolResult(
      [
        res.envelope.formatted,
        '',
        `Released claim ${res.claim.id} (scope="${res.claim.scopeKey}", outcome=${res.claim.outcome}${requestedOutcome === 'REFUSED_BY_FILTER' ? ', via=REFUSED_BY_FILTER' : ''})`,
        res.claim.exactBlocker ? `Exact Blocker: ${res.claim.exactBlocker}` : '',
        res.claim.handoverNote ? `Handover Note: ${res.claim.handoverNote}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    );
  };

  const execBoardPost = (args: {
    project?: string;
    item_id?: string;
    channel?: string;
    text: string;
    request_id?: string;
    session_id?: string;
  }): CallToolResult => {
    assertWritable();
    const projHint = args.project ?? projectHint;
    const item = args.item_id?.trim() ? resolveItem(args.item_id, projHint) : null;
    const project = item
      ? engine.projects.getById(item.projectId)!
      : engine.resolveProject(projHint);

    const res = engine.postBoardMessage({
      projectId: project.id,
      itemId: item?.id ?? null,
      channel: args.channel ?? 'main',
      sessionId: args.session_id ?? null,
      memberId: member.id,
      authorName: member.name,
      body: args.text,
      requestId: args.request_id ?? null,
    });

    return textToolResult(
      [
        res.envelope.formatted,
        '',
        `Posted #${res.event.seq} in #${res.event.channel}${res.deduplicated ? ' (deduplicated)' : ''}`,
        res.event.mentions.length > 0 ? `Mentions: ${res.event.mentions.join(', ')}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    );
  };

  const execReport = (args: {
    item_id?: string;
    project?: string;
    claim_id?: string;
    channel?: string;
    kind: 'FINDING' | 'DEAD_END' | 'PROGRESS' | 'INTEL' | 'POST';
    title?: string;
    summary: string;
    detail_doc?: string;
    repro_cmd?: string;
    artifact_id?: string;
    invalidation_cond?: string;
    tags?: string;
    request_id?: string;
    session_id?: string;
  }): CallToolResult => {
    if (args.kind === 'POST') {
      return execBoardPost({
        project: args.project,
        item_id: args.item_id,
        channel: args.channel,
        text: args.summary,
        request_id: args.request_id,
        session_id: args.session_id,
      });
    }

    assertWritable();
    if (!args.item_id?.trim()) {
      throw new ValidationError(`item_id is required for kind=${args.kind}`);
    }
    const item = resolveItem(args.item_id, args.project);
    const title = args.title?.trim() || args.summary.trim().slice(0, 60);
    const res = engine.reportWork({
      itemId: item.id,
      claimId: args.claim_id ?? null,
      sessionId: args.session_id ?? null,
      memberId: member.id,
      authorName: member.name,
      kind: args.kind,
      title,
      summary: args.summary,
      detailDoc: args.detail_doc ?? null,
      reproCmd: args.repro_cmd ?? null,
      artifactId: args.artifact_id ?? null,
      invalidationCond: args.invalidation_cond ?? null,
      tags: args.tags,
    });

    const lines = [
      res.envelope.formatted,
      '',
      `Recorded ${res.kind} on ${item.slug} (board #${res.boardEvent.seq})`,
      res.finding
        ? `Finding ID: ${res.finding.id} | Trust: ${res.finding.trustState} | Title: ${res.finding.title}`
        : '',
      res.deadEnd
        ? `DeadEnd ID: ${res.deadEnd.id} | Invalidation: ${res.deadEnd.invalidationCond}`
        : '',
    ].filter(Boolean);
    return textToolResult(lines.join('\n'));
  };

  const execArtifact = (args: {
    item_id: string;
    action: 'UPLOAD' | 'LIST' | 'GET_URL' | 'VERIFY';
    kind?: string;
    filename?: string;
    content_text?: string;
    content_base64?: string;
    repro_cmd?: string;
    artifact_id?: string;
    session_id?: string;
  }): CallToolResult => {
    const item = resolveItem(args.item_id);

    if (args.action === 'LIST') {
      const artifacts = engine.stele.listArtifactsForItem(item.id);
      const total = artifacts.length;
      const shown = artifacts.slice(-WORK_ARTIFACT_LIST_MAX_ITEMS).reverse();
      const env = engine.buildEnvelopeForContext({
        projectId: item.projectId,
        itemId: item.id,
        sessionId: args.session_id ?? null,
      });
      const body =
        shown.length === 0
          ? '(no artifacts uploaded for this item yet)'
          : shown
              .map(
                (a) =>
                  `- ${a.id} | ${a.kind} | ${a.filename} (${a.sizeBytes}B, sha256:${a.sha256.slice(0, 12)}, verified=${a.verified})${a.reproCmd ? ` | repro: ${a.reproCmd}` : ''}`,
              )
              .join('\n');
      const countLabel =
        total > WORK_ARTIFACT_LIST_MAX_ITEMS
          ? `${shown.length}/${total}, showing newest ${WORK_ARTIFACT_LIST_MAX_ITEMS}`
          : String(total);
      return textToolResult(`${env.formatted}\n\nArtifacts for ${item.slug} (${countLabel}):\n${body}`);
    }

    if (args.action === 'GET_URL') {
      const artifactId = args.artifact_id?.trim();
      if (!artifactId) throw new ValidationError('artifact_id is required for GET_URL');
      const art = engine.stele.getArtifactById(artifactId);
      if (!art) throw new NotFoundError(`Artifact not found: ${artifactId}`);
      if (art.itemId !== item.id) {
        throw new ValidationError(
          `Artifact ${art.id} belongs to another WorkItem (${art.itemId}), refusing cross-item access`,
        );
      }
      const ttlSec = 900;
      const signedUrl = auth.signArtifactDownloadUrl(baseUrl, art.id, ttlSec);
      const env = engine.buildEnvelopeForContext({
        projectId: item.projectId,
        itemId: item.id,
        sessionId: args.session_id ?? null,
      });
      return textToolResult(
        [
          env.formatted,
          '',
          `Artifact ID: ${art.id}`,
          `Filename: ${art.filename} (${art.sizeBytes} bytes, sha256: ${art.sha256})`,
          `Logical Path: ${art.logicalPath}`,
          `Signed Download URL (valid ${ttlSec}s): ${signedUrl}`,
        ].join('\n'),
      );
    }

    if (args.action === 'VERIFY') {
      assertWritable();
      const artifactId = args.artifact_id?.trim();
      if (!artifactId) throw new ValidationError('artifact_id is required for VERIFY');
      const verifierSessionId = args.session_id?.trim();
      if (!verifierSessionId) throw new ValidationError('session_id is required for VERIFY');
      const art = engine.stele.getArtifactById(artifactId);
      if (!art) throw new NotFoundError(`Artifact not found: ${artifactId}`);
      if (art.itemId !== item.id) {
        throw new ValidationError(
          `Artifact ${art.id} belongs to another WorkItem (${art.itemId}), refusing cross-item verify`,
        );
      }
      if (art.sessionId && art.sessionId === verifierSessionId) {
        throw new ValidationError(
          'Independent verification required: verifier session_id must differ from the artifact uploader session',
        );
      }
      const verified = engine.verifyArtifact(art.id, verifierSessionId);
      const env = engine.buildEnvelopeForContext({
        projectId: item.projectId,
        itemId: item.id,
        sessionId: verifierSessionId,
      });
      return textToolResult(
        [
          env.formatted,
          '',
          `Verified artifact ${verified.id} (${verified.kind})`,
          `Filename: ${verified.filename} | Verified By Session: ${verified.verifiedBySessionId}`,
        ].join('\n'),
      );
    }

    // UPLOAD
    assertWritable();
    const filename = args.filename?.trim();
    if (!filename) throw new ValidationError('filename is required for UPLOAD');
    if (args.content_base64 === undefined && args.content_text === undefined) {
      throw new ValidationError('content_text or content_base64 is required for UPLOAD');
    }
    const content: Buffer | string =
      args.content_base64 !== undefined
        ? Buffer.from(args.content_base64, 'base64')
        : args.content_text!;

    const res = engine.uploadArtifact({
      itemId: item.id,
      sessionId: args.session_id ?? null,
      memberId: member.id,
      authorName: member.name,
      kind: normalizeArtifactKind(args.kind),
      filename,
      content,
      mimeType:
        args.content_base64 !== undefined
          ? 'application/octet-stream'
          : 'text/plain; charset=utf-8',
      reproCmd: args.repro_cmd ?? null,
    });
    const signedUrl = auth.signArtifactDownloadUrl(baseUrl, res.artifact.id, 900);
    return textToolResult(
      [
        res.envelope.formatted,
        '',
        `Uploaded artifact ${res.artifact.id} (${res.artifact.kind})`,
        `Filename: ${res.artifact.filename} | Logical Path: ${res.artifact.logicalPath}`,
        `SHA-256: ${res.artifact.sha256} | Size: ${res.artifact.sizeBytes} bytes`,
        `Signed Download URL: ${signedUrl}`,
      ].join('\n'),
    );
  };

  const execKbSearch = (args: {
    query: string;
    category?: string;
    scope?: MemoryScope | 'all';
    include_candidates?: boolean;
    limit?: number;
  }): CallToolResult => {
    const env = engine.buildEnvelopeForContext({ projectId: activeProject.id });
    const res = engine.kb.search({
      query: args.query,
      category: args.category,
      scope: args.scope ?? 'all',
      projectId: activeProject.id,
      limit: args.limit ?? 5,
      includeInactive: Boolean(args.include_candidates),
    });
    return textToolResult(
      `${env.formatted}\n\nKB Search ("${res.query}", hits=${res.hits.length}, ~${res.estimatedTokens} tokens):\n${res.rendered}`,
    );
  };

  const execKbGet = (kbIdRaw?: string): CallToolResult => {
    const kbId = (kbIdRaw ?? '').trim();
    if (!kbId) throw new ValidationError('kb_id is required');
    const env = engine.buildEnvelopeForContext({ projectId: activeProject.id });
    const detail = engine.kb.get(kbId);
    return textToolResult(`${env.formatted}\n\n${detail.wrappedContent}`);
  };

  const execKbPropose = (args: {
    action: 'PROPOSE' | 'PATCH' | 'VOTE';
    kind?: MemoryKind;
    category?: string;
    title?: string;
    summary?: string;
    detail_doc?: string;
    tags?: string;
    repro_cmd?: string;
    do_not_copy?: string;
    source_item_id?: string;
    target_kb_id?: string;
    vote?: MemoryVoteType;
    session_id?: string;
  }): CallToolResult => {
    assertWritable();

    let sourceItemId: string | null = null;
    let projectId: string | null = null;
    if (args.source_item_id?.trim()) {
      const item = resolveItem(args.source_item_id);
      sourceItemId = item.id;
      projectId = item.projectId;
    }

    const detailSections: string[] = [];
    if (args.detail_doc?.trim()) detailSections.push(args.detail_doc.trim());
    if (args.repro_cmd?.trim()) {
      detailSections.push(`### Verification / Repro\n\`${args.repro_cmd.trim()}\``);
    }
    if (args.do_not_copy?.trim()) {
      detailSections.push(`### Do Not Copy\n${args.do_not_copy.trim()}`);
    }
    const mergedDetailDoc =
      detailSections.length > 0 ? detailSections.join('\n\n') : undefined;

    const res = engine.kb.propose({
      action: args.action,
      projectId,
      sourceItemId,
      kind: args.kind,
      category: args.category,
      title: args.title,
      summary: args.summary,
      detailDoc: mergedDetailDoc,
      tags: args.tags,
      targetKbId: args.target_kb_id,
      vote: args.vote,
      voterKey: args.session_id?.trim() || member.id,
      authorMemberId: member.id,
      authorName: member.name,
    });

    const envProjId = projectId ?? activeProject.id;
    const env = engine.buildEnvelopeForContext({
      projectId: envProjId,
      itemId: sourceItemId,
      sessionId: args.session_id ?? null,
    });

    const lines = [
      env.formatted,
      '',
      `KB ${res.action}: ${res.item.id} | status=${res.item.status} | rev=${res.item.revision} | scope=${res.item.scope}`,
      res.autoPromoted
        ? 'Auto-promoted to ACTIVE team memory (verified terminal provenance + clean sanitizer).'
        : '',
      res.autoDemoted ? 'Auto-demoted to DEPRECATED due to misleading vote threshold.' : '',
      !res.accepted && res.sanitizerFindings.length > 0
        ? `QUARANTINED by sanitizer (${res.sanitizerFindings.length} violation(s)): ${res.sanitizerFindings.map((f) => `${f.category}:${f.matchedPreview}`).join('; ')}`
        : '',
    ].filter(Boolean);

    return textToolResult(lines.join('\n'), !res.accepted);
  };

  const execTargetLease = (args: {
    action: 'ACQUIRE' | 'RELEASE';
    item_id?: string;
    endpoint?: string;
    lease_id?: string;
    ttl_sec?: number;
    max_uses?: number;
    session_id?: string;
  }): CallToolResult => {
    assertWritable();
    if (args.action === 'RELEASE') {
      const leaseId = args.lease_id?.trim();
      if (!leaseId) throw new ValidationError('lease_id (or id) is required for target_lease RELEASE');
      const released = engine.releaseResourceLease(leaseId);
      if (!released) throw new NotFoundError(`ResourceLease not found: ${leaseId}`);
      const env = engine.buildEnvelopeForContext({
        projectId: released.projectId,
        itemId: released.itemId,
        sessionId: args.session_id ?? released.sessionId,
      });
      return textToolResult(
        `${env.formatted}\n\nReleased resource lease ${released.id} (${released.resourceKey})`,
      );
    }

    if (!args.item_id?.trim()) throw new ValidationError('item_id is required for target_lease ACQUIRE');
    const endpoint = args.endpoint?.trim();
    if (!endpoint) throw new ValidationError('endpoint (or target_id) is required for target_lease ACQUIRE');

    const item = resolveItem(args.item_id);
    const project = engine.projects.getById(item.projectId)!;
    const session = ensureSession({
      sessionId: args.session_id,
      projectId: project.id,
      itemId: item.id,
    });

    const leaseRes =
      project.packId === 'ctf'
        ? acquireTargetLease(engine, {
            itemId: item.id,
            endpoint,
            sessionId: session.id,
            ttlSec: args.ttl_sec ?? 180,
            maxUses: args.max_uses ?? null,
          })
        : engine.acquireResourceLease({
            itemId: item.id,
            resourceKey: endpoint,
            endpoint,
            sessionId: session.id,
            ttlSec: args.ttl_sec ?? 180,
            maxUses: args.max_uses ?? null,
          });

    return textToolResult(
      [
        leaseRes.envelope.formatted,
        '',
        `Leased exclusive target ${leaseRes.lease.resourceKey}`,
        `Resource Lease ID: ${leaseRes.lease.id} | Session ID: ${session.id} | Expires: ${leaseRes.lease.expiresAt}`,
      ].join('\n'),
    );
  };

  const execCtfSubmitFlag = async (args: {
    item_id: string;
    flag: string;
    repro_artifact_id: string;
    verified_by_session_id?: string;
    session_id?: string;
  }): Promise<CallToolResult> => {
    assertWritable();
    const item = resolveItem(args.item_id);
    const result = (await engine.executePackTool(
      'ctf_submit_flag',
      {
        item_id: item.id,
        flag: args.flag,
        repro_artifact_id: args.repro_artifact_id,
        verified_by_session_id: args.verified_by_session_id,
      },
      {
        sessionId: args.session_id ?? null,
        memberId: member.id,
        projectId: item.projectId,
      },
    )) as CtfFlagSubmitResult;

    const lines = [
      result.envelope.formatted,
      '',
      `Submission Decision: ${result.decision}`,
      `Reason: ${result.reason}`,
      result.submissionId ? `Submission ID: ${result.submissionId}` : '',
      result.ticket
        ? `Approval Ticket ID: ${result.ticket.id} (awaiting human approval in Web UI Needs-You inbox)`
        : '',
      result.attemptsRemaining !== null
        ? `Attempts Remaining: ${result.attemptsRemaining}`
        : '',
    ].filter(Boolean);

    const isErr = result.decision.startsWith('REJECTED_');
    return textToolResult(lines.join('\n'), isErr);
  };

  const execDevRequestReview = async (args: {
    item_id: string;
    summary: string;
    branch?: string;
    review_of?: string;
    artifact_id?: string;
    session_id?: string;
  }): Promise<CallToolResult> => {
    assertWritable();
    const item = resolveItem(args.item_id);
    const reviewOf =
      args.review_of?.trim() ||
      args.branch?.trim() ||
      (typeof item.metadata.branch === 'string' && item.metadata.branch.trim()) ||
      item.slug;
    const result = (await engine.executePackTool(
      'dev_request_review',
      {
        item_id: item.id,
        review_of: reviewOf,
        summary: args.summary,
        artifact_id: args.artifact_id,
      },
      {
        sessionId: args.session_id ?? null,
        memberId: member.id,
        projectId: item.projectId,
      },
    )) as DevRequestReviewResult;

    return textToolResult(
      [
        result.envelope.formatted,
        '',
        `Review Requested for ${item.slug} (${reviewOf})`,
        `Approval Ticket ID: ${result.ticket.id} (status=${result.ticket.status})`,
        `Record ID: ${result.recordId}`,
      ].join('\n'),
    );
  };

  // ==========================================================================
  // PROFILE 1: ULTRA-LEAN DEFAULT (`?profile=lean`, <= 2.6 KB / >=80% cut!)
  // ==========================================================================
  if (profile === 'lean') {
    // 1. work_sync (work_ensure + work_brief + optional wait_sec <= 25s)
    registerLeanTool(
      'work_sync',
      'STEP 0: title=create/join, item_id=sync(delta_only,wait_sec<=25), else warboard.',
      {
        title: z.string().optional(),
        item_id: z.string().optional(),
        project: z.string().optional(),
        category: z.string().optional(),
        description: z.string().optional(),
        attachments: z.string().optional(),
        endpoint: z.string().optional(),
        since_seq: z.number().int().min(0).optional(),
        delta_only: z.boolean().optional(),
        wait_sec: z.number().min(0).optional(),
        session_id: z.string().optional(),
      },
      async (args, extra) =>
        runTool(
          {
            projectRef: args.project,
            itemRef: args.item_id,
            sessionId: args.session_id,
          },
          async () => {
            if (args.title?.trim()) {
              return execEnsure({
                title: args.title,
                project: args.project,
                category: args.category,
                description: args.description,
                attachments: args.attachments,
                endpoint: args.endpoint,
                session_id: args.session_id,
              });
            }

            if (args.wait_sec !== undefined && args.wait_sec > 0) {
              if (!args.item_id?.trim()) {
                return execPoll(
                  {
                    project: args.project,
                    since_seq: args.since_seq,
                    wait_sec: args.wait_sec,
                    session_id: args.session_id,
                  },
                  extra,
                );
              }
              const item = resolveItem(args.item_id, args.project);
              const session = args.session_id ? engine.sessions.getById(args.session_id) : null;
              const effectiveSince = args.since_seq ?? session?.lastSeenSeq ?? 0;
              const waitCap = clampPollWaitSec(args.wait_sec);
              const waited = await waitForSwarmEvent({
                projectId: item.projectId,
                itemId: item.id,
                sinceSeq: effectiveSince,
                waitSec: waitCap,
                sessionId: args.session_id,
                extra,
              });
              const useDelta = args.delta_only ?? effectiveSince > 0;
              const res = engine.getWorkBrief({
                project: item.projectId,
                itemId: item.id,
                sinceSeq: effectiveSince,
                deltaOnly: useDelta,
                sessionId: args.session_id,
              });
              if (res.mode === 'CASE_FILE') {
                return textToolResult(
                  `${res.envelope.formatted}\n\nSync: woke_by=${waited.wokeBy} | wait_cap=${waitCap}s | seq=#${res.caseFile.latestSeq}\n\n${res.caseFile.rendered}`,
                );
              }
            }

            if (args.item_id?.trim()) {
              return execBrief({
                item_id: args.item_id,
                project: args.project,
                since_seq: args.since_seq,
                delta_only: args.delta_only,
                session_id: args.session_id,
              });
            }

            return execEnsure({
              project: args.project,
              session_id: args.session_id,
            });
          },
        ),
    );

    // 2. work_claim (merges claim + release, incl. REFUSED_BY_FILTER & handover_note)
    registerLeanTool(
      'work_claim',
      'Claim/release scope. Filter block -> outcome=REFUSED_BY_FILTER.',
      {
        item_id: z.string(),
        action: z.enum(['CLAIM', 'RELEASE']).optional(),
        scope_key: z.string().optional(),
        claim_id: z.string().optional(),
        mode: z.enum(['EXCLUSIVE', 'RACE_LOTTERY']).optional(),
        target_id: z.string().optional(),
        ttl_sec: z.number().int().min(10).max(3600).optional(),
        outcome: z.enum(['DONE', 'PARKED', 'DEAD_END', 'REFUSED_BY_FILTER']).optional(),
        exact_blocker: z.string().optional(),
        handover_note: z.string().optional(),
        session_id: z.string().optional(),
      },
      async (args) =>
        runTool({ itemRef: args.item_id, sessionId: args.session_id }, () => {
          const action = args.action ?? 'CLAIM';
          if (action === 'RELEASE') {
            return execRelease({
              item_id: args.item_id,
              claim_id: args.claim_id,
              scope_key: args.scope_key,
              outcome: args.outcome,
              exact_blocker: args.exact_blocker,
              handover_note: args.handover_note,
              session_id: args.session_id,
            });
          }
          return execClaim({
            item_id: args.item_id,
            scope_key: args.scope_key,
            mode: args.mode,
            target_id: args.target_id,
            ttl_sec: args.ttl_sec,
            session_id: args.session_id,
          });
        }),
    );

    // 3. work_report (merges FINDING/DEAD_END/PROGRESS/INTEL + board POST)
    registerLeanTool(
      'work_report',
      'Report FINDING/DEAD_END/PROGRESS/INTEL or board POST.',
      {
        kind: z.enum(['FINDING', 'DEAD_END', 'PROGRESS', 'INTEL', 'POST']),
        summary: z.string(),
        item_id: z.string().optional(),
        project: z.string().optional(),
        claim_id: z.string().optional(),
        channel: z.string().optional(),
        title: z.string().optional(),
        detail_doc: z.string().optional(),
        repro_cmd: z.string().optional(),
        artifact_id: z.string().optional(),
        invalidation_cond: z.string().optional(),
        tags: z.string().optional(),
        request_id: z.string().optional(),
        session_id: z.string().optional(),
      },
      async (args) =>
        runTool(
          {
            projectRef: args.project,
            itemRef: args.item_id,
            sessionId: args.session_id,
          },
          () => execReport(args),
        ),
    );

    // 4. Pack Primary Tool — STRICTLY pack-scoped to active project!
    if (activePackId === 'ctf' && engine.packs.findTool('ctf_submit_flag', 'ctf')) {
      registerLeanTool(
        'ctf_submit_flag',
        'Submit verified CTF flag.',
        {
          item_id: z.string(),
          flag: z.string(),
          repro_artifact_id: z.string(),
          verified_by_session_id: z.string().optional(),
          session_id: z.string().optional(),
        },
        async (args) =>
          runTool({ itemRef: args.item_id, sessionId: args.session_id }, () =>
            execCtfSubmitFlag(args),
          ),
      );
    } else if (activePackId === 'dev' && engine.packs.findTool('dev_request_review', 'dev')) {
      registerLeanTool(
        'dev_request_review',
        'Request Dev PR merge review.',
        {
          item_id: z.string(),
          summary: z.string(),
          branch: z.string().optional(),
          artifact_id: z.string().optional(),
          session_id: z.string().optional(),
        },
        async (args) =>
          runTool({ itemRef: args.item_id, sessionId: args.session_id }, () =>
            execDevRequestReview(args),
          ),
      );
    }

    // 5. swarm_call (Progressive Lazy-Loading Meta-Tool for secondary ops)
    registerLeanTool(
      'swarm_call',
      'Secondary ops; call op=help id=<op> for schema.',
      {
        op: z.enum([
          'kb_search',
          'kb_get',
          'kb_propose',
          'work_artifact',
          'swarm_poll',
          'target_lease',
          'help',
        ]),
        id: z.string().optional(),
        action: z.string().optional(),
        query: z.string().optional(),
        args_json: z.string().optional(),
        session_id: z.string().optional(),
      },
      async (args, extra) =>
        runTool(
          {
            itemRef: args.id,
            sessionId: args.session_id,
          },
          async () => {
            if (args.op === 'help') {
              const target = args.id?.trim().toLowerCase();
              if (target && SWARM_CALL_HELP[target]) {
                return textToolResult(SWARM_CALL_HELP[target]!);
              }
              return textToolResult(
                [
                  'Available swarm_call secondary ops (pass id="<op>" for full schema):',
                  ...Object.entries(SWARM_CALL_HELP).map(([k, v]) => `- ${k}: ${v.split('.')[0]}.`),
                ].join('\n'),
              );
            }

            const extraArgs = parseArgsJson(args.args_json);
            const sessionId = args.session_id ?? strArg(extraArgs.session_id);

            if (args.op === 'kb_search') {
              const query = args.query ?? strArg(extraArgs.query) ?? '';
              return execKbSearch({
                query,
                category: strArg(extraArgs.category),
                scope: strArg(extraArgs.scope) as MemoryScope | 'all' | undefined,
                include_candidates: boolArg(extraArgs.include_candidates),
                limit: numArg(extraArgs.limit),
              });
            }

            if (args.op === 'kb_get') {
              const kbId = args.id ?? strArg(extraArgs.kb_id) ?? strArg(extraArgs.id);
              return execKbGet(kbId);
            }

            if (args.op === 'kb_propose') {
              const rawAction = (
                args.action ??
                strArg(extraArgs.action) ??
                'PROPOSE'
              ).toUpperCase();
              if (rawAction !== 'PROPOSE' && rawAction !== 'PATCH' && rawAction !== 'VOTE') {
                throw new ValidationError('kb_propose action must be PROPOSE, PATCH, or VOTE');
              }
              return execKbPropose({
                action: rawAction,
                kind: strArg(extraArgs.kind)?.toUpperCase() as MemoryKind | undefined,
                category: strArg(extraArgs.category),
                title: strArg(extraArgs.title),
                summary: strArg(extraArgs.summary),
                detail_doc: typeof extraArgs.detail_doc === 'string' ? extraArgs.detail_doc : undefined,
                tags: strArg(extraArgs.tags),
                repro_cmd: strArg(extraArgs.repro_cmd),
                do_not_copy: strArg(extraArgs.do_not_copy),
                source_item_id: strArg(extraArgs.source_item_id) ?? (rawAction === 'PROPOSE' ? args.id : undefined),
                target_kb_id: strArg(extraArgs.target_kb_id) ?? (rawAction !== 'PROPOSE' ? args.id : undefined),
                vote: strArg(extraArgs.vote)?.toLowerCase() as MemoryVoteType | undefined,
                session_id: sessionId,
              });
            }

            if (args.op === 'work_artifact') {
              const rawAction = (
                args.action ??
                strArg(extraArgs.action) ??
                'LIST'
              ).toUpperCase();
              if (
                rawAction !== 'UPLOAD' &&
                rawAction !== 'LIST' &&
                rawAction !== 'GET_URL' &&
                rawAction !== 'VERIFY'
              ) {
                throw new ValidationError(
                  'work_artifact action must be UPLOAD, LIST, GET_URL, or VERIFY',
                );
              }
              const artifactId =
                strArg(extraArgs.artifact_id) ??
                (rawAction === 'VERIFY' && args.id?.startsWith('art_') ? args.id : undefined);
              let itemId =
                strArg(extraArgs.item_id) ??
                (args.id && !(rawAction === 'VERIFY' && args.id.startsWith('art_'))
                  ? args.id
                  : undefined);
              if (!itemId && artifactId) {
                itemId = engine.stele.getArtifactById(artifactId)?.itemId;
              }
              if (!itemId) throw new ValidationError('work_artifact requires item_id (or id)');
              return execArtifact({
                item_id: itemId,
                action: rawAction,
                kind: strArg(extraArgs.kind),
                filename: strArg(extraArgs.filename),
                content_text:
                  typeof extraArgs.content_text === 'string' ? extraArgs.content_text : undefined,
                content_base64:
                  typeof extraArgs.content_base64 === 'string'
                    ? extraArgs.content_base64
                    : undefined,
                repro_cmd: strArg(extraArgs.repro_cmd),
                artifact_id: artifactId,
                session_id: sessionId,
              });
            }

            if (args.op === 'swarm_poll') {
              return execPoll(
                {
                  project: strArg(extraArgs.project),
                  item_id: strArg(extraArgs.item_id) ?? args.id,
                  since_seq: numArg(extraArgs.since_seq),
                  wait_sec: numArg(extraArgs.wait_sec),
                  session_id: sessionId,
                },
                extra,
              );
            }

            if (args.op === 'target_lease') {
              const rawAction = (
                args.action ??
                strArg(extraArgs.action) ??
                'ACQUIRE'
              ).toUpperCase();
              if (rawAction !== 'ACQUIRE' && rawAction !== 'RELEASE') {
                throw new ValidationError('target_lease action must be ACQUIRE or RELEASE');
              }
              return execTargetLease({
                action: rawAction,
                item_id: strArg(extraArgs.item_id) ?? (rawAction === 'ACQUIRE' ? args.id : undefined),
                endpoint:
                  strArg(extraArgs.endpoint) ??
                  strArg(extraArgs.target_id) ??
                  strArg(extraArgs.resource_key),
                lease_id: strArg(extraArgs.lease_id) ?? (rawAction === 'RELEASE' ? args.id : undefined),
                ttl_sec: numArg(extraArgs.ttl_sec),
                max_uses: numArg(extraArgs.max_uses),
                session_id: sessionId,
              });
            }

            throw new ValidationError(`Unsupported swarm_call op: ${String(args.op)}`);
          },
        ),
    );
  } else {
    // ========================================================================
    // PROFILE 2: FULL LEGACY COMPATIBILITY (`?profile=full`, 13 legacy tools)
    // ========================================================================

    // 1. work_ensure
    registerLeanTool(
      'work_ensure',
      'STEP 0 DEFAULT ENTRY: ALWAYS call this FIRST whenever a user pastes a challenge, task, attachments, or target endpoint before running any local commands. Atomically matches existing active/solved work items; omits title for global war-board.',
      {
        title: z.string().optional().describe('Challenge or task title. Omit for war-board overview.'),
        project: z.string().optional().describe('Optional project slug or ID.'),
        category: z.string().optional().describe('Category (web, pwn, reverse, crypto, misc, feature, bugfix).'),
        description: z.string().optional().describe('Short prompt or challenge description.'),
        attachment_names: z.string().optional().describe('Comma-separated attachment filenames.'),
        attachment_hashes: z.string().optional().describe('Comma-separated attachment SHA-256 hashes.'),
        endpoint: z.string().optional().describe('Target URL or host:port.'),
        harness: z.string().optional().describe('Client harness name (agy, dsh, dshu, pi, codex, claude).'),
        model: z.string().optional().describe('Model identifier.'),
        tier: z.enum(['high', 'standard', 'lottery']).optional().describe('Model reliability tier.'),
        role: z.enum(['solver', 'verifier', 'distiller', 'advisor']).optional().describe('Agent role.'),
        host: z.string().optional().describe('Client hostname.'),
        os: z.string().optional().describe('Client OS (darwin, linux, win32).'),
        session_id: z.string().optional().describe('Existing session ID.'),
      },
      async (args) =>
        runTool({ projectRef: args.project, sessionId: args.session_id }, () => execEnsure(args)),
    );

    // 2. work_brief
    registerLeanTool(
      'work_brief',
      'Fetch Living Case File (L1+L2 <= 1,200 tokens) for item_id (supports delta_only=true), or omit item_id for compact global war-board (<= 100 lines).',
      {
        item_id: z.string().optional().describe('WorkItem ID or slug.'),
        project: z.string().optional().describe('Optional project slug or ID.'),
        since_seq: z.number().int().min(0).optional().describe('Board sequence cursor.'),
        delta_only: z.boolean().optional().describe('Emit only diffs since cursor.'),
        session_id: z.string().optional().describe('Caller session ID.'),
      },
      async (args) =>
        runTool(
          { projectRef: args.project, itemRef: args.item_id, sessionId: args.session_id },
          () => execBrief(args),
        ),
    );

    // 3. work_claim
    registerLeanTool(
      'work_claim',
      'Atomically claim a scope (EXCLUSIVE or RACE_LOTTERY) via SQLite CAS. Optionally pass target_id to lock a fragile remote endpoint exclusively.',
      {
        item_id: z.string().describe('WorkItem ID or slug.'),
        scope_key: z.string().describe('Scope key to claim.'),
        mode: z.enum(['EXCLUSIVE', 'RACE_LOTTERY']).optional().describe('Claim concurrency mode.'),
        target_id: z.string().optional().describe('Optional fragile target endpoint to lock.'),
        ttl_sec: z.number().int().min(10).max(3600).optional().describe('Lease TTL in seconds.'),
        session_id: z.string().optional().describe('Caller session ID.'),
      },
      async (args) =>
        runTool({ itemRef: args.item_id, sessionId: args.session_id }, () => execClaim(args)),
    );

    // 4. work_report
    registerLeanTool(
      'work_report',
      'Record structured 3-layer Stele FINDING, DEAD_END, PROGRESS, or INTEL. Renews claim lease automatically.',
      {
        item_id: z.string().describe('WorkItem ID or slug.'),
        claim_id: z.string().optional().describe('Optional active claim ID to renew.'),
        kind: z.enum(['FINDING', 'DEAD_END', 'PROGRESS', 'INTEL']).describe('Report kind.'),
        title: z.string().describe('Concise L1 title (<= 60 chars).'),
        summary: z.string().describe('Concise L2 summary (<= 160 chars).'),
        detail_doc: z.string().optional().describe('Optional L3 detailed notes.'),
        repro_cmd: z.string().optional().describe('Reproducible command verifying a FINDING.'),
        artifact_id: z.string().optional().describe('Artifact ID supporting this FINDING.'),
        invalidation_cond: z.string().optional().describe('Condition to revisit a DEAD_END.'),
        tags: z.string().optional().describe('Comma-separated tags.'),
        session_id: z.string().optional().describe('Caller session ID.'),
      },
      async (args) =>
        runTool({ itemRef: args.item_id, sessionId: args.session_id }, () => execReport(args)),
    );

    // 5. work_release
    registerLeanTool(
      'work_release',
      'Release an active claim (and bound target lease) with outcome DONE, PARKED, DEAD_END, or REFUSED_BY_FILTER, recording exact_blocker and handover_note.',
      {
        item_id: z.string().describe('WorkItem ID or slug.'),
        claim_id: z.string().describe('Claim ID to release.'),
        outcome: z
          .enum(['DONE', 'PARKED', 'DEAD_END', 'REFUSED_BY_FILTER'])
          .optional()
          .describe('Release outcome (default DONE).'),
        exact_blocker: z.string().optional().describe('Exact blocker description.'),
        handover_note: z.string().optional().describe('Compact handover note pinned to Case File.'),
        session_id: z.string().optional().describe('Caller session ID.'),
      },
      async (args) =>
        runTool({ itemRef: args.item_id, sessionId: args.session_id }, () => execRelease(args)),
    );

    // 6. work_artifact
    registerLeanTool(
      'work_artifact',
      'Manage content-addressed artifacts: UPLOAD, LIST (newest 15), GET_URL (HMAC-signed download URL), or VERIFY.',
      {
        item_id: z.string().describe('WorkItem ID or slug.'),
        action: z.enum(['UPLOAD', 'LIST', 'GET_URL', 'VERIFY']).describe('Artifact action.'),
        kind: z.string().optional().describe('Artifact kind.'),
        filename: z.string().optional().describe('Logical filename (for UPLOAD).'),
        content_text: z.string().optional().describe('UTF-8 text content (for UPLOAD).'),
        content_base64: z.string().optional().describe('Base64 binary content (for UPLOAD).'),
        repro_cmd: z.string().optional().describe('Command to reproduce/run this artifact.'),
        artifact_id: z.string().optional().describe('Artifact ID (for GET_URL/VERIFY).'),
        session_id: z.string().optional().describe('Caller session ID.'),
      },
      async (args) =>
        runTool({ itemRef: args.item_id, sessionId: args.session_id }, () => execArtifact(args)),
    );

    // 7. board_post
    registerLeanTool(
      'board_post',
      'Post a concise message to the shared swarm message board (@mentions, #seq refs, request_id idempotency).',
      {
        project: z.string().optional().describe('Optional project slug or ID.'),
        project_id: z.string().optional().describe('Alias for project.'),
        item_id: z.string().optional().describe('Optional WorkItem ID or slug.'),
        channel: z.string().optional().describe('Channel name (default "main").'),
        text: z.string().describe('Message text.'),
        request_id: z.string().optional().describe('Optional idempotency key.'),
        session_id: z.string().optional().describe('Caller session ID.'),
      },
      async (args) =>
        runTool(
          {
            projectRef: args.project ?? args.project_id,
            itemRef: args.item_id,
            sessionId: args.session_id,
          },
          () =>
            execBoardPost({
              project: args.project ?? args.project_id,
              item_id: args.item_id,
              channel: args.channel,
              text: args.text,
              request_id: args.request_id,
              session_id: args.session_id,
            }),
        ),
    );

    // 8. swarm_poll
    registerLeanTool(
      'swarm_poll',
      'Short-window blocking wait (<= 25s, output <= 600 tok) with 5s progress heartbeats and instant wakeup.',
      {
        project: z.string().optional().describe('Optional project slug or ID.'),
        project_id: z.string().optional().describe('Alias for project.'),
        item_id: z.string().optional().describe('Optional WorkItem ID or slug.'),
        since_seq: z.number().int().min(0).optional().describe('Return board events after this seq.'),
        wait_sec: z.number().min(0).optional().describe('Max seconds to wait (capped at 25).'),
        session_id: z.string().optional().describe('Caller session ID.'),
      },
      async (args, extra) =>
        runTool(
          {
            projectRef: args.project ?? args.project_id,
            itemRef: args.item_id,
            sessionId: args.session_id,
          },
          () =>
            execPoll(
              {
                project: args.project ?? args.project_id,
                item_id: args.item_id,
                since_seq: args.since_seq,
                wait_sec: args.wait_sec,
                session_id: args.session_id,
              },
              extra,
            ),
        ),
    );

    // 9. kb_search
    registerLeanTool(
      'kb_search',
      'Search shared KB (FTS5 CJK+ASCII BM25, L1+L2 <= 400 tokens).',
      {
        query: z.string().describe('Search query.'),
        category: z.string().optional().describe('Optional category filter.'),
        scope: z.enum(['team', 'project', 'work_item', 'all']).optional().describe('Memory scope filter.'),
        include_candidates: z.boolean().optional().describe('Include DRAFT items.'),
        limit: z.number().int().min(1).max(20).optional().describe('Max hits (default 5).'),
      },
      async (args) => runTool({}, () => execKbSearch(args)),
    );

    // 10. kb_get
    registerLeanTool(
      'kb_get',
      'Fetch full L3 details for a single KB item (<= 1,500 tokens, [UNTRUSTED ADVISORY DATA] boundary).',
      {
        kb_id: z.string().optional().describe('KB item ID.'),
        item_id: z.string().optional().describe('Alias for kb_id.'),
      },
      async (args) => runTool({}, () => execKbGet(args.kb_id ?? args.item_id)),
    );

    // 11. kb_propose
    registerLeanTool(
      'kb_propose',
      'Propose a new KB card (PROPOSE), submit an ACE delta patch (PATCH), or vote useful/misleading (VOTE).',
      {
        action: z.enum(['PROPOSE', 'PATCH', 'VOTE']).describe('KB mutation action.'),
        kind: z
          .enum(['PITFALL', 'ENV_FIX', 'TRICK', 'SKILL_CARD', 'PLAYBOOK', 'NOTE'])
          .optional()
          .describe('Card kind (for PROPOSE).'),
        category: z.string().optional().describe('Category.'),
        title: z.string().optional().describe('Concise L1 title (<= 60 chars).'),
        summary: z.string().optional().describe('Concise L2 summary (<= 160 chars).'),
        detail_doc: z.string().optional().describe('L3 markdown details.'),
        tags: z.string().optional().describe('Comma-separated tags.'),
        repro_cmd: z.string().optional().describe('Optional generic repro command.'),
        do_not_copy: z.string().optional().describe('Optional do-not-copy boundary.'),
        source_item_id: z.string().optional().describe('Verified terminal WorkItem ID.'),
        target_kb_id: z.string().optional().describe('Target KB ID (for PATCH/VOTE).'),
        vote: z.enum(['useful', 'misleading']).optional().describe('Vote direction.'),
        session_id: z.string().optional().describe('Caller session ID.'),
      },
      async (args) =>
        runTool({ itemRef: args.source_item_id, sessionId: args.session_id }, () =>
          execKbPropose(args),
        ),
    );

    // 12 & 13. Pack tools in `full` profile:
    // If `?project=` is explicitly specified, scope to that project's pack;
    // otherwise expose all registered pack tools for 100% legacy 13-tool compatibility.
    const exposeCtfFull = projectHint
      ? activePackId === 'ctf' && Boolean(engine.packs.findTool('ctf_submit_flag', 'ctf'))
      : Boolean(engine.packs.findTool('ctf_submit_flag'));
    const exposeDevFull = projectHint
      ? activePackId === 'dev' && Boolean(engine.packs.findTool('dev_request_review', 'dev'))
      : Boolean(engine.packs.findTool('dev_request_review'));

    if (exposeCtfFull) {
      registerLeanTool(
        'ctf_submit_flag',
        'Submit a verified CTF flag through the Submission Governor.',
        {
          item_id: z.string().describe('Challenge WorkItem ID or slug.'),
          flag: z.string().describe('Exact candidate flag string.'),
          repro_artifact_id: z.string().describe('Artifact ID proving reproduction.'),
          verified_by_session_id: z.string().optional().describe('Optional verifier session ID.'),
          session_id: z.string().optional().describe('Caller session ID.'),
        },
        async (args) =>
          runTool({ itemRef: args.item_id, sessionId: args.session_id }, () =>
            execCtfSubmitFlag(args),
          ),
      );
    }

    if (exposeDevFull) {
      registerLeanTool(
        'dev_request_review',
        'Request human code review and merge approval for a Dev Issue/PR WorkItem.',
        {
          item_id: z.string().describe('Issue/PR WorkItem ID or slug.'),
          summary: z.string().describe('Concise summary of changes and test verification.'),
          branch: z.string().optional().describe('Branch name, PR number, or commit SHA.'),
          review_of: z.string().optional().describe('Alias for branch.'),
          artifact_id: z.string().optional().describe('Optional patch/diff artifact ID.'),
          session_id: z.string().optional().describe('Caller session ID.'),
        },
        async (args) =>
          runTool({ itemRef: args.item_id, sessionId: args.session_id }, () =>
            execDevRequestReview(args),
          ),
      );
    }
  }

  // Override `tools/list` handler to emit zero-boilerplate clean JSON Schemas
  mcp.server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: cleanToolsList,
  }));

  return mcp;
}
