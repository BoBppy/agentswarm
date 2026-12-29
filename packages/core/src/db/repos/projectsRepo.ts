import type { SwarmDb } from '../sqlite.js';
import { NotFoundError, ValidationError, type Project } from '../../types.js';
import { newId, normalizeSlug, nowIso, safeJsonParse } from '../../utils.js';

interface ProjectRow {
  id: string;
  slug: string;
  name: string;
  pack_id: string;
  is_default: number;
  config_json: string;
  created_at: string;
  updated_at: string;
  [key: string]: unknown;
}

function mapProject(row: ProjectRow): Project {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    packId: row.pack_id,
    isDefault: row.is_default === 1,
    config: safeJsonParse<Record<string, unknown>>(row.config_json, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface CreateProjectInput {
  slug?: string;
  name: string;
  packId?: string;
  isDefault?: boolean;
  config?: Record<string, unknown>;
}

export class ProjectsRepo {
  constructor(private readonly db: SwarmDb) {}

  create(input: CreateProjectInput): Project {
    const name = input.name.trim();
    if (!name) throw new ValidationError('Project name is required');
    const slug = normalizeSlug(input.slug?.trim() || name);
    const packId = (input.packId?.trim() || 'generic').toLowerCase();
    const now = nowIso();
    const id = newId('prj');

    return this.db.inImmediateTransaction(() => {
      const countRow = this.db.get<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM projects`);
      const shouldBeDefault = input.isDefault === true || (countRow?.cnt ?? 0) === 0;
      if (shouldBeDefault) {
        this.db.run(`UPDATE projects SET is_default = 0 WHERE is_default = 1`);
      }

      this.db.run(
        `INSERT INTO projects (id, slug, name, pack_id, is_default, config_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        slug,
        name,
        packId,
        shouldBeDefault ? 1 : 0,
        JSON.stringify(input.config ?? {}),
        now,
        now,
      );
      return this.getById(id)!;
    });
  }

  getById(id: string): Project | null {
    const row = this.db.get<ProjectRow>(`SELECT * FROM projects WHERE id = ?`, id);
    return row ? mapProject(row) : null;
  }

  getByIdOrSlug(idOrSlug: string): Project | null {
    const raw = idOrSlug.trim();
    if (!raw) return null;
    const slug = normalizeSlug(raw);
    const row = this.db.get<ProjectRow>(
      `SELECT * FROM projects WHERE id = ? OR slug = ? LIMIT 1`,
      raw,
      slug,
    );
    return row ? mapProject(row) : null;
  }

  getDefault(): Project | null {
    const row = this.db.get<ProjectRow>(
      `SELECT * FROM projects WHERE is_default = 1 ORDER BY updated_at DESC LIMIT 1`,
    );
    if (row) return mapProject(row);
    const first = this.db.get<ProjectRow>(
      `SELECT * FROM projects ORDER BY created_at ASC LIMIT 1`,
    );
    return first ? mapProject(first) : null;
  }

  setDefault(idOrSlug: string): Project {
    return this.db.inImmediateTransaction(() => {
      const target = this.getByIdOrSlug(idOrSlug);
      if (!target) {
        throw new NotFoundError(`Project not found: ${idOrSlug}`);
      }
      const now = nowIso();
      this.db.run(`UPDATE projects SET is_default = 0 WHERE is_default = 1`);
      this.db.run(
        `UPDATE projects SET is_default = 1, updated_at = ? WHERE id = ?`,
        now,
        target.id,
      );
      return this.getById(target.id)!;
    });
  }

  update(
    idOrSlug: string,
    patch: { name?: string; packId?: string; config?: Record<string, unknown> },
  ): Project {
    return this.db.inImmediateTransaction(() => {
      const existing = this.getByIdOrSlug(idOrSlug);
      if (!existing) {
        throw new NotFoundError(`Project not found: ${idOrSlug}`);
      }
      const nextName = patch.name?.trim() || existing.name;
      const nextPack = patch.packId?.trim().toLowerCase() || existing.packId;
      const nextConfig = patch.config ? { ...existing.config, ...patch.config } : existing.config;
      const now = nowIso();
      this.db.run(
        `UPDATE projects SET name = ?, pack_id = ?, config_json = ?, updated_at = ? WHERE id = ?`,
        nextName,
        nextPack,
        JSON.stringify(nextConfig),
        now,
        existing.id,
      );
      return this.getById(existing.id)!;
    });
  }

  list(): Project[] {
    return this.db
      .all<ProjectRow>(`SELECT * FROM projects ORDER BY is_default DESC, created_at DESC`)
      .map(mapProject);
  }
}
