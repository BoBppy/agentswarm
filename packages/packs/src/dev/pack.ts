import {
  NotFoundError,
  ValidationError,
  type ApprovalTicket,
  type Claim,
  type EnvelopeHeader,
  type PackApprovalResolvedContext,
  type PackDefinition,
  type PackTerminalContext,
  type SwarmEngine,
  type WorkItem,
} from '@agentswarm/core';

export const DEV_MERGE_APPROVAL_KIND = 'dev_merge_approval';
export const DEV_REVIEW_RECORD_TYPE = 'dev_review_request';

export interface DevWorkItemMetadata {
  repo?: string;
  branch?: string;
  pr_number?: number | null;
  priority?: 'p0' | 'p1' | 'p2' | 'p3';
  module_paths?: string[];
  review_of?: string | null;
  [key: string]: unknown;
}

export interface ClaimModulePathInput {
  itemId: string;
  modulePath: string;
  sessionId: string;
  ttlSec?: number;
  nowMs?: number;
}

export interface DevRequestReviewInput {
  itemId: string;
  sessionId?: string | null;
  memberId?: string | null;
  reviewOf: string;
  summary: string;
  artifactId?: string | null;
}

export interface DevRequestReviewResult {
  recordId: string;
  ticket: ApprovalTicket;
  item: WorkItem;
  envelope: EnvelopeHeader;
}

/**
 * Normalizes a repository module/file path into a deterministic Claim scope key (`path:<posix>`).
 */
export function normalizeModuleScopeKey(rawPath: string): string {
  const clean = rawPath
    .replace(/\\/g, '/')
    .replace(/^[a-zA-Z]:/, '')
    .replace(/^\/+/, '')
    .replace(/\/+/g, '/')
    .replace(/\/$/, '')
    .trim();
  if (!clean || clean.split('/').some((seg) => seg === '..')) {
    throw new ValidationError(`Invalid modulePath for scope claim: "${rawPath}"`);
  }
  return `path:${clean}`;
}

/**
 * Acquires an exclusive module/file path scope claim on a Dev Issue/PR WorkItem.
 */
export function claimModulePath(
  engine: SwarmEngine,
  input: ClaimModulePathInput,
): { claim: Claim; scopeKey: string; envelope: EnvelopeHeader } {
  const scopeKey = normalizeModuleScopeKey(input.modulePath);
  const res = engine.acquireClaim({
    itemId: input.itemId,
    scopeKey,
    mode: 'EXCLUSIVE',
    sessionId: input.sessionId,
    ttlSec: input.ttlSec ?? 600,
    nowMs: input.nowMs,
  });
  return { ...res, scopeKey };
}

/**
 * Creates a merge/review approval gate (`dev_request_review`) tied to `review_of`
 * and pushes a `PENDING_APPROVAL` Needs-You ticket for human merge sign-off.
 */
