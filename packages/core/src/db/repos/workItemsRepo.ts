import type { SwarmDb } from '../sqlite.js';
import {
  NotFoundError,
  ValidationError,
  type AttachmentManifestEntry,
  type WorkItem,
} from '../../types.js';
import { newId, normalizeEndpoint, normalizeSlug, nowIso, safeJsonParse } from '../../utils.js';

interface WorkItemRow {
  id: string;
  project_id: string;
  slug: string;
  aliases_json: string;
  title: string;
  category: string;
  description: string;
  status: string;
  is_terminal: number;
  postmortem_open: number;
  postmortem_scopes_json: string;
  version: number;
  attachments_json: string;
  endpoints_json: string;
  metadata_json: string;
  solved_by_session_id: string | null;
  solved_by_member_id: string | null;
  solved_by_label: string | null;
  solved_at: string | null;
  created_at: string;
  updated_at: string;
  [key: string]: unknown;
}

function mapWorkItem(row: WorkItemRow): WorkItem {
  return {
    id: row.id,
    projectId: row.project_id,
    slug: row.slug,
    aliases: safeJsonParse<string[]>(row.aliases_json, []),
    title: row.title,
    category: row.category,
    description: row.description,
    status: row.status,
    isTerminal: row.is_terminal === 1,
    postmortemOpen: row.postmortem_open === 1,
    postmortemScopes: safeJsonParse<string[]>(row.postmortem_scopes_json, []),
    version: row.version,
    attachments: safeJsonParse<AttachmentManifestEntry[]>(row.attachments_json, []),
    endpoints: safeJsonParse<string[]>(row.endpoints_json, []),
    metadata: safeJsonParse<Record<string, unknown>>(row.metadata_json, {}),
    solvedBySessionId: row.solved_by_session_id,
    solvedByMemberId: row.solved_by_member_id,
    solvedByLabel: row.solved_by_label,
    solvedAt: row.solved_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface CreateWorkItemRowInput {
  projectId: string;
  slug: string;
  aliases?: string[];
  title: string;
  category?: string;
  description?: string;
  status?: string;
  attachments?: AttachmentManifestEntry[];
  endpoints?: string[];
  metadata?: Record<string, unknown>;
}

export class WorkItemsRepo {
  constructor(private readonly db: SwarmDb) {}

  create(input: CreateWorkItemRowInput): WorkItem {
    const title = input.title.trim();
    if (!title) throw new ValidationError('WorkItem title is required');
    const slug = normalizeSlug(input.slug || title);
    const id = newId('itm');
    const now = nowIso();
    const endpoints = [...new Set((input.endpoints ?? []).map(normalizeEndpoint).filter(Boolean))];
    const aliases = [...new Set((input.aliases ?? []).map(normalizeSlug).filter((a) => a && a !== slug))];

    this.db.run(
      `INSERT INTO work_items (
        id, project_id, slug, aliases_json, title, category, description, status,
        is_terminal, postmortem_open, postmortem_scopes_json, version,
        attachments_json, endpoints_json, metadata_json,
        solved_by_session_id, solved_by_member_id, solved_by_label, solved_at,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, '[]', 1, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?)`,
      id,
      input.projectId,
      slug,
      JSON.stringify(aliases),
      title,
      (input.category?.trim() || 'general').toLowerCase(),
      input.description?.trim() ?? '',
      input.status ?? 'ACTIVE',
      JSON.stringify(input.attachments ?? []),
      JSON.stringify(endpoints),
      JSON.stringify(input.metadata ?? {}),
      now,
      now,
    );

    return this.getById(id)!;
  }

  getById(id: string): WorkItem | null {
    const row = this.db.get<WorkItemRow>(`SELECT * FROM work_items WHERE id = ?`, id);
    return row ? mapWorkItem(row) : null;
  }

  getByProjectAndSlug(projectId: string, slug: string): WorkItem | null {
    const row = this.db.get<WorkItemRow>(
      `SELECT * FROM work_items WHERE project_id = ? AND slug = ?`,
      projectId,
      normalizeSlug(slug),
    );
    return row ? mapWorkItem(row) : null;
  }

  getByIdOrSlug(projectId: string, idOrSlug: string): WorkItem | null {
    const direct = this.getById(idOrSlug);
    if (direct) return direct;
    return this.getByProjectAndSlug(projectId, idOrSlug);
  }

  listByProject(projectId: string): WorkItem[] {
    return this.db
      .all<WorkItemRow>(
        `SELECT * FROM work_items
         WHERE project_id = ?
         ORDER BY is_terminal ASC, updated_at DESC`,
        projectId,
      )
      .map(mapWorkItem);
  }

  updateFields(
    itemId: string,
    patch: {
      title?: string;
      category?: string;
      description?: string;
      aliases?: string[];
      attachments?: AttachmentManifestEntry[];
      endpoints?: string[];
      metadata?: Record<string, unknown>;
      status?: string;
    },
  ): WorkItem {
    return this.db.inImmediateTransaction(() => {
      const existing = this.getById(itemId);
      if (!existing) throw new NotFoundError(`WorkItem not found: ${itemId}`);
      const now = nowIso();
      this.db.run(
        `UPDATE work_items
         SET title = ?,
             category = ?,
             description = ?,
             aliases_json = ?,
             attachments_json = ?,
             endpoints_json = ?,
             metadata_json = ?,
             status = ?,
             version = version + 1,
             updated_at = ?
         WHERE id = ?`,
        patch.title ?? existing.title,
        patch.category ?? existing.category,
        patch.description ?? existing.description,
        JSON.stringify(patch.aliases ?? existing.aliases),
        JSON.stringify(patch.attachments ?? existing.attachments),
        JSON.stringify(patch.endpoints ?? existing.endpoints),
        JSON.stringify(patch.metadata ?? existing.metadata),
        patch.status ?? existing.status,
        now,
        itemId,
      );
      return this.getById(itemId)!;
    });
  }

  markTerminal(
    itemId: string,
    opts: {
      terminalStatus: string;
      postmortemScopes: readonly string[];
      solvedBySessionId?: string | null;
      solvedByMemberId?: string | null;
      solvedByLabel?: string | null;
    },
  ): WorkItem {
    return this.db.inImmediateTransaction(() => {
      const existing = this.getById(itemId);
      if (!existing) throw new NotFoundError(`WorkItem not found: ${itemId}`);
      const now = nowIso();
      this.db.run(
        `UPDATE work_items
         SET status = ?,
             is_terminal = 1,
             postmortem_open = ?,
             postmortem_scopes_json = ?,
             version = version + 1,
             solved_by_session_id = ?,
             solved_by_member_id = ?,
             solved_by_label = ?,
             solved_at = ?,
             updated_at = ?
         WHERE id = ?`,
        opts.terminalStatus,
        opts.postmortemScopes.length > 0 ? 1 : 0,
        JSON.stringify([...opts.postmortemScopes]),
        opts.solvedBySessionId ?? null,
        opts.solvedByMemberId ?? null,
        opts.solvedByLabel ?? null,
        now,
        now,
        itemId,
      );
      return this.getById(itemId)!;
    });
  }

  setPaused(itemId: string, paused: boolean): WorkItem {
    return this.db.inImmediateTransaction(() => {
      const existing = this.getById(itemId);
      if (!existing) throw new NotFoundError(`WorkItem not found: ${itemId}`);
      if (existing.isTerminal) {
        return existing;
      }
      const now = nowIso();
      this.db.run(
        `UPDATE work_items SET status = ?, version = version + 1, updated_at = ? WHERE id = ?`,
        paused ? 'PAUSED' : 'ACTIVE',
        now,
        itemId,
      );
      return this.getById(itemId)!;
    });
  }
}
