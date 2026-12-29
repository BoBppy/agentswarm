import {
  NotFoundError,
  nowIso,
  sanitizeLogicalFilename,
  type PackExportBundle,
  type PackExportFile,
  type SwarmEngine,
} from '@agentswarm/core';
import { CTF_SUBMISSION_RECORD_TYPE } from './governor.js';
import type { CtfExportOptions } from './types.js';

const SCRIPT_ARTIFACT_KINDS = new Set(['SOLVE_SCRIPT', 'EXPLOIT', 'REPRO']);

/**
 * Clean, strictly per-challenge isolated & sanitized submission bundle exporter.
 *
 * Guarantees:
 * - Queries ONLY records strictly scoped to `itemId` (ZERO cross-challenge bleed).
 * - Mandatory deterministic `Sanitizer` redaction of flags (including exact registered flags),
 *   private RFC1918/loopback IPs, bearer/API tokens, Win/Mac/Linux local paths, and teammate names.
 * - Produces clean files: `wp.md`, verified solve scripts (e.g. `solve.py`), and `redacted_log.md`.
 */
export function exportChallengeBundle(
  engine: SwarmEngine,
  itemId: string,
  options: CtfExportOptions = {},
): PackExportBundle {
  const item = engine.workItems.getById(itemId);
  if (!item) throw new NotFoundError(`Challenge WorkItem not found: ${itemId}`);

  // Collect exact submitted/accepted flags for this item (and project) solely as redaction literals
  // so no accidental copy-paste can ever survive sanitization.
  const allFlagRecords = engine.control.listPackRecords({
    packId: 'ctf',
    projectId: item.projectId,
    recordType: CTF_SUBMISSION_RECORD_TYPE,
  });
  const literalFlags: string[] = [];
  for (const rec of allFlagRecords) {
    if (typeof rec.payload.flag === 'string' && rec.payload.flag.trim()) {
      literalFlags.push(rec.payload.flag.trim());
    } else if (rec.dedupKey) {
      literalFlags.push(rec.dedupKey);
    }
  }

  const sanCtx = engine.getSanitizerContext(item.projectId, item.id, literalFlags);
  let redactionCount = 0;

  const clean = (raw: string): string => {
    const res = engine.sanitizer.redact(raw, sanCtx);
    redactionCount += res.findings.length;
    return res.redacted;
  };

  // STRICTLY per-item queries (WHERE item_id = item.id) — ZERO cross-challenge queries!
  const findings = engine.stele.listFindingsForItem(item.id);
  const deadEnds = engine.stele.listDeadEndsForItem(item.id);
  const artifacts = engine.stele.listArtifactsForItem(item.id);
  const boardEvents = engine.board.list({
    projectId: item.projectId,
    itemId: item.id,
    limit: 500,
  });

  const verifiedFindings = findings.filter((f) => f.trustState === 'VERIFIED');
  const writeupArtifacts = artifacts.filter((a) => a.kind === 'WRITEUP');
  const scriptArtifacts = artifacts.filter(
    (a) =>
      SCRIPT_ARTIFACT_KINDS.has(a.kind) &&
      (a.verified || options.includeUnverifiedScripts === true),
  );

  // 1. Build `wp.md`
  const wpLines: string[] = [
    `# Writeup: ${clean(item.title)}`,
    '',
    `- **Slug**: \`${item.slug}\``,
    `- **Category**: ${item.category}`,
    ...(typeof item.metadata.points === 'number' ? [`- **Points**: ${item.metadata.points}`] : []),
    `- **Status**: ${item.status}`,
    '',
  ];

  if (item.description.trim()) {
    wpLines.push('## Challenge Description', '', clean(item.description), '');
  }

  if (writeupArtifacts.length > 0) {
    wpLines.push('## Author Writeup', '');
    for (const wa of writeupArtifacts) {
      const content = engine.blobs.getText(wa.sha256);
      if (content) {
        wpLines.push(clean(content), '');
      }
    }
  }

  wpLines.push('## Verified Findings & Exploit Chain', '');
  if (verifiedFindings.length === 0) {
    wpLines.push('_No verified findings recorded._', '');
  } else {
    for (const f of verifiedFindings) {
      wpLines.push(`### ${clean(f.title)}`);
      wpLines.push(clean(f.summary));
      if (f.reproCmd) {
        wpLines.push('', '```bash', clean(f.reproCmd), '```');
      }
      if (f.detailDoc) {
        wpLines.push('', clean(f.detailDoc));
      }
      wpLines.push('');
    }
  }

  if (deadEnds.length > 0) {
    wpLines.push('## Dead Ends Ruled Out', '');
    for (const d of deadEnds) {
      wpLines.push(`- **${clean(d.title)}**: ${clean(d.summary)}`);
    }
    wpLines.push('');
  }

  const files: PackExportFile[] = [
    {
      path: 'wp.md',
      content: wpLines.join('\n').trimEnd() + '\n',
      mimeType: 'text/markdown; charset=utf-8',
    },
  ];

  // 2. Export verified scripts (`solve.py` or safe basename), strictly belonging to `itemId`
  const usedPaths = new Set<string>(['wp.md', 'redacted_log.md']);
  for (let i = 0; i < scriptArtifacts.length; i++) {
    const art = scriptArtifacts[i]!;
    const rawContent = engine.blobs.getText(art.sha256);
    if (rawContent === null) continue;

    let candidateName = sanitizeLogicalFilename(art.filename);
    if (i === 0 && !candidateName) {
      candidateName = 'solve.py';
    }
    let finalPath = candidateName;
    let suffix = 2;
    while (usedPaths.has(finalPath)) {
      const dot = candidateName.lastIndexOf('.');
      finalPath =
        dot > 0
          ? `${candidateName.slice(0, dot)}_${suffix}${candidateName.slice(dot)}`
          : `${candidateName}_${suffix}`;
      suffix++;
    }
    usedPaths.add(finalPath);

    files.push({
      path: finalPath,
      content: clean(rawContent),
      mimeType: art.mimeType || 'text/plain; charset=utf-8',
    });
  }

  // 3. Build `redacted_log.md` strictly from `itemId` board events
  const logLines: string[] = [
    `# Redacted Activity Log: ${clean(item.title)} (${item.slug})`,
    '',
    '> All flags, internal endpoints, credentials, local OS paths, and teammate identifiers have been redacted.',
    '',
  ];
  for (const evt of boardEvents) {
    const safeAuthor = clean(evt.authorName);
    const safeBody = clean(evt.body);
    logLines.push(`- [#${evt.seq} | ${evt.createdAt} | ${evt.kind} | ${safeAuthor}] ${safeBody}`);
  }
  if (boardEvents.length === 0) {
    logLines.push('_No activity events recorded._');
  }

  files.push({
    path: 'redacted_log.md',
    content: logLines.join('\n').trimEnd() + '\n',
    mimeType: 'text/markdown; charset=utf-8',
  });

  return {
    itemId: item.id,
    itemSlug: item.slug,
    packId: 'ctf',
    files,
    redactionCount,
    sanitized: true,
    exportedAt: nowIso(),
  };
}