export function requestReview(
  engine: SwarmEngine,
  input: DevRequestReviewInput,
): DevRequestReviewResult {
  const reviewOf = input.reviewOf?.trim() ?? '';
  const summary = input.summary?.trim() ?? '';
  if (!reviewOf) throw new ValidationError('dev_request_review requires reviewOf (PR/branch/commit)');
  if (!summary) throw new ValidationError('dev_request_review requires summary');

  return engine.db.inImmediateTransaction(() => {
    const item = engine.workItems.getById(input.itemId);
    if (!item) throw new NotFoundError(`WorkItem not found: ${input.itemId}`);
    engine.assertItemMutable(item, { sessionId: input.sessionId ?? null });

    const session = input.sessionId ? engine.sessions.getById(input.sessionId) : null;
    const member =
      (input.memberId ? engine.members.getById(input.memberId) : null) ??
      (session ? engine.members.getById(session.memberId) : null);

    if (input.artifactId) {
      const art = engine.stele.getArtifactById(input.artifactId);
      if (!art || art.itemId !== item.id) {
        throw new ValidationError(`Invalid artifactId "${input.artifactId}" for WorkItem ${item.id}`);
      }
    }

    const updatedItem = engine.workItems.updateFields(item.id, {
      metadata: { ...item.metadata, review_of: reviewOf },
    });

    const rec = engine.control.createPackRecord({
      packId: 'dev',
      projectId: item.projectId,
      itemId: item.id,
      recordType: DEV_REVIEW_RECORD_TYPE,
      dedupKey: reviewOf,
      status: 'PENDING_APPROVAL',
      payload: {
        reviewOf,
        summary,
        artifactId: input.artifactId ?? null,
      },
      createdBySessionId: session?.id ?? null,
      createdByMemberId: member?.id ?? null,
    });

    const requesterName = session?.memberName || member?.name || 'developer';
    const ticket = engine.createApprovalTicket({
      projectId: item.projectId,
      itemId: item.id,
      packId: 'dev',
      kind: DEV_MERGE_APPROVAL_KIND,
      title: `Merge review approval for ${item.slug} (${reviewOf})`,
      summary,
      requestedBySessionId: session?.id ?? null,
      requestedByMemberId: member?.id ?? null,
      requesterName,
      payload: {
        reviewRecordId: rec.id,
        reviewOf,
        artifactId: input.artifactId ?? null,
      },
    });

    const envelope = engine.buildEnvelopeForContext({
      projectId: item.projectId,
      itemId: item.id,
      sessionId: session?.id ?? null,
    });

    return {
      recordId: rec.id,
      ticket,
      item: updatedItem,
      envelope,
    };
  });
}

/**
 * Layer B minimal software engineering pack (`pack-dev`).
 * Validates that Layer A (`@agentswarm/core`) operates cleanly with ZERO CTF coupling.
 */
