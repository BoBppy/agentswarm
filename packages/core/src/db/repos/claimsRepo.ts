import type { SwarmDb } from '../sqlite.js';
import {
  ClaimConflictError,
  NotFoundError,
  ResourceLeaseConflictError,
  ValidationError,
  type Claim,
  type ClaimMode,
  type ClaimOutcome,
  type ClaimStatus,
  type ResourceLease,
  type ResourceLeaseStatus,
} from '../../types.js';
import { addSecondsIso, newId, nowIso, safeJsonParse } from '../../utils.js';

interface ClaimRow {
  id: string;
  project_id: string;
  item_id: string;
  scope_key: string;
  mode: ClaimMode;
  session_id: string;
  member_id: string;
  member_name: string;
  resource_lease_id: string | null;
  status: ClaimStatus;
  outcome: ClaimOutcome | null;
  exact_blocker: string | null;
  handover_note: string | null;
  ttl_sec: number;
  expires_at: string;
  created_at: string;
  updated_at: string;
  released_at: string | null;
  [key: string]: unknown;
}

interface ResourceLeaseRow {
  id: string;
  project_id: string;
  item_id: string;
  resource_key: string;
  resource_type: string;
  endpoint: string | null;
  session_id: string;
  member_id: string;
  member_name: string;
  status: ResourceLeaseStatus;
  ttl_sec: number;
  max_uses: number | null;
  uses_count: number;
  metadata_json: string;
  expires_at: string;
  created_at: string;
  updated_at: string;
  released_at: string | null;
  [key: string]: unknown;
}

function mapClaim(row: ClaimRow): Claim {
  return {
    id: row.id,
    projectId: row.project_id,
    itemId: row.item_id,
    scopeKey: row.scope_key,
    mode: row.mode,
    sessionId: row.session_id,
    memberId: row.member_id,
    memberName: row.member_name,
    resourceLeaseId: row.resource_lease_id,
    status: row.status,
    outcome: row.outcome,
    exactBlocker: row.exact_blocker,
    handoverNote: row.handover_note ?? null,
    ttlSec: row.ttl_sec,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    releasedAt: row.released_at,
  };
}

function mapLease(row: ResourceLeaseRow): ResourceLease {
  return {
    id: row.id,
    projectId: row.project_id,
    itemId: row.item_id,
    resourceKey: row.resource_key,
    resourceType: row.resource_type,
    endpoint: row.endpoint,
    sessionId: row.session_id,
    memberId: row.member_id,
    memberName: row.member_name,
    status: row.status,
    ttlSec: row.ttl_sec,
    maxUses: row.max_uses,
    usesCount: row.uses_count,
    metadata: safeJsonParse<Record<string, unknown>>(row.metadata_json, {}),
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    releasedAt: row.released_at,
  };
}

export class ClaimsRepo {
  constructor(private readonly db: SwarmDb) {}

  cleanupExpired(nowMs = Date.now()): { expiredClaims: number; expiredLeases: number } {
    const now = nowIso(nowMs);
    const claimsRes = this.db.run(
      `UPDATE claims
       SET status = 'EXPIRED', updated_at = ?, released_at = ?
       WHERE status = 'ACTIVE' AND expires_at <= ?`,
      now,
      now,
      now,
    );
    const leasesRes = this.db.run(
      `UPDATE resource_leases
       SET status = 'EXPIRED', updated_at = ?, released_at = ?
       WHERE status = 'ACTIVE' AND expires_at <= ?`,
      now,
      now,
      now,
    );
    return {
      expiredClaims: claimsRes.changes,
      expiredLeases: leasesRes.changes,
    };
  }

