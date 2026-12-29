import type { SwarmDb } from '../sqlite.js';
import {
  NotFoundError,
  ValidationError,
  type Artifact,
  type ArtifactKind,
  type DeadEnd,
  type Finding,
  type ReliabilityTier,
  type TrustState,
} from '../../types.js';
import { clampSteleText, newId, nowIso, parseCsvOrArray, safeJsonParse } from '../../utils.js';

interface FindingRow {
  id: string;
  project_id: string;
  item_id: string;
  claim_id: string | null;
  session_id: string | null;
  member_id: string | null;
  author_name: string;
  reliability_tier: ReliabilityTier;
  trust_state: TrustState;
  verified_by_session_id: string | null;
  title: string;
  summary: string;
  detail_doc: string | null;
  repro_cmd: string | null;
  artifact_id: string | null;
  tags_json: string;
  created_at: string;
  updated_at: string;
  [key: string]: unknown;
}

interface DeadEndRow {
  id: string;
  project_id: string;
  item_id: string;
  claim_id: string | null;
  session_id: string | null;
  member_id: string | null;
  author_name: string;
  title: string;
  summary: string;
  detail_doc: string | null;
  invalidation_cond: string;
  tags_json: string;
  invalidated_at: string | null;
  invalidated_by_finding_id: string | null;
  created_at: string;
  [key: string]: unknown;
}

interface ArtifactRow {
  id: string;
  project_id: string;
  item_id: string;
  session_id: string | null;
  member_id: string | null;
  author_name: string;
  kind: ArtifactKind;
  filename: string;
  logical_path: string;
  sha256: string;
  size_bytes: number;
  mime_type: string;
  repro_cmd: string | null;
  verified: number;
  verified_by_session_id: string | null;
  metadata_json: string;
  created_at: string;
  [key: string]: unknown;
}