export const devPack: PackDefinition = {
  id: 'dev',
  name: 'Software Engineering Pack',
  description:
    'Issue/PR coordination pack with module path scope claims and human merge approval gates.',
  itemTypeLabel: 'Issue/PR',
  defaultCategories: ['feature', 'bugfix', 'refactor', 'infra', 'docs'],

  uiColumns: [
    { key: 'slug', label: 'ISSUE/PR', width: 22 },
    { key: 'repo', label: 'REPO', width: 14 },
    { key: 'branch', label: 'BRANCH', width: 16 },
    { key: 'status', label: 'STATUS', width: 8 },
    { key: 'agents', label: 'AGT', width: 4, align: 'right' },
    { key: 'claims', label: 'CLM', width: 4, align: 'right' },
  ],

  validateItemMetadata(metadata: Record<string, unknown>) {
    const errors: string[] = [];
    const normalized: Record<string, unknown> = { ...metadata };

    if (normalized.pr_number !== undefined && normalized.pr_number !== null) {
      const pr = Number(normalized.pr_number);
      if (!Number.isInteger(pr) || pr <= 0) {
        errors.push('pr_number must be a positive integer');
      } else {
        normalized.pr_number = pr;
      }
    }

    if (normalized.priority !== undefined && normalized.priority !== null) {
      const p = String(normalized.priority).trim().toLowerCase();
      if (!['p0', 'p1', 'p2', 'p3'].includes(p)) {
        errors.push(`priority must be one of p0|p1|p2|p3 (got "${p}")`);
      } else {
        normalized.priority = p;
      }
    }

    if (Array.isArray(normalized.module_paths)) {
      normalized.module_paths = normalized.module_paths
        .map((p) => String(p).trim())
        .filter(Boolean);
    }

    return {
      valid: errors.length === 0,
      errors,
      normalized,
    };
  },

  formatWarBoardValues(item: WorkItem) {
    return {
      slug: item.slug,
      repo: typeof item.metadata.repo === 'string' ? item.metadata.repo : '-',
      branch: typeof item.metadata.branch === 'string' ? item.metadata.branch : '-',
      status: item.status,
    };
  },

  terminalStates: ['MERGED', 'CLOSED'],
  defaultTerminalStatus: 'MERGED',
  alreadyTerminalAction: 'ALREADY_TERMINAL',
  postmortemScopes: ['RETRO', 'DISTILL'],

  onTerminalTransition(ctx: PackTerminalContext) {
    const engine = ctx.engine as SwarmEngine;
    engine.board.append({
      projectId: ctx.project.id,
      itemId: ctx.item.id,
      channel: 'main',
      kind: 'POSTMORTEM',
      authorSessionId: ctx.session?.id ?? null,
      authorMemberId: ctx.member?.id ?? null,
      authorName: ctx.session?.memberName || ctx.member?.name || 'dev-pack',
      body: `[PR_${ctx.terminalStatus}] Issue/PR "${ctx.item.slug}" is now ${ctx.terminalStatus}. Retro/distill slots open.`,
      metadata: { terminalStatus: ctx.terminalStatus },
    });
  },

  onApprovalResolved(ctx: PackApprovalResolvedContext) {
    if (ctx.ticket.kind !== DEV_MERGE_APPROVAL_KIND) return null;
    const engine = ctx.engine as SwarmEngine;
    const reviewRecordId =
      typeof ctx.ticket.payload.reviewRecordId === 'string'
        ? ctx.ticket.payload.reviewRecordId
        : null;
    const reviewOf =
      typeof ctx.ticket.payload.reviewOf === 'string'
        ? ctx.ticket.payload.reviewOf
        : ctx.item.slug;

    if (ctx.decision === 'REJECTED') {
      if (reviewRecordId) {
        engine.control.updatePackRecord(reviewRecordId, {
          status: 'CHANGES_REQUESTED',
          payload: { resolutionNote: ctx.resolutionNote ?? 'Changes requested' },
        });
      }
      return { decision: 'CHANGES_REQUESTED', reviewRecordId };
    }

    if (reviewRecordId) {
      engine.control.updatePackRecord(reviewRecordId, {
        status: 'MERGED',
        payload: { resolutionNote: ctx.resolutionNote ?? 'Approved for merge' },
      });
    }

    return engine.markWorkItemTerminal(ctx.item.id, {
      status: 'MERGED',
      sessionId: ctx.ticket.requestedBySessionId,
      memberId: ctx.resolvedByMember?.id ?? ctx.ticket.requestedByMemberId,
      reason: `Merge approved for ${reviewOf}`,
      metadata: { reviewRecordId, reviewOf },
    });
  },

  tools: [
    {
      name: 'dev_request_review',
      description:
        'Request human code-review and merge approval for an Issue/PR WorkItem (queues a Needs-You approval ticket; approval merges & closes the item).',
      parameters: [
        {
          name: 'item_id',
          type: 'string',
          required: true,
          description: 'WorkItem ID or slug of the Issue/PR.',
        },
        {
          name: 'review_of',
          type: 'string',
          required: true,
          description: 'PR number, branch name, or commit SHA under review.',
        },
        {
          name: 'summary',
          type: 'string',
          required: true,
          description: 'Concise summary of changes and test verification.',
        },
        {
          name: 'artifact_id',
          type: 'string',
          required: false,
          description: 'Optional patch/diff artifact ID attached to this WorkItem.',
        },
      ],
      handler(ctx, args) {
        const engine = ctx.engine as SwarmEngine;
        const rawRef = String(args.item_id ?? '').trim();
        const item = engine.workItems.getByIdOrSlug(ctx.project.id, rawRef);
        const itemId = item ? item.id : rawRef;

        return requestReview(engine, {
          itemId,
          sessionId: ctx.session?.id ?? null,
          memberId: ctx.member?.id ?? ctx.session?.memberId ?? null,
          reviewOf: String(args.review_of ?? ''),
          summary: String(args.summary ?? ''),
          artifactId:
            typeof args.artifact_id === 'string' && args.artifact_id.trim()
              ? args.artifact_id.trim()
              : null,
        });
      },
    },
  ],

  promptGuidelines: [
    'Acquire a module path claim (`path:<dir/file>`) before modifying shared code.',
    'Call `dev_request_review` once tests pass; wait for human merge approval.',
  ],
};
