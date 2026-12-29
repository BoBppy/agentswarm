import {
  NotFoundError,
  ValidationError,
  type EnvelopeHeader,
  type PackRecord,
  type SwarmEngine,
  type WorkItem,
} from '@agentswarm/core';
import type {
  CtfFlagSubmissionRecord,
  CtfFlagSubmitInput,
  CtfFlagSubmitResult,
} from './types.js';

export const DEFAULT_CTF_FLAG_REGEX = '^[A-Za-z0-9_-]{2,20}\\{[^\\r\\n\\t{}]{1,200}\\}$';
export const CTF_SUBMISSION_RECORD_TYPE = 'flag_submission';
export const CTF_FLAG_APPROVAL_KIND = 'ctf_flag_submission';

function resolveFlagRegex(engine: SwarmEngine, item: WorkItem): RegExp {
  const project = engine.projects.getById(item.projectId);
  const raw =
    (typeof item.metadata.flag_regex === 'string' && item.metadata.flag_regex.trim()) ||
    (typeof project?.config.flag_regex === 'string' && project.config.flag_regex.trim()) ||
    DEFAULT_CTF_FLAG_REGEX;
  try {
    return new RegExp(raw);
  } catch {
    return new RegExp(DEFAULT_CTF_FLAG_REGEX);
  }
}

function readAttemptsRemaining(item: WorkItem): number | null {
  const val = item.metadata.attempts_remaining;
  if (typeof val === 'number' && Number.isFinite(val)) {
    return Math.floor(val);
  }
  return null;
}

function maskFlagForUi(flag: string): string {
  const braceStart = flag.indexOf('{');
  const braceEnd = flag.lastIndexOf('}');
  if (braceStart > 0 && braceEnd > braceStart + 6) {
    const inner = flag.slice(braceStart + 1, braceEnd);
    return `${flag.slice(0, braceStart + 1)}${inner.slice(0, 3)}***${inner.slice(-3)}}`;
  }
  if (flag.length <= 8) return '***';
  return `${flag.slice(0, 4)}***${flag.slice(-2)}`;
}

/**
 * Submission Governor for `pack-ctf`:
 * 1. Format regex check (never wastes an attempt on malformed strings)
 * 2. Dedup against previously rejected flags (`REJECTED_WRONG` / `REJECTED_BY_OPERATOR`)
 * 3. Mandatory `repro_artifact_id` belonging strictly to this challenge
 * 4. Low-attempts governance:
 *    - `attempts_remaining <= 0` -> reject
 *    - `attempts_remaining <= 3` -> create `PENDING_APPROVAL` Needs-You ticket in Web UI
 *    - `attempts_remaining <= 10` -> require independent verifier confirmation (distinct session)
 * 5. On `ACCEPTED` -> atomically flip WorkItem to `SOLVED`, increment version, revoke all claims
 *    & target leases, broadcast `FLAG_SOLVED` + `STOP_IMMEDIATELY` directives, and open
 *    `POSTMORTEM` (`WRITEUP`, `DISTILL`) slots.
 */