  acquireClaim(input: {
    projectId: string;
    itemId: string;
    scopeKey: string;
    mode: ClaimMode;
    sessionId: string;
    memberId: string;
    memberName: string;
    resourceLeaseId?: string | null;
    ttlSec?: number;
    nowMs?: number;
  }): Claim {
    const scopeKey = input.scopeKey.trim();
    if (!scopeKey) throw new ValidationError('Claim scopeKey is required');
    const ttlSec = Math.max(10, Math.min(3600, Math.floor(input.ttlSec ?? 300)));
    const nowMs = input.nowMs ?? Date.now();
    const now = nowIso(nowMs);
    const expiresAt = addSecondsIso(nowMs, ttlSec);

    return this.db.inImmediateTransaction(() => {
      this.cleanupExpired(nowMs);

      const active = this.db
        .all<ClaimRow>(
          `SELECT * FROM claims
           WHERE item_id = ? AND scope_key = ? AND status = 'ACTIVE'
           ORDER BY created_at ASC`,
          input.itemId,
          scopeKey,
        )
        .map(mapClaim);

      // Same session already holds this scope -> idempotently renew
      const ownExisting = active.find((c) => c.sessionId === input.sessionId);
      if (ownExisting) {
        if (input.mode === 'EXCLUSIVE' && active.some((c) => c.sessionId !== input.sessionId)) {
          throw new ClaimConflictError(
            `Scope "${scopeKey}" has other active holders and cannot be upgraded to EXCLUSIVE`,
            active.filter((c) => c.sessionId !== input.sessionId),
          );
        }
        this.db.run(
          `UPDATE claims
           SET mode = ?, ttl_sec = ?, expires_at = ?, resource_lease_id = COALESCE(?, resource_lease_id), updated_at = ?
           WHERE id = ?`,
          input.mode,
          ttlSec,
          expiresAt,
          input.resourceLeaseId ?? null,
          now,
          ownExisting.id,
        );
        return this.getClaimById(ownExisting.id)!;
      }

      const others = active.filter((c) => c.sessionId !== input.sessionId);
      if (others.length > 0) {
        const hasExclusive = others.some((c) => c.mode === 'EXCLUSIVE');
        if (input.mode === 'EXCLUSIVE' || hasExclusive) {
          const holderDesc = others.map((c) => `${c.memberName}(${c.sessionId})`).join(', ');
          throw new ClaimConflictError(
            `Scope "${scopeKey}" is already claimed by ${holderDesc}`,
            others,
          );
        }
      }

      const id = newId('clm');
      this.db.run(
        `INSERT INTO claims (
          id, project_id, item_id, scope_key, mode, session_id, member_id, member_name,
          resource_lease_id, status, outcome, exact_blocker, handover_note, ttl_sec, expires_at,
          created_at, updated_at, released_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', NULL, NULL, NULL, ?, ?, ?, ?, NULL)`,
        id,
        input.projectId,
        input.itemId,
        scopeKey,
        input.mode,
        input.sessionId,
        input.memberId,
        input.memberName,
        input.resourceLeaseId ?? null,
        ttlSec,
        expiresAt,
        now,
        now,
      );
      return this.getClaimById(id)!;
    });
  }

  renewClaim(claimId: string, nowMs = Date.now()): Claim | null {
    return this.db.inImmediateTransaction(() => {
      this.cleanupExpired(nowMs);
      const existing = this.getClaimById(claimId);
      if (!existing || existing.status !== 'ACTIVE') return null;
      const now = nowIso(nowMs);
      const expiresAt = addSecondsIso(nowMs, existing.ttlSec);
      this.db.run(
        `UPDATE claims SET expires_at = ?, updated_at = ? WHERE id = ?`,
        expiresAt,
        now,
        claimId,
      );
      return this.getClaimById(claimId)!;
    });
  }

  releaseClaim(input: {
    claimId: string;
    outcome: ClaimOutcome;
    exactBlocker?: string | null;
    handoverNote?: string | null;
    nowMs?: number;
  }): Claim {
    const nowMs = input.nowMs ?? Date.now();
    const now = nowIso(nowMs);
    return this.db.inImmediateTransaction(() => {
      const existing = this.getClaimById(input.claimId);
      if (!existing) throw new NotFoundError(`Claim not found: ${input.claimId}`);
      if (existing.status === 'ACTIVE') {
        this.db.run(
          `UPDATE claims
           SET status = 'RELEASED', outcome = ?, exact_blocker = ?, handover_note = ?, updated_at = ?, released_at = ?
           WHERE id = ?`,
          input.outcome,
          input.exactBlocker?.trim() || null,
          input.handoverNote?.trim() || null,
          now,
          now,
          input.claimId,
        );
        if (existing.resourceLeaseId) {
          this.releaseResourceLease(existing.resourceLeaseId, nowMs);
        }
      }
      return this.getClaimById(input.claimId)!;
    });
  }

