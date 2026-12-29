import type { SwarmDb } from '../sqlite.js';
import {
  NotFoundError,
  type ReliabilityTier,
  type Session,
  type SessionRole,
  type SessionStatus,
} from '../../types.js';
import { newId, nowIso, parseCsvOrArray, safeJsonParse } from '../../utils.js';

interface SessionRow {
  id: string;
  member_id: string;
  member_name: string;
  project_id: string | null;
  item_id: string | null;
  host: string;
  os: string;
  harness: string;
  model: string;
  reliability_tier: ReliabilityTier;
  role: SessionRole;
  capabilities_json: string;
  status: SessionStatus;
  step_count: number;
  max_steps: number | null;
  max_duration_sec: number | null;
  last_seen_seq: number;
  started_at: string;
  last_heartbeat_at: string;
  stopped_at: string | null;
  [key: string]: unknown;
}

function mapSession(row: SessionRow): Session {
  return {
    id: row.id,
    memberId: row.member_id,
    memberName: row.member_name,
    projectId: row.project_id,
    itemId: row.item_id,
    host: row.host,
    os: row.os,
    harness: row.harness,
    model: row.model,
    reliabilityTier: row.reliability_tier,
    role: row.role,
    capabilities: safeJsonParse<string[]>(row.capabilities_json, []),
    status: row.status,
    stepCount: row.step_count,
    maxSteps: row.max_steps,
    maxDurationSec: row.max_duration_sec,
    lastSeenSeq: row.last_seen_seq,
    startedAt: row.started_at,
    lastHeartbeatAt: row.last_heartbeat_at,
    stoppedAt: row.stopped_at,
  };
}

export interface RegisterSessionRowInput {
  id?: string;
  memberId: string;
  memberName: string;
  projectId?: string | null;
  itemId?: string | null;
  host?: string;
  os?: string;
  harness?: string;
  model?: string;
  reliabilityTier?: ReliabilityTier;
  role?: SessionRole;
  capabilities?: string[] | string;
  maxSteps?: number | null;
  maxDurationSec?: number | null;
}

function normalizeCapabilities(raw?: string[] | string): string[] {
  return parseCsvOrArray(raw).map((c) => c.toLowerCase());
}

export class SessionsRepo {
  constructor(private readonly db: SwarmDb) {}

  register(input: RegisterSessionRowInput): Session {
    const now = nowIso();
    const id = input.id?.trim() || newId('ses');
    return this.db.inImmediateTransaction(() => {
      const existing = this.getById(id);
      if (existing) {
        const nextCaps =
          input.capabilities !== undefined
            ? normalizeCapabilities(input.capabilities)
            : existing.capabilities;
        this.db.run(
          `UPDATE sessions
           SET project_id = COALESCE(?, project_id),
               item_id = COALESCE(?, item_id),
               host = ?,
               os = ?,
               harness = ?,
               model = ?,
               reliability_tier = ?,
               role = ?,
               capabilities_json = ?,
               status = 'ACTIVE',
               max_steps = COALESCE(?, max_steps),
               max_duration_sec = COALESCE(?, max_duration_sec),
               last_heartbeat_at = ?,
               stopped_at = NULL
           WHERE id = ?`,
          input.projectId ?? null,
          input.itemId ?? null,
          input.host?.trim() || existing.host,
          input.os?.trim() || existing.os,
          input.harness?.trim() || existing.harness,
          input.model?.trim() || existing.model,
          input.reliabilityTier ?? existing.reliabilityTier,
          input.role ?? existing.role,
          JSON.stringify(nextCaps),
          input.maxSteps ?? null,
          input.maxDurationSec ?? null,
          now,
          id,
        );
        return this.getById(id)!;
      }

      const capabilities = normalizeCapabilities(input.capabilities);
      this.db.run(
        `INSERT INTO sessions (
          id, member_id, member_name, project_id, item_id, host, os, harness, model,
          reliability_tier, role, capabilities_json, status, step_count, max_steps, max_duration_sec,
          last_seen_seq, started_at, last_heartbeat_at, stopped_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', 0, ?, ?, 0, ?, ?, NULL)`,
        id,
        input.memberId,
        input.memberName,
        input.projectId ?? null,
        input.itemId ?? null,
        input.host?.trim() || 'local',
        input.os?.trim() || process.platform,
        input.harness?.trim() || 'unknown',
        input.model?.trim() || 'unknown',
        input.reliabilityTier ?? 'standard',
        input.role ?? 'solver',
        JSON.stringify(capabilities),
        input.maxSteps ?? null,
        input.maxDurationSec ?? null,
        now,
        now,
      );
      return this.getById(id)!;
    });
  }