export function submitFlag(
  engine: SwarmEngine,
  input: CtfFlagSubmitInput,
): CtfFlagSubmitResult {
  const flag = input.flag?.trim() ?? '';
  if (!flag) {
    throw new ValidationError('flag is required');
  }

  return engine.db.inImmediateTransaction(() => {
    const item = engine.workItems.getById(input.itemId);
    if (!item) {
      throw new NotFoundError(`Challenge WorkItem not found: ${input.itemId}`);
    }

    const session = input.sessionId ? engine.sessions.getById(input.sessionId) : null;
    const member =
      (input.memberId ? engine.members.getById(input.memberId) : null) ??
      (session ? engine.members.getById(session.memberId) : null);

    const buildEnv = () =>
      engine.buildEnvelopeForContext({
        projectId: item.projectId,
        itemId: item.id,
        sessionId: session?.id ?? null,
        nowMs: input.nowMs,
      });

    const attemptsRemaining = readAttemptsRemaining(item);

    // 0. Terminal guard
    if (item.isTerminal) {
      return {
        decision: 'ALREADY_SOLVED',
        reason: `Challenge "${item.slug}" is already ${item.status}. Stop immediately.`,
        attemptsRemaining,
        item,
        envelope: buildEnv(),
      };
    }

    // 1. Format regex check
    const flagRe = resolveFlagRegex(engine, item);
    if (!flagRe.test(flag)) {
      return {
        decision: 'REJECTED_FORMAT',
        reason: `Flag does not match expected format ${flagRe.source}`,
        attemptsRemaining,
        item,
        envelope: buildEnv(),
      };
    }

    // 2. Dedup vs rejected_flags
    const priorForFlag = engine.control.listPackRecords({
      packId: 'ctf',
      projectId: item.projectId,
      itemId: item.id,
      recordType: CTF_SUBMISSION_RECORD_TYPE,
      dedupKey: flag,
    });
    const rejectedPrior = priorForFlag.find(
      (r) => r.status === 'REJECTED_WRONG' || r.status === 'REJECTED_BY_OPERATOR',
    );
    if (rejectedPrior) {
      return {
        decision: 'REJECTED_DUPLICATE',
        reason: `This exact flag candidate was previously rejected (${rejectedPrior.status}); refusing duplicate submission.`,
        submissionId: rejectedPrior.id,
        attemptsRemaining,
        item,
        envelope: buildEnv(),
      };
    }

    // 3. Mandatory repro_artifact_id strictly belonging to this item
    const reproArtifactId = input.reproArtifactId?.trim() || null;
    if (!reproArtifactId) {
      return {
        decision: 'REJECTED_MISSING_REPRO',
        reason: 'Submission Governor requires a valid repro_artifact_id proving local/remote reproduction.',
        attemptsRemaining,
        item,
        envelope: buildEnv(),
      };
    }
    const reproArtifact = engine.stele.getArtifactById(reproArtifactId);
    if (!reproArtifact) {
      return {
        decision: 'REJECTED_MISSING_REPRO',
        reason: `repro_artifact_id "${reproArtifactId}" does not exist.`,
        attemptsRemaining,
        item,
        envelope: buildEnv(),
      };
    }
    if (reproArtifact.itemId !== item.id) {
      return {
        decision: 'REJECTED_MISSING_REPRO',
        reason: `repro_artifact_id "${reproArtifactId}" belongs to a different challenge (${reproArtifact.itemId}).`,
        attemptsRemaining,
        item,
        envelope: buildEnv(),
      };
    }

    // 4. Exhausted attempts guard
    if (attemptsRemaining !== null && attemptsRemaining <= 0) {
      return {
        decision: 'REJECTED_NO_ATTEMPTS',
        reason: 'Challenge has 0 attempts_remaining.',
        attemptsRemaining: 0,
        item,
        envelope: buildEnv(),
      };
    }

    // 5. Critical low-attempts gate: attempts_remaining <= 3 -> Needs-You Web UI ApprovalTicket
    if (
      !input.bypassApproval &&
      attemptsRemaining !== null &&
      attemptsRemaining <= 3
    ) {
      const submissionRec = engine.control.createPackRecord({
        packId: 'ctf',
        projectId: item.projectId,
        itemId: item.id,
        recordType: CTF_SUBMISSION_RECORD_TYPE,
        dedupKey: flag,
        status: 'PENDING_APPROVAL',
        payload: {
          flag,
          flagPreview: maskFlagForUi(flag),
          reproArtifactId,
          attemptsRemaining,
          verifiedBySessionId: input.verifiedBySessionId ?? null,
        },
        createdBySessionId: session?.id ?? null,
        createdByMemberId: member?.id ?? null,
      });

      const requesterName = session?.memberName || member?.name || 'agent';
      const ticket = engine.createApprovalTicket({
        projectId: item.projectId,
        itemId: item.id,
        packId: 'ctf',
        kind: CTF_FLAG_APPROVAL_KIND,
        title: `Approve low-attempt flag submit for ${item.slug} (${attemptsRemaining} left)`,
        summary: `Candidate ${maskFlagForUi(flag)} backed by artifact ${reproArtifact.filename} (${reproArtifact.id}). Only ${attemptsRemaining} attempt(s) remain.`,
        requestedBySessionId: session?.id ?? null,
        requestedByMemberId: member?.id ?? null,
        requesterName,
        payload: {
          submissionId: submissionRec.id,
          flag,
          flagPreview: maskFlagForUi(flag),
          reproArtifactId,
          attemptsRemaining,
        },
      });

      return {
        decision: 'PENDING_APPROVAL',
        reason: `attempts_remaining (${attemptsRemaining}) <= 3: queued Needs-You approval ticket ${ticket.id} for human operator review.`,
        submissionId: submissionRec.id,
        attemptsRemaining,
        ticket,
        item,
        envelope: buildEnv(),
      };
    }

    // 6. Medium low-attempts gate: attempts_remaining <= 10 -> requires independent verifier confirmation
    if (
      !input.bypassApproval &&
      attemptsRemaining !== null &&
      attemptsRemaining <= 10
    ) {
      const hasExplicitDistinctVerifier = (() => {
        const vid = input.verifiedBySessionId?.trim();
        if (!vid || vid === session?.id) return false;
        return engine.sessions.getById(vid) !== null;
      })();

      const priorDistinctSessionCandidate = priorForFlag.find(
        (r) =>
          r.status === 'NEEDS_VERIFICATION' &&
          r.createdBySessionId !== null &&
          r.createdBySessionId !== (session?.id ?? null),
      );

      const hasVerifiedArtifactByOther =
        reproArtifact.verified &&
        reproArtifact.verifiedBySessionId !== null &&
        reproArtifact.verifiedBySessionId !== (session?.id ?? null);

      const independentlyVerified =
        hasExplicitDistinctVerifier ||
        Boolean(priorDistinctSessionCandidate) ||
        hasVerifiedArtifactByOther;

      if (!independentlyVerified) {
        const pendingRec = engine.control.createPackRecord({
          packId: 'ctf',
          projectId: item.projectId,
          itemId: item.id,
          recordType: CTF_SUBMISSION_RECORD_TYPE,
          dedupKey: flag,
          status: 'NEEDS_VERIFICATION',
          payload: {
            flag,
            flagPreview: maskFlagForUi(flag),
            reproArtifactId,
            attemptsRemaining,
          },
          createdBySessionId: session?.id ?? null,
          createdByMemberId: member?.id ?? null,
        });

        engine.board.append({
          projectId: item.projectId,
          itemId: item.id,
          channel: 'main',
          kind: 'APPROVAL',
          authorSessionId: session?.id ?? null,
          authorMemberId: member?.id ?? null,
          authorName: session?.memberName || member?.name || 'governor',
          body: `[GOVERNOR] attempts_remaining=${attemptsRemaining} <= 10 for ${item.slug}: candidate ${maskFlagForUi(flag)} (repro=${reproArtifactId}) awaits confirmation from an independent verifier/session.`,
          metadata: { submissionId: pendingRec.id, reproArtifactId },
        });

        return {
          decision: 'NEEDS_VERIFICATION',
          reason: `attempts_remaining (${attemptsRemaining}) <= 10 requires independent verifier confirmation from a distinct session.`,
          submissionId: pendingRec.id,
          attemptsRemaining,
          item,
          envelope: buildEnv(),
        };
      }
    }

    // 7. Handle explicit platform rejection (`WRONG`)
    if (input.platformOutcome === 'WRONG') {
      const rejectedRec = engine.control.createPackRecord({
        packId: 'ctf',
        projectId: item.projectId,
        itemId: item.id,
        recordType: CTF_SUBMISSION_RECORD_TYPE,
        dedupKey: flag,
        status: 'REJECTED_WRONG',
        payload: {
          flag,
          flagPreview: maskFlagForUi(flag),
          reproArtifactId,
        },
        createdBySessionId: session?.id ?? null,
        createdByMemberId: member?.id ?? null,
      });

      let updatedItem = item;
      let nextAttempts = attemptsRemaining;
      if (attemptsRemaining !== null) {
        nextAttempts = Math.max(0, attemptsRemaining - 1);
        updatedItem = engine.workItems.updateFields(item.id, {
          metadata: { ...item.metadata, attempts_remaining: nextAttempts },
        });
      }

      return {
        decision: 'REJECTED_WRONG',
        reason: `Flag rejected by platform and recorded in rejected_flags dedup set.`,
        submissionId: rejectedRec.id,
        attemptsRemaining: nextAttempts,
        item: updatedItem,
        envelope: engine.buildEnvelopeForContext({
          projectId: updatedItem.projectId,
          itemId: updatedItem.id,
          sessionId: session?.id ?? null,
          nowMs: input.nowMs,
        }),
      };
    }

    // 8. ACCEPTED -> record submission, verify artifact, and atomically transition to SOLVED!
    const acceptedRec = engine.control.createPackRecord({
      packId: 'ctf',
      projectId: item.projectId,
      itemId: item.id,
      recordType: CTF_SUBMISSION_RECORD_TYPE,
      dedupKey: flag,
      status: 'ACCEPTED',
      payload: {
        flag,
        flagPreview: maskFlagForUi(flag),
        reproArtifactId,
        verifiedBySessionId: input.verifiedBySessionId ?? null,
      },
      createdBySessionId: session?.id ?? null,
      createdByMemberId: member?.id ?? null,
    });

    if (!reproArtifact.verified && session) {
      engine.stele.verifyArtifact(reproArtifact.id, session.id);
    }

    const terminalRes = engine.markWorkItemTerminal(item.id, {
      status: 'SOLVED',
      sessionId: session?.id ?? null,
      memberId: member?.id ?? null,
      reason: `Flag accepted (submission=${acceptedRec.id}, repro=${reproArtifact.id})`,
      metadata: {
        submissionId: acceptedRec.id,
        reproArtifactId: reproArtifact.id,
      },
      nowMs: input.nowMs,
    });

    return {
      decision: 'ACCEPTED',
      reason: `Flag accepted! Challenge "${terminalRes.item.slug}" is now SOLVED; all claims & target leases revoked and STOP_IMMEDIATELY broadcast.`,
      submissionId: acceptedRec.id,
      attemptsRemaining,
      item: terminalRes.item,
      revokedClaims: terminalRes.revokedClaims,
      revokedLeases: terminalRes.revokedLeases,
      envelope: terminalRes.envelope,
    };
  });
}