  listHandoverClaimsForItem(itemId: string, limit = 5): Claim[] {
    return this.db
      .all<ClaimRow>(
        `SELECT * FROM claims
         WHERE item_id = ?
           AND status = 'RELEASED'
           AND outcome IN ('PARKED', 'REFUSED_BY_FILTER')
           AND (
             (handover_note IS NOT NULL AND handover_note <> '')
             OR (exact_blocker IS NOT NULL AND exact_blocker <> '')
           )
         ORDER BY released_at DESC
         LIMIT ?`,
        itemId,
        Math.max(1, Math.min(20, limit)),
      )
      .map(mapClaim);
  }

  revokeAllForItem(itemId: string, nowMs = Date.now()): { revokedClaims: number; revokedLeases: number } {
    const now = nowIso(nowMs);
    return this.db.inImmediateTransaction(() => {
      const c = this.db.run(
        `UPDATE claims SET status = 'REVOKED', updated_at = ?, released_at = ?
         WHERE item_id = ? AND status = 'ACTIVE'`,
        now,
        now,
        itemId,
      );
      const l = this.db.run(
        `UPDATE resource_leases SET status = 'REVOKED', updated_at = ?, released_at = ?
         WHERE item_id = ? AND status = 'ACTIVE'`,
        now,
        now,
        itemId,
      );
      return { revokedClaims: c.changes, revokedLeases: l.changes };
    });
  }

  releaseAllForSession(sessionId: string, nowMs = Date.now()): void {
    const now = nowIso(nowMs);
    this.db.inImmediateTransaction(() => {
      this.db.run(
        `UPDATE claims SET status = 'RELEASED', outcome = COALESCE(outcome, 'PARKED'), updated_at = ?, released_at = ?
         WHERE session_id = ? AND status = 'ACTIVE'`,
        now,
        now,
        sessionId,
      );
      this.db.run(
        `UPDATE resource_leases SET status = 'RELEASED', updated_at = ?, released_at = ?
         WHERE session_id = ? AND status = 'ACTIVE'`,
        now,
        now,
        sessionId,
      );
    });
  }

  getClaimById(id: string): Claim | null {
    const row = this.db.get<ClaimRow>(`SELECT * FROM claims WHERE id = ?`, id);
    return row ? mapClaim(row) : null;
  }

  listClaimsForItem(itemId: string, activeOnly = true, nowMs = Date.now()): Claim[] {
    this.cleanupExpired(nowMs);
    const sql = activeOnly
      ? `SELECT * FROM claims WHERE item_id = ? AND status = 'ACTIVE' ORDER BY created_at ASC`
      : `SELECT * FROM claims WHERE item_id = ? ORDER BY created_at DESC`;
    return this.db.all<ClaimRow>(sql, itemId).map(mapClaim);
  }

  listActiveClaimsForSession(sessionId: string, itemId?: string, nowMs = Date.now()): Claim[] {
    this.cleanupExpired(nowMs);
    if (itemId) {
      return this.db
        .all<ClaimRow>(
          `SELECT * FROM claims WHERE session_id = ? AND item_id = ? AND status = 'ACTIVE' ORDER BY expires_at DESC`,
          sessionId,
          itemId,
        )
        .map(mapClaim);
    }
    return this.db
      .all<ClaimRow>(
        `SELECT * FROM claims WHERE session_id = ? AND status = 'ACTIVE' ORDER BY expires_at DESC`,
        sessionId,
      )
      .map(mapClaim);
  }

  // ---- Generic Resource Leases ----