  getById(id: string): Session | null {
    const row = this.db.get<SessionRow>(`SELECT * FROM sessions WHERE id = ?`, id);
    return row ? mapSession(row) : null;
  }

  touch(
    sessionId: string,
    opts: {
      incrementSteps?: number;
      projectId?: string | null;
      itemId?: string | null;
      lastSeenSeq?: number;
      capabilities?: string[] | string;
      nowMs?: number;
    } = {},
  ): Session {
    const existing = this.getById(sessionId);
    if (!existing) throw new NotFoundError(`Session not found: ${sessionId}`);
    const now = nowIso(opts.nowMs);
    const inc = opts.incrementSteps ?? 0;
    const nextSeq =
      opts.lastSeenSeq !== undefined
        ? Math.max(existing.lastSeenSeq, opts.lastSeenSeq)
        : existing.lastSeenSeq;
    const nextCaps =
      opts.capabilities !== undefined
        ? [...new Set([...existing.capabilities, ...normalizeCapabilities(opts.capabilities)])]
        : existing.capabilities;

    this.db.run(
      `UPDATE sessions
       SET step_count = step_count + ?,
           project_id = COALESCE(?, project_id),
           item_id = COALESCE(?, item_id),
           last_seen_seq = ?,
           capabilities_json = ?,
           last_heartbeat_at = ?
       WHERE id = ?`,
      inc,
      opts.projectId ?? null,
      opts.itemId ?? null,
      nextSeq,
      JSON.stringify(nextCaps),
      now,
      sessionId,
    );
    return this.getById(sessionId)!;
  }

  markStopped(sessionId: string): Session {
    const existing = this.getById(sessionId);
    if (!existing) throw new NotFoundError(`Session not found: ${sessionId}`);
    const now = nowIso();
    this.db.run(
      `UPDATE sessions SET status = 'STOPPED', stopped_at = ?, last_heartbeat_at = ? WHERE id = ?`,
      now,
      now,
      sessionId,
    );
    return this.getById(sessionId)!;
  }

  listByProject(projectId: string, activeOnly = false): Session[] {
    const sql = activeOnly
      ? `SELECT * FROM sessions WHERE project_id = ? AND status = 'ACTIVE' ORDER BY last_heartbeat_at DESC`
      : `SELECT * FROM sessions WHERE project_id = ? ORDER BY last_heartbeat_at DESC`;
    return this.db.all<SessionRow>(sql, projectId).map(mapSession);
  }

  listByItem(itemId: string, activeOnly = false): Session[] {
    const sql = activeOnly
      ? `SELECT * FROM sessions WHERE item_id = ? AND status = 'ACTIVE' ORDER BY last_heartbeat_at DESC`
      : `SELECT * FROM sessions WHERE item_id = ? ORDER BY last_heartbeat_at DESC`;
    return this.db.all<SessionRow>(sql, itemId).map(mapSession);
  }

  expireStale(staleAfterSec: number, nowMs = Date.now()): number {
    const cutoff = new Date(nowMs - staleAfterSec * 1000).toISOString();
    const res = this.db.run(
      `UPDATE sessions SET status = 'EXPIRED' WHERE status = 'ACTIVE' AND last_heartbeat_at <= ?`,
      cutoff,
    );
    return res.changes;
  }
}
