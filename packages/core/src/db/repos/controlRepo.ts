import type { SwarmDb } from '../sqlite.js';
import {
  NotFoundError,
  type ApprovalStatus,
  type ApprovalTicket,
  type Directive,
  type DirectiveKind,
  type DirectiveStatus,
  type PackRecord,
} from '../../types.js';
import { newId, nowIso, safeJsonParse } from '../../utils.js';

interface DirectiveRow {
  id: string;
  project_id: string;
  item_id: string | null;
  target_session_id: string | null;
  kind: DirectiveKind;
  reason: string;
  issued_by: string;
  status: DirectiveStatus;
  metadata_json: string;
  created_at: string;
  delivered_at: string | null;
  acked_at: string | null;
  [key: string]: unknown;
}

interface ApprovalRow {
  id: string;
  project_id: string;
  item_id: string;
  pack_id: string;
  kind: string;
  title: string;
  summary: string;
  requested_by_session_id: string | null;
  requested_by_member_id: string | null;
  requester_name: string;
  status: ApprovalStatus;
  payload_json: string;
  resolution_note: string | null;
  resolved_by_member_id: string | null;
  resolved_at: string | null;
  created_at: string;
  updated_at: string;
  [key: string]: unknown;
}

interface PackRecordRow {
  id: string;
  pack_id: string;
  project_id: string;
  item_id: string | null;
  record_type: string;
  dedup_key: string | null;
  status: string;
  payload_json: string;
  created_by_session_id: string | null;
  created_by_member_id: string | null;
  created_at: string;
  updated_at: string;
  [key: string]: unknown;
}

function mapDirective(row: DirectiveRow): Directive {
  return {
    id: row.id,
    projectId: row.project_id,
    itemId: row.item_id,
    targetSessionId: row.target_session_id,
    kind: row.kind,
    reason: row.reason,
    issuedBy: row.issued_by,
    status: row.status,
    metadata: safeJsonParse<Record<string, unknown>>(row.metadata_json, {}),
    createdAt: row.created_at,
    deliveredAt: row.delivered_at,
    ackedAt: row.acked_at,
  };
}