  acquireResourceLease(input: {
    projectId: string;
    itemId: string;
    resourceKey: string;
    resourceType?: string;
    endpoint?: string | null;
    sessionId: string;
    memberId: string;
    memberName: string;
    ttlSec?: number;
    maxUses?: number | null;
    metadata?: Record<string, unknown>;
    nowMs?: number;
  }): ResourceLease {
    const resourceKey = input.resourceKey.trim();
    if (!resourceKey) throw new ValidationError('resourceKey is required');
    const ttlSec = Math.max(10, Math.min(3600, Math.floor(input.ttlSec ?? 180)));
    const nowMs = input.nowMs ?? Date.now();
    const now = nowIso(nowMs);
    const expiresAt = addSecondsIso(nowMs, ttlSec);

    return this.db.inImmediateTransaction(() => {
      this.cleanupExpired(nowMs);

      const existingRow = this.db.get<ResourceLeaseRow>(
        `SELECT * FROM resource_leases
         WHERE project_id = ? AND resource_key = ? AND status = 'ACTIVE'
         LIMIT 1`,
        input.projectId,
        resourceKey,
      );

      if (existingRow) {
        const existing = mapLease(existingRow);
        if (existing.sessionId === input.sessionId) {
          this.db.run(
            `UPDATE resource_leases
             SET ttl_sec = ?, expires_at = ?, updated_at = ?
             WHERE id = ?`,
            ttlSec,
            expiresAt,
            now,
            existing.id,
          );
          return this.getResourceLeaseById(existing.id)!;
        }
        throw new ResourceLeaseConflictError(
          `Resource "${resourceKey}" is exclusively leased by ${existing.memberName}(${existing.sessionId})`,
          existing,
        );
      }

      const id = newId('rls');
      this.db.run(
        `INSERT INTO resource_leases (
          id, project_id, item_id, resource_key, resource_type, endpoint,
          session_id, member_id, member_name, status, ttl_sec, max_uses, uses_count,
          metadata_json, expires_at, created_at, updated_at, released_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, 0, ?, ?, ?, ?, NULL)`,
        id,
        input.projectId,
        input.itemId,
        resourceKey,
        input.resourceType?.trim() || 'generic',
        input.endpoint ?? null,
        input.sessionId,
        input.memberId,
        input.memberName,
        ttlSec,
        input.maxUses ?? null,
        JSON.stringify(input.metadata ?? {}),
        expiresAt,
        now,
        now,
      );
      return this.getResourceLeaseById(id)!;
    });
  }

  consumeResourceLeaseUse(leaseId: string, sessionId: string, nowMs = Date.now()): {
    lease: ResourceLease;
    exhausted: boolean;
  } {
    return this.db.inImmediateTransaction(() => {
      this.cleanupExpired(nowMs);
      const existing = this.getResourceLeaseById(leaseId);
      if (!existing) throw new NotFoundError(`ResourceLease not found: ${leaseId}`);
      if (existing.status !== 'ACTIVE') {
        throw new ValidationError(`ResourceLease ${leaseId} is not ACTIVE (${existing.status})`);
      }
      if (existing.sessionId !== sessionId) {
        throw new ResourceLeaseConflictError(
          `ResourceLease ${leaseId} is owned by another session`,
          existing,
        );
      }
      const nextUses = existing.usesCount + 1;
      const exhausted = existing.maxUses !== null && nextUses >= existing.maxUses;
      const now = nowIso(nowMs);
      this.db.run(
        `UPDATE resource_leases
         SET uses_count = ?, status = ?, updated_at = ?, released_at = ?
         WHERE id = ?`,
        nextUses,
        exhausted ? 'RELEASED' : 'ACTIVE',
        now,
        exhausted ? now : null,
        leaseId,
      );
      return {
        lease: this.getResourceLeaseById(leaseId)!,
        exhausted,
      };
    });
  }

  releaseResourceLease(leaseId: string, nowMs = Date.now()): ResourceLease | null {
    const existing = this.getResourceLeaseById(leaseId);
    if (!existing) return null;
    if (existing.status !== 'ACTIVE') return existing;
    const now = nowIso(nowMs);
    this.db.run(
      `UPDATE resource_leases SET status = 'RELEASED', updated_at = ?, released_at = ? WHERE id = ?`,
      now,
      now,
      leaseId,
    );
    return this.getResourceLeaseById(leaseId)!;
  }

  getResourceLeaseById(id: string): ResourceLease | null {
    const row = this.db.get<ResourceLeaseRow>(`SELECT * FROM resource_leases WHERE id = ?`, id);
    return row ? mapLease(row) : null;
  }

  listResourceLeasesForItem(itemId: string, activeOnly = true, nowMs = Date.now()): ResourceLease[] {
    this.cleanupExpired(nowMs);
    const sql = activeOnly
      ? `SELECT * FROM resource_leases WHERE item_id = ? AND status = 'ACTIVE' ORDER BY created_at ASC`
      : `SELECT * FROM resource_leases WHERE item_id = ? ORDER BY created_at DESC`;
    return this.db.all<ResourceLeaseRow>(sql, itemId).map(mapLease);
  }
}