/**
 * Human 1-click "Mark Solved" helper (e.g. from Web War-Room UI or platform confirmation).
 */
export function markChallengeSolved(
  engine: SwarmEngine,
  input: {
    itemId: string;
    memberId?: string | null;
    actorLabel?: string;
    flag?: string;
    reason?: string;
    nowMs?: number;
  },
): {
  item: WorkItem;
  revokedClaims: number;
  revokedLeases: number;
  envelope: EnvelopeHeader;
} {
  return engine.db.inImmediateTransaction(() => {
    const item = engine.workItems.getById(input.itemId);
    if (!item) throw new NotFoundError(`Challenge WorkItem not found: ${input.itemId}`);

    if (input.flag?.trim()) {
      engine.control.createPackRecord({
        packId: 'ctf',
        projectId: item.projectId,
        itemId: item.id,
        recordType: CTF_SUBMISSION_RECORD_TYPE,
        dedupKey: input.flag.trim(),
        status: 'ACCEPTED',
        payload: {
          flag: input.flag.trim(),
          flagPreview: maskFlagForUi(input.flag.trim()),
          manualMarkSolved: true,
        },
        createdByMemberId: input.memberId ?? null,
      });
    }

    const res = engine.markWorkItemTerminal(item.id, {
      status: 'SOLVED',
      memberId: input.memberId ?? null,
      actorLabel: input.actorLabel,
      reason: input.reason ?? 'Marked SOLVED by human operator',
      nowMs: input.nowMs,
    });

    return {
      item: res.item,
      revokedClaims: res.revokedClaims,
      revokedLeases: res.revokedLeases,
      envelope: res.envelope,
    };
  });
}