function mapApproval(row: ApprovalRow): ApprovalTicket {
  return {
    id: row.id,
    projectId: row.project_id,
    itemId: row.item_id,
    packId: row.pack_id,
    kind: row.kind,
    title: row.title,
    summary: row.summary,
    requestedBySessionId: row.requested_by_session_id,
    requestedByMemberId: row.requested_by_member_id,
    requesterName: row.requester_name,
    status: row.status,
    payload: safeJsonParse<Record<string, unknown>>(row.payload_json, {}),
    resolutionNote: row.resolution_note,
    resolvedByMemberId: row.resolved_by_member_id,
    resolvedAt: row.resolved_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapPackRecord(row: PackRecordRow): PackRecord {
  return {
    id: row.id,
    packId: row.pack_id,
    projectId: row.project_id,
    itemId: row.item_id,
    recordType: row.record_type,
    dedupKey: row.dedup_key,
    status: row.status,
    payload: safeJsonParse<Record<string, unknown>>(row.payload_json, {}),
    createdBySessionId: row.created_by_session_id,
    createdByMemberId: row.created_by_member_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class ControlRepo {
  constructor(private readonly db: SwarmDb) {}

  // ---- Directives ----

  issueDirective(input: {
    projectId: string;
    itemId?: string | null;
    targetSessionId?: string | null;
    kind: DirectiveKind;
    reason?: string;
    issuedBy?: string;
    metadata?: Record<string, unknown>;
  }): Directive {
    const id = newId('dir');
    const now = nowIso();
    this.db.run(
      `INSERT INTO directives (
        id, project_id, item_id, target_session_id, kind, reason, issued_by,
        status, metadata_json, created_at, delivered_at, acked_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, NULL, NULL)`,
      id,
      input.projectId,
      input.itemId ?? null,
      input.targetSessionId ?? null,
      input.kind,
      input.reason?.trim() ?? '',
      input.issuedBy?.trim() || 'system',
      JSON.stringify(input.metadata ?? {}),
      now,
    );
    return this.getDirectiveById(id)!;
  }

  getDirectiveById(id: string): Directive | null {
    const row = this.db.get<DirectiveRow>(`SELECT * FROM directives WHERE id = ?`, id);
    return row ? mapDirective(row) : null;
  }

  listActiveDirectivesForContext(opts: {
    projectId: string;
    itemId?: string | null;
    sessionId?: string | null;
  }): Directive[] {
    const conditions: string[] = [
      'project_id = ?',
      `status IN ('PENDING', 'DELIVERED')`,
    ];
    const params: string[] = [opts.projectId];

    if (opts.itemId) {
      conditions.push('(item_id IS NULL OR item_id = ?)');
      params.push(opts.itemId);
    } else {
      conditions.push('item_id IS NULL');
    }

    if (opts.sessionId) {
      conditions.push('(target_session_id IS NULL OR target_session_id = ?)');
      params.push(opts.sessionId);
    } else {
      conditions.push('target_session_id IS NULL');
    }

    return this.db
      .all<DirectiveRow>(
        `SELECT * FROM directives WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC`,
        ...params,
      )
      .map(mapDirective);
  }

  listDirectives(opts: {
    projectId?: string;
    itemId?: string;
    targetSessionId?: string;
    status?: DirectiveStatus;
  }): Directive[] {
    const conditions: string[] = ['1 = 1'];
    const params: string[] = [];
    if (opts.projectId) {
      conditions.push('project_id = ?');
      params.push(opts.projectId);
    }
    if (opts.itemId) {
      conditions.push('item_id = ?');
      params.push(opts.itemId);
    }
    if (opts.targetSessionId) {
      conditions.push('target_session_id = ?');
      params.push(opts.targetSessionId);
    }
    if (opts.status) {
      conditions.push('status = ?');
      params.push(opts.status);
    }
    return this.db
      .all<DirectiveRow>(
        `SELECT * FROM directives WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC`,
        ...params,
      )
      .map(mapDirective);
  }

  ackDirective(directiveId: string): Directive {
    const existing = this.getDirectiveById(directiveId);
    if (!existing) throw new NotFoundError(`Directive not found: ${directiveId}`);
    const now = nowIso();
    this.db.run(
      `UPDATE directives SET status = 'ACKED', acked_at = ?, delivered_at = COALESCE(delivered_at, ?) WHERE id = ?`,
      now,
      now,
      directiveId,
    );
    return this.getDirectiveById(directiveId)!;
  }

  // ---- Approval Tickets (Needs-You Inbox) ----

  createApproval(input: {
    projectId: string;
    itemId: string;
    packId: string;
    kind: string;
    title: string;
    summary: string;
    requestedBySessionId?: string | null;
    requestedByMemberId?: string | null;
    requesterName: string;
    payload?: Record<string, unknown>;
  }): ApprovalTicket {
    const id = newId('apr');
    const now = nowIso();
    this.db.run(
      `INSERT INTO approval_tickets (
        id, project_id, item_id, pack_id, kind, title, summary,
        requested_by_session_id, requested_by_member_id, requester_name,
        status, payload_json, resolution_note, resolved_by_member_id, resolved_at,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_APPROVAL', ?, NULL, NULL, NULL, ?, ?)`,
      id,
      input.projectId,
      input.itemId,
      input.packId,
      input.kind,
      input.title.trim(),
      input.summary.trim(),
      input.requestedBySessionId ?? null,
      input.requestedByMemberId ?? null,
      input.requesterName,
      JSON.stringify(input.payload ?? {}),
      now,
      now,
    );
    return this.getApprovalById(id)!;
  }

  getApprovalById(id: string): ApprovalTicket | null {
    const row = this.db.get<ApprovalRow>(`SELECT * FROM approval_tickets WHERE id = ?`, id);
    return row ? mapApproval(row) : null;
  }

  resolveApproval(
    ticketId: string,
    opts: {
      decision: 'APPROVED' | 'REJECTED';
      resolvedByMemberId?: string | null;
      resolutionNote?: string | null;
    },
  ): ApprovalTicket {
    const existing = this.getApprovalById(ticketId);
    if (!existing) throw new NotFoundError(`ApprovalTicket not found: ${ticketId}`);
    const now = nowIso();
    this.db.run(
      `UPDATE approval_tickets
       SET status = ?, resolved_by_member_id = ?, resolution_note = ?, resolved_at = ?, updated_at = ?
       WHERE id = ?`,
      opts.decision,
      opts.resolvedByMemberId ?? null,
      opts.resolutionNote?.trim() || null,
      now,
      now,
      ticketId,
    );
    return this.getApprovalById(ticketId)!;
  }

  listApprovals(opts: {
    projectId?: string;
    itemId?: string;
    status?: ApprovalStatus;
  } = {}): ApprovalTicket[] {
    const conditions: string[] = ['1 = 1'];
    const params: string[] = [];
    if (opts.projectId) {
      conditions.push('project_id = ?');
      params.push(opts.projectId);
    }
    if (opts.itemId) {
      conditions.push('item_id = ?');
      params.push(opts.itemId);
    }
    if (opts.status) {
      conditions.push('status = ?');
      params.push(opts.status);
    }
    return this.db
      .all<ApprovalRow>(
        `SELECT * FROM approval_tickets WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC`,
        ...params,
      )
      .map(mapApproval);
  }

  // ---- Generic Pack Records ----

  createPackRecord(input: {
    packId: string;
    projectId: string;
    itemId?: string | null;
    recordType: string;
    dedupKey?: string | null;
    status?: string;
    payload?: Record<string, unknown>;
    createdBySessionId?: string | null;
    createdByMemberId?: string | null;
  }): PackRecord {
    const id = newId('pkr');
    const now = nowIso();
    this.db.run(
      `INSERT INTO pack_records (
        id, pack_id, project_id, item_id, record_type, dedup_key, status,
        payload_json, created_by_session_id, created_by_member_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.packId,
      input.projectId,
      input.itemId ?? null,
      input.recordType,
      input.dedupKey ?? null,
      input.status ?? 'ACTIVE',
      JSON.stringify(input.payload ?? {}),
      input.createdBySessionId ?? null,
      input.createdByMemberId ?? null,
      now,
      now,
    );
    return this.getPackRecordById(id)!;
  }

  updatePackRecord(
    id: string,
    patch: { status?: string; payload?: Record<string, unknown> },
  ): PackRecord {
    const existing = this.getPackRecordById(id);
    if (!existing) throw new NotFoundError(`PackRecord not found: ${id}`);
    const now = nowIso();
    const nextPayload = patch.payload ? { ...existing.payload, ...patch.payload } : existing.payload;
    this.db.run(
      `UPDATE pack_records SET status = ?, payload_json = ?, updated_at = ? WHERE id = ?`,
      patch.status ?? existing.status,
      JSON.stringify(nextPayload),
      now,
      id,
    );
    return this.getPackRecordById(id)!;
  }

  getPackRecordById(id: string): PackRecord | null {
    const row = this.db.get<PackRecordRow>(`SELECT * FROM pack_records WHERE id = ?`, id);
    return row ? mapPackRecord(row) : null;
  }

  listPackRecords(opts: {
    packId: string;
    projectId?: string;
    itemId?: string;
    recordType?: string;
    dedupKey?: string;
    status?: string;
  }): PackRecord[] {
    const conditions: string[] = ['pack_id = ?'];
    const params: string[] = [opts.packId];
    if (opts.projectId) {
      conditions.push('project_id = ?');
      params.push(opts.projectId);
    }
    if (opts.itemId) {
      conditions.push('item_id = ?');
      params.push(opts.itemId);
    }
    if (opts.recordType) {
      conditions.push('record_type = ?');
      params.push(opts.recordType);
    }
    if (opts.dedupKey !== undefined) {
      conditions.push('dedup_key = ?');
      params.push(opts.dedupKey);
    }
    if (opts.status) {
      conditions.push('status = ?');
      params.push(opts.status);
    }
    return this.db
      .all<PackRecordRow>(
        `SELECT * FROM pack_records WHERE ${conditions.join(' AND ')} ORDER BY created_at ASC`,
        ...params,
      )
      .map(mapPackRecord);
  }
}