function mapFinding(row: FindingRow): Finding {
  return {
    id: row.id,
    projectId: row.project_id,
    itemId: row.item_id,
    claimId: row.claim_id,
    sessionId: row.session_id,
    memberId: row.member_id,
    authorName: row.author_name,
    reliabilityTier: row.reliability_tier,
    trustState: row.trust_state,
    verifiedBySessionId: row.verified_by_session_id,
    title: row.title,
    summary: row.summary,
    detailDoc: row.detail_doc,
    reproCmd: row.repro_cmd,
    artifactId: row.artifact_id,
    tags: safeJsonParse<string[]>(row.tags_json, []),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapDeadEnd(row: DeadEndRow): DeadEnd {
  return {
    id: row.id,
    projectId: row.project_id,
    itemId: row.item_id,
    claimId: row.claim_id,
    sessionId: row.session_id,
    memberId: row.member_id,
    authorName: row.author_name,
    title: row.title,
    summary: row.summary,
    detailDoc: row.detail_doc,
    invalidationCond: row.invalidation_cond,
    tags: safeJsonParse<string[]>(row.tags_json, []),
    invalidatedAt: row.invalidated_at,
    invalidatedByFindingId: row.invalidated_by_finding_id,
    createdAt: row.created_at,
  };
}

function mapArtifact(row: ArtifactRow): Artifact {
  return {
    id: row.id,
    projectId: row.project_id,
    itemId: row.item_id,
    sessionId: row.session_id,
    memberId: row.member_id,
    authorName: row.author_name,
    kind: row.kind,
    filename: row.filename,
    logicalPath: row.logical_path,
    sha256: row.sha256,
    sizeBytes: row.size_bytes,
    mimeType: row.mime_type,
    reproCmd: row.repro_cmd,
    verified: row.verified === 1,
    verifiedBySessionId: row.verified_by_session_id,
    metadata: safeJsonParse<Record<string, unknown>>(row.metadata_json, {}),
    createdAt: row.created_at,
  };
}

export class SteleRepo {
  constructor(private readonly db: SwarmDb) {}

  // ---- Findings ----

  createFinding(input: {
    projectId: string;
    itemId: string;
    claimId?: string | null;
    sessionId?: string | null;
    memberId?: string | null;
    authorName: string;
    reliabilityTier: ReliabilityTier;
    trustState: TrustState;
    title: string;
    summary: string;
    detailDoc?: string | null;
    reproCmd?: string | null;
    artifactId?: string | null;
    tags?: string[] | string;
  }): Finding {
    const rawTitle = input.title.trim();
    const rawSummary = input.summary.trim();
    if (!rawTitle) throw new ValidationError('Finding title is required');
    if (!rawSummary) throw new ValidationError('Finding summary is required');

    const titleClamped = clampSteleText(rawTitle, 60);
    const summaryClamped = clampSteleText(rawSummary, 160);
    let detailDoc = input.detailDoc?.trim() || null;
    if ((titleClamped.overflowed || summaryClamped.overflowed) && !detailDoc) {
      detailDoc = `${rawTitle}\n\n${rawSummary}`;
    }

    const id = newId('fnd');
    const now = nowIso();
    const tags = parseCsvOrArray(input.tags);

    this.db.run(
      `INSERT INTO findings (
        id, project_id, item_id, claim_id, session_id, member_id, author_name,
        reliability_tier, trust_state, verified_by_session_id,
        title, summary, detail_doc, repro_cmd, artifact_id, tags_json,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.projectId,
      input.itemId,
      input.claimId ?? null,
      input.sessionId ?? null,
      input.memberId ?? null,
      input.authorName,
      input.reliabilityTier,
      input.trustState,
      titleClamped.value,
      summaryClamped.value,
      detailDoc,
      input.reproCmd?.trim() || null,
      input.artifactId ?? null,
      JSON.stringify(tags),
      now,
      now,
    );

    return this.getFindingById(id)!;
  }

  verifyFinding(findingId: string, verifierSessionId: string): Finding {
    return this.db.inImmediateTransaction(() => {
      const existing = this.getFindingById(findingId);
      if (!existing) throw new NotFoundError(`Finding not found: ${findingId}`);
      if (existing.sessionId && existing.sessionId === verifierSessionId) {
        throw new ValidationError('Peer verification must come from a distinct session');
      }
      const now = nowIso();
      this.db.run(
        `UPDATE findings
         SET trust_state = 'VERIFIED', verified_by_session_id = ?, updated_at = ?
         WHERE id = ?`,
        verifierSessionId,
        now,
        findingId,
      );
      return this.getFindingById(findingId)!;
    });
  }

  getFindingById(id: string): Finding | null {
    const row = this.db.get<FindingRow>(`SELECT * FROM findings WHERE id = ?`, id);
    return row ? mapFinding(row) : null;
  }

  listFindingsForItem(itemId: string): Finding[] {
    return this.db
      .all<FindingRow>(
        `SELECT * FROM findings WHERE item_id = ? ORDER BY created_at ASC`,
        itemId,
      )
      .map(mapFinding);
  }

  // ---- Dead Ends ----

  createDeadEnd(input: {
    projectId: string;
    itemId: string;
    claimId?: string | null;
    sessionId?: string | null;
    memberId?: string | null;
    authorName: string;
    title: string;
    summary: string;
    detailDoc?: string | null;
    invalidationCond?: string | null;
    tags?: string[] | string;
  }): DeadEnd {
    const rawTitle = input.title.trim();
    const rawSummary = input.summary.trim();
    if (!rawTitle) throw new ValidationError('DeadEnd title is required');
    if (!rawSummary) throw new ValidationError('DeadEnd summary is required');

    const titleClamped = clampSteleText(rawTitle, 60);
    const summaryClamped = clampSteleText(rawSummary, 160);
    let detailDoc = input.detailDoc?.trim() || null;
    if ((titleClamped.overflowed || summaryClamped.overflowed) && !detailDoc) {
      detailDoc = `${rawTitle}\n\n${rawSummary}`;
    }

    const invalidationCond =
      input.invalidationCond?.trim() ||
      'Re-evaluate if target version, assumptions, or input constraints change';

    const id = newId('ded');
    const now = nowIso();
    const tags = parseCsvOrArray(input.tags);

    this.db.run(
      `INSERT INTO dead_ends (
        id, project_id, item_id, claim_id, session_id, member_id, author_name,
        title, summary, detail_doc, invalidation_cond, tags_json,
        invalidated_at, invalidated_by_finding_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
      id,
      input.projectId,
      input.itemId,
      input.claimId ?? null,
      input.sessionId ?? null,
      input.memberId ?? null,
      input.authorName,
      titleClamped.value,
      summaryClamped.value,
      detailDoc,
      invalidationCond,
      JSON.stringify(tags),
      now,
    );

    return this.getDeadEndById(id)!;
  }

  getDeadEndById(id: string): DeadEnd | null {
    const row = this.db.get<DeadEndRow>(`SELECT * FROM dead_ends WHERE id = ?`, id);
    return row ? mapDeadEnd(row) : null;
  }

  listDeadEndsForItem(itemId: string, includeInvalidated = false): DeadEnd[] {
    const sql = includeInvalidated
      ? `SELECT * FROM dead_ends WHERE item_id = ? ORDER BY created_at ASC`
      : `SELECT * FROM dead_ends WHERE item_id = ? AND invalidated_at IS NULL ORDER BY created_at ASC`;
    return this.db.all<DeadEndRow>(sql, itemId).map(mapDeadEnd);
  }

  // ---- Artifacts ----

  createArtifact(input: {
    projectId: string;
    itemId: string;
    sessionId?: string | null;
    memberId?: string | null;
    authorName: string;
    kind: ArtifactKind;
    filename: string;
    logicalPath: string;
    sha256: string;
    sizeBytes: number;
    mimeType?: string;
    reproCmd?: string | null;
    verified?: boolean;
    metadata?: Record<string, unknown>;
  }): Artifact {
    const id = newId('art');
    const now = nowIso();
    this.db.run(
      `INSERT INTO artifacts (
        id, project_id, item_id, session_id, member_id, author_name,
        kind, filename, logical_path, sha256, size_bytes, mime_type,
        repro_cmd, verified, verified_by_session_id, metadata_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      id,
      input.projectId,
      input.itemId,
      input.sessionId ?? null,
      input.memberId ?? null,
      input.authorName,
      input.kind,
      input.filename,
      input.logicalPath,
      input.sha256,
      input.sizeBytes,
      input.mimeType ?? 'application/octet-stream',
      input.reproCmd?.trim() || null,
      input.verified ? 1 : 0,
      JSON.stringify(input.metadata ?? {}),
      now,
    );
    return this.getArtifactById(id)!;
  }

  verifyArtifact(artifactId: string, verifierSessionId: string): Artifact {
    const existing = this.getArtifactById(artifactId);
    if (!existing) throw new NotFoundError(`Artifact not found: ${artifactId}`);
    this.db.run(
      `UPDATE artifacts SET verified = 1, verified_by_session_id = ? WHERE id = ?`,
      verifierSessionId,
      artifactId,
    );
    return this.getArtifactById(artifactId)!;
  }

  getArtifactById(id: string): Artifact | null {
    const row = this.db.get<ArtifactRow>(`SELECT * FROM artifacts WHERE id = ?`, id);
    return row ? mapArtifact(row) : null;
  }

  listArtifactsForItem(itemId: string): Artifact[] {
    return this.db
      .all<ArtifactRow>(
        `SELECT * FROM artifacts WHERE item_id = ? ORDER BY created_at ASC`,
        itemId,
      )
      .map(mapArtifact);
  }
}