/**
 * Records a rejected flag explicitly (e.g., operator clicked "Wrong Flag" after platform submission).
 */
export function recordRejectedFlag(
  engine: SwarmEngine,
  input: {
    itemId: string;
    flag: string;
    sessionId?: string | null;
    memberId?: string | null;
    reason?: string;
  },
): { record: PackRecord; item: WorkItem; attemptsRemaining: number | null } {
  const flag = input.flag.trim();
  if (!flag) throw new ValidationError('flag is required');

  return engine.db.inImmediateTransaction(() => {
    const item = engine.workItems.getById(input.itemId);
    if (!item) throw new NotFoundError(`Challenge WorkItem not found: ${input.itemId}`);

    const record = engine.control.createPackRecord({
      packId: 'ctf',
      projectId: item.projectId,
      itemId: item.id,
      recordType: CTF_SUBMISSION_RECORD_TYPE,
      dedupKey: flag,
      status: 'REJECTED_WRONG',
      payload: {
        flag,
        flagPreview: maskFlagForUi(flag),
        reason: input.reason ?? 'Rejected by platform',
      },
      createdBySessionId: input.sessionId ?? null,
      createdByMemberId: input.memberId ?? null,
    });

    const currentAttempts = readAttemptsRemaining(item);
    let updatedItem = item;
    let nextAttempts = currentAttempts;
    if (currentAttempts !== null) {
      nextAttempts = Math.max(0, currentAttempts - 1);
      updatedItem = engine.workItems.updateFields(item.id, {
        metadata: { ...item.metadata, attempts_remaining: nextAttempts },
      });
    }

    return { record, item: updatedItem, attemptsRemaining: nextAttempts };
  });
}

export function listFlagSubmissions(
  engine: SwarmEngine,
  itemId: string,
): CtfFlagSubmissionRecord[] {
  const records = engine.control.listPackRecords({
    packId: 'ctf',
    itemId,
    recordType: CTF_SUBMISSION_RECORD_TYPE,
  });
  return records.map((record) => ({
    record,
    flag: typeof record.payload.flag === 'string' ? record.payload.flag : record.dedupKey ?? '',
    reproArtifactId:
      typeof record.payload.reproArtifactId === 'string' ? record.payload.reproArtifactId : null,
    status: record.status,
  }));
}
