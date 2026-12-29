import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { SwarmDb, tokenizeForFts } from '@agentswarm/core';
import { CliUsageError, getBoolFlag, getStringFlag, parseArgs } from '../args.js';

export const SNAPSHOT_DB_FILENAME = 'agentswarm.db';
export const SNAPSHOT_MANIFEST_FILENAME = 'snapshot-manifest.json';
export const SERVER_SECRET_FILENAME = '.server_secret';

export interface SnapshotManifest {
  formatVersion: 1;
  timestamp: string;
  dbFile: string;
  hasServerSecret: boolean;
  dbBytes: number;
  stats: {
    projects: number;
    items: number;
    kbItems: number;
    skillDeltas: number;
    blobs: number;
    blobsBytes: number;
  };
}

export interface SnapshotExportOptions {
  dataDir: string;
  out: string;
  dbPath?: string;
  force?: boolean;
}

export interface SnapshotExportResult {
  outPath: string;
  format: 'tar.gz' | 'dir';
  manifest: SnapshotManifest;
}

export interface SnapshotImportOptions {
  inPath: string;
  dataDir: string;
  mergeKbOnly?: boolean;
}

export interface SnapshotImportResult {
  mode: 'full-restore' | 'merge-kb-only';
  dataDir: string;
  backupPath?: string;
  importedKbItems: number;
  updatedKbItems: number;
  skippedKbItems: number;
  importedSkillDeltas: number;
  copiedBlobs: number;
  restoredSecret: boolean;
  stats: {
    projects: number;
    items: number;
    kbItems: number;
    skillDeltas: number;
  };
}

export function printSnapshotHelp(): void {
  console.log(`Usage:
  agentswarm snapshot export --data-dir <dir> --out <dest.tar.gz|dir> [--force] [--json]
  agentswarm snapshot import --in <src.tar.gz|dir> --data-dir <targetDir> [--merge-kb-only] [--json]

Hot, WAL-safe, atomic SQLite snapshot export & import for Preliminary VPS -> Offline
Semifinal LAN migration (uses Node built-in node:sqlite VACUUM INTO).

Commands:
  export          Hot-snapshot SQLite DB + blobs/ + .server_secret + snapshot-manifest.json
  import          Restore full state into target dataDir (backing up any existing data),
                  or with --merge-kb-only merge ONLY memory_items + skill_deltas + referenced
                  blobs/ into an existing semifinal DB without preliminary challenges.

Options:
  --data-dir <DIR>    Source (export) or target (import) AgentSwarm data directory
  --db-path <PATH>    Optional explicit SQLite DB path for export (default: <dataDir>/agentswarm.db)
  --out <PATH>        Output directory or .tar.gz archive path (export)
  --in <PATH>         Input snapshot directory or .tar.gz archive path (import)
  --merge-kb-only     Merge only KB memory_items, skill_deltas, and referenced blobs/ (import)
  --force             Overwrite existing export output path
  --json              Print machine-readable JSON result
  -h, --help          Show this help
`);
}

function sqlStringLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function isArchivePath(p: string): boolean {
  const lower = p.toLowerCase();
  return lower.endsWith('.tar.gz') || lower.endsWith('.tgz');
}

function countTable(db: DatabaseSync, table: string): number {
  const exists = db
    .prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(table) as { ok?: number } | undefined;
  if (!exists?.ok) return 0;
  const row = db.prepare(`SELECT COUNT(*) AS cnt FROM ${table}`).get() as { cnt?: number } | undefined;
  return Number(row?.cnt ?? 0);
}

function readDbStats(db: DatabaseSync): {
  projects: number;
  items: number;
  kbItems: number;
  skillDeltas: number;
} {
  return {
    projects: countTable(db, 'projects'),
    items: countTable(db, 'work_items'),
    kbItems: countTable(db, 'memory_items'),
    skillDeltas: countTable(db, 'skill_deltas'),
  };
}

function copyDirectoryContents(
  srcDir: string,
  dstDir: string,
  opts?: { skipTempFiles?: boolean },
): { count: number; bytes: number } {
  fs.mkdirSync(dstDir, { recursive: true });
  if (!fs.existsSync(srcDir) || !fs.statSync(srcDir).isDirectory()) {
    return { count: 0, bytes: 0 };
  }
  let count = 0;
  let bytes = 0;
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (opts?.skipTempFiles && entry.name.includes('.tmp-')) {
      continue;
    }
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      const sub = copyDirectoryContents(srcPath, dstPath, opts);
      count += sub.count;
      bytes += sub.bytes;
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
      count++;
      bytes += fs.statSync(srcPath).size;
    }
  }
  return { count, bytes };
}

function runTar(args: string[]): string {
  const res = spawnSync('tar', args, { encoding: 'utf8' });
  if (res.error) {
    throw new Error(
      `Failed to invoke system "tar": ${res.error.message}. Use a directory path instead of .tar.gz if tar is unavailable.`,
    );
  }
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || '').trim();
    throw new Error(`tar ${args.join(' ')} failed (exit ${res.status}): ${detail}`);
  }
  return res.stdout ?? '';
}

function verifyTarPathsSafe(archivePath: string): void {
  const listing = runTar(['-tzf', archivePath]);
  const lines = listing
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (const entry of lines) {
    const normalized = entry.replace(/\\/g, '/');
    if (
      normalized.startsWith('/') ||
      /^[a-zA-Z]:/.test(normalized) ||
      normalized.split('/').includes('..')
    ) {
      throw new Error(`Refusing to extract unsafe tar entry: "${entry}"`);
    }
  }
}

function createTimestampedBackupPath(basePath: string, suffix = ''): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  let candidate = `${basePath}.backup-${stamp}${suffix}`;
  let counter = 1;
  while (fs.existsSync(candidate)) {
    candidate = `${basePath}.backup-${stamp}.${counter}${suffix}`;
    counter++;
  }
  return candidate;
}

/**
 * Performs a hot, WAL-safe, atomic SQLite snapshot using `VACUUM INTO`, copies
 * `blobs/` + `.server_secret`, writes `snapshot-manifest.json`, and packages
 * either as a portable directory or `.tar.gz` archive.
 */
export function exportSnapshot(opts: SnapshotExportOptions): SnapshotExportResult {
  const dataDir = path.resolve(opts.dataDir);
  const outPath = path.resolve(opts.out);
  const srcDbPath = opts.dbPath ? path.resolve(opts.dbPath) : path.join(dataDir, SNAPSHOT_DB_FILENAME);

  if (!fs.existsSync(srcDbPath)) {
    throw new Error(`Source SQLite database not found at ${srcDbPath}`);
  }

  const archiveMode = isArchivePath(outPath);
  if (!opts.force && fs.existsSync(outPath)) {
    if (archiveMode) {
      throw new Error(`Output archive already exists: ${outPath} (pass --force to overwrite)`);
    }
    if (fs.statSync(outPath).isDirectory() && fs.readdirSync(outPath).length > 0) {
      throw new Error(`Output directory is not empty: ${outPath} (pass --force to overwrite)`);
    }
  }

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentswarm-snapshot-export-'));

  try {
    const stagedDbPath = path.join(stageDir, SNAPSHOT_DB_FILENAME);

    // Hot, WAL-safe, atomic SQLite snapshot via built-in VACUUM INTO
    const srcDb = new DatabaseSync(srcDbPath, { timeout: 10_000 });
    try {
      srcDb.exec('PRAGMA busy_timeout = 10000;');
      srcDb.exec(`VACUUM INTO ${sqlStringLiteral(stagedDbPath)};`);
    } finally {
      srcDb.close();
    }

    // Copy content-addressed blobs/ (ignoring any in-flight .tmp- writes)
    const srcBlobsDir = path.join(dataDir, 'blobs');
    const stagedBlobsDir = path.join(stageDir, 'blobs');
    const blobStats = copyDirectoryContents(srcBlobsDir, stagedBlobsDir, { skipTempFiles: true });

    // Copy .server_secret if present
    const srcSecretPath = path.join(dataDir, SERVER_SECRET_FILENAME);
    let hasServerSecret = false;
    if (fs.existsSync(srcSecretPath) && fs.statSync(srcSecretPath).isFile()) {
      const dstSecretPath = path.join(stageDir, SERVER_SECRET_FILENAME);
      fs.copyFileSync(srcSecretPath, dstSecretPath);
      if (process.platform !== 'win32') {
        try {
          fs.chmodSync(dstSecretPath, 0o600);
        } catch {
          // ignore chmod error
        }
      }
      hasServerSecret = true;
    }

    // Compute exact counts from the consistent snapshot DB
    const snapDb = new DatabaseSync(stagedDbPath, { readOnly: true });
    let dbStats: ReturnType<typeof readDbStats>;
    try {
      dbStats = readDbStats(snapDb);
    } finally {
      snapDb.close();
    }

    const dbBytes = fs.statSync(stagedDbPath).size;
    const manifest: SnapshotManifest = {
      formatVersion: 1,
      timestamp: new Date().toISOString(),
      dbFile: SNAPSHOT_DB_FILENAME,
      hasServerSecret,
      dbBytes,
      stats: {
        projects: dbStats.projects,
        items: dbStats.items,
        kbItems: dbStats.kbItems,
        skillDeltas: dbStats.skillDeltas,
        blobs: blobStats.count,
        blobsBytes: blobStats.bytes,
      },
    };

    fs.writeFileSync(
      path.join(stageDir, SNAPSHOT_MANIFEST_FILENAME),
      `${JSON.stringify(manifest, null, 2)}\n`,
      'utf8',
    );

    if (archiveMode) {
      const tmpArchive = `${outPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      try {
        runTar(['-czf', tmpArchive, '-C', stageDir, '.']);
        fs.renameSync(tmpArchive, outPath);
      } catch (err) {
        try {
          if (fs.existsSync(tmpArchive)) fs.unlinkSync(tmpArchive);
        } catch {
          // ignore
        }
        throw err;
      }
      return { outPath, format: 'tar.gz', manifest };
    }

    // Directory mode: replace cleanly
    if (fs.existsSync(outPath)) {
      fs.rmSync(outPath, { recursive: true, force: true });
    }
    copyDirectoryContents(stageDir, outPath);
    if (hasServerSecret && process.platform !== 'win32') {
      try {
        fs.chmodSync(path.join(outPath, SERVER_SECRET_FILENAME), 0o600);
      } catch {
        // ignore
      }
    }

    return { outPath, format: 'dir', manifest };
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

function locateExtractedSnapshotRoot(extractDir: string): string {
  if (fs.existsSync(path.join(extractDir, SNAPSHOT_DB_FILENAME))) {
    return extractDir;
  }
  const entries = fs
    .readdirSync(extractDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'));
  if (
    entries.length === 1 &&
    fs.existsSync(path.join(extractDir, entries[0]!.name, SNAPSHOT_DB_FILENAME))
  ) {
    return path.join(extractDir, entries[0]!.name);
  }
  throw new Error(
    `Invalid snapshot archive: could not locate ${SNAPSHOT_DB_FILENAME} inside archive.`,
  );
}

interface RawMemoryRow {
  id: string;
  scope: string;
  project_id: string | null;
  source_item_id: string | null;
  kind: string;
  category: string;
  title: string;
  summary: string;
  detail_doc: string | null;
  tags_json: string;
  status: string;
  revision: number;
  hit_count: number;
  useful_votes: number;
  fail_votes: number;
  author_member_id: string | null;
  author_name: string;
  promoted_automatically: number;
  metadata_json: string;
  created_at: string;
  updated_at: string;
}

interface RawSkillDeltaRow {
  id: string;
  memory_item_id: string;
  revision: number;
  action: string;
  prev_title: string | null;
  prev_summary: string | null;
  prev_detail_doc: string | null;
  prev_status: string | null;
  next_title: string;
  next_summary: string;
  next_detail_doc: string | null;
  next_status: string;
  rationale: string;
  source_item_id: string | null;
  author_name: string;
  created_at: string;
}

function collectReferencedBlobHashes(
  srcDb: DatabaseSync,
  memoryRows: readonly RawMemoryRow[],
  deltaRows: readonly RawSkillDeltaRow[],
  srcBlobsDir: string,
): Set<string> {
  const shaSet = new Set<string>();
  const artifactIdSet = new Set<string>();
  const logicalPathSet = new Set<string>();

  const shaRe = /\b([a-f0-9]{64})\b/gi;
  const artIdRe = /\b(art_[a-zA-Z0-9_-]{6,})\b/g;
  const logicalPathRe = /\b(artifacts\/[a-zA-Z0-9._\-\/\u3400-\u9FFF]+)/g;

  const scanText = (text: string | null | undefined) => {
    if (!text) return;
    for (const m of text.matchAll(shaRe)) {
      if (m[1]) shaSet.add(m[1].toLowerCase());
    }
    for (const m of text.matchAll(artIdRe)) {
      if (m[1]) artifactIdSet.add(m[1]);
    }
    for (const m of text.matchAll(logicalPathRe)) {
      if (m[1]) logicalPathSet.add(m[1]);
    }
  };

  for (const row of memoryRows) {
    scanText(row.summary);
    scanText(row.detail_doc);
    scanText(row.metadata_json);
  }
  for (const row of deltaRows) {
    scanText(row.next_summary);
    scanText(row.next_detail_doc);
  }

  // Resolve referenced artifact IDs / logical paths from source DB artifacts table
  const hasArtifactsTable = Boolean(
    (
      srcDb
        .prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'artifacts'`)
        .get() as { ok?: number } | undefined
    )?.ok,
  );

  if (hasArtifactsTable) {
    if (artifactIdSet.size > 0) {
      const stmt = srcDb.prepare(`SELECT sha256 FROM artifacts WHERE id = ?`);
      for (const artId of artifactIdSet) {
        const found = stmt.get(artId) as { sha256?: string } | undefined;
        if (found?.sha256) shaSet.add(found.sha256.toLowerCase());
      }
    }
    if (logicalPathSet.size > 0) {
      const stmt = srcDb.prepare(`SELECT sha256 FROM artifacts WHERE logical_path = ?`);
      for (const lp of logicalPathSet) {
        const found = stmt.get(lp) as { sha256?: string } | undefined;
        if (found?.sha256) shaSet.add(found.sha256.toLowerCase());
      }
    }
  }

  // Keep only digests that actually exist as files inside srcBlobsDir
  const existing = new Set<string>();
  if (fs.existsSync(srcBlobsDir) && fs.statSync(srcBlobsDir).isDirectory()) {
    for (const sha of shaSet) {
      const p = path.join(srcBlobsDir, sha);
      if (fs.existsSync(p) && fs.statSync(p).isFile()) {
        existing.add(sha);
      }
    }
  }
  return existing;
}

function parseJsonObjectSafe(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore
  }
  return {};
}

function parseStringArraySafe(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter((x): x is string => typeof x === 'string');
    }
  } catch {
    // ignore
  }
  return [];
}

function reindexMemoryFts(db: SwarmDb, row: {
  id: string;
  title: string;
  summary: string;
  detail_doc: string | null;
  tags_json: string;
  category: string;
  kind: string;
}): void {
  const tags = parseStringArraySafe(row.tags_json);
  db.run(`DELETE FROM memory_items_fts WHERE memory_id = ?`, row.id);
  db.run(
    `INSERT INTO memory_items_fts (
      memory_id, title_tokens, summary_tokens, body_tokens, tags_tokens, category_tokens
    ) VALUES (?, ?, ?, ?, ?, ?)`,
    row.id,
    tokenizeForFts(row.title),
    tokenizeForFts(row.summary),
    tokenizeForFts(row.detail_doc ?? ''),
    tokenizeForFts(tags.join(' ')),
    tokenizeForFts(`${row.category} ${row.kind}`),
  );
}

/**
 * Restores a full snapshot into `targetDir` (with automatic backup of existing data)
 * OR with `mergeKbOnly: true` merges ONLY `memory_items` + `skill_deltas` + referenced `blobs/`
 * into an existing/fresh semifinal DB without carrying over preliminary challenges.
 */
export function importSnapshot(opts: SnapshotImportOptions): SnapshotImportResult {
  const inPath = path.resolve(opts.inPath);
  const targetDir = path.resolve(opts.dataDir);
  const mergeKbOnly = Boolean(opts.mergeKbOnly);

  if (!fs.existsSync(inPath)) {
    throw new Error(`Snapshot input not found: ${inPath}`);
  }

  let tempExtractDir: string | null = null;
  let snapshotRoot: string;

  try {
    const stat = fs.statSync(inPath);
    if (stat.isFile()) {
      verifyTarPathsSafe(inPath);
      tempExtractDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentswarm-snapshot-import-'));
      runTar(['-xzf', inPath, '-C', tempExtractDir]);
      snapshotRoot = locateExtractedSnapshotRoot(tempExtractDir);
    } else if (stat.isDirectory()) {
      snapshotRoot = inPath;
      if (!fs.existsSync(path.join(snapshotRoot, SNAPSHOT_DB_FILENAME))) {
        throw new Error(`Invalid snapshot directory: missing ${SNAPSHOT_DB_FILENAME} in ${snapshotRoot}`);
      }
    } else {
      throw new Error(`Unsupported snapshot input type: ${inPath}`);
    }

    const srcDbPath = path.join(snapshotRoot, SNAPSHOT_DB_FILENAME);
    const srcBlobsDir = path.join(snapshotRoot, 'blobs');
    const srcSecretPath = path.join(snapshotRoot, SERVER_SECRET_FILENAME);
    const targetDbPath = path.join(targetDir, SNAPSHOT_DB_FILENAME);

    fs.mkdirSync(targetDir, { recursive: true });

    // ------------------------------------------------------------------
    // Mode A: Full Restore
    // ------------------------------------------------------------------
    if (!mergeKbOnly) {
      let backupPath: string | undefined;
      const existingEntries = fs.readdirSync(targetDir);
      if (existingEntries.length > 0 && fs.existsSync(targetDbPath)) {
        backupPath = createTimestampedBackupPath(targetDir);
        fs.mkdirSync(backupPath, { recursive: true });
        for (const name of [
          SNAPSHOT_DB_FILENAME,
          `${SNAPSHOT_DB_FILENAME}-wal`,
          `${SNAPSHOT_DB_FILENAME}-shm`,
          SERVER_SECRET_FILENAME,
        ]) {
          const p = path.join(targetDir, name);
          if (fs.existsSync(p)) {
            fs.copyFileSync(p, path.join(backupPath, name));
          }
        }
        const existingBlobs = path.join(targetDir, 'blobs');
        if (fs.existsSync(existingBlobs) && fs.statSync(existingBlobs).isDirectory()) {
          copyDirectoryContents(existingBlobs, path.join(backupPath, 'blobs'));
        }
      }

      // Remove stale WAL/SHM files before writing the clean VACUUM INTO snapshot DB!
      for (const sidecar of [`${targetDbPath}-wal`, `${targetDbPath}-shm`]) {
        if (fs.existsSync(sidecar)) {
          fs.unlinkSync(sidecar);
        }
      }

      const tmpDbTarget = `${targetDbPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.copyFileSync(srcDbPath, tmpDbTarget);
      fs.renameSync(tmpDbTarget, targetDbPath);

      const blobRes = copyDirectoryContents(srcBlobsDir, path.join(targetDir, 'blobs'));

      let restoredSecret = false;
      if (fs.existsSync(srcSecretPath) && fs.statSync(srcSecretPath).isFile()) {
        const dstSecret = path.join(targetDir, SERVER_SECRET_FILENAME);
        fs.copyFileSync(srcSecretPath, dstSecret);
        if (process.platform !== 'win32') {
          try {
            fs.chmodSync(dstSecret, 0o600);
          } catch {
            // ignore
          }
        }
        restoredSecret = true;
      }

      // Verify restored SQLite DB integrity and read final counts
      const verifyDb = new DatabaseSync(targetDbPath, { readOnly: true });
      let stats: ReturnType<typeof readDbStats>;
      try {
        const integrity = verifyDb.prepare('PRAGMA integrity_check;').get() as
          | { integrity_check?: string }
          | undefined;
        if (integrity?.integrity_check !== 'ok') {
          throw new Error(
            `Restored SQLite database failed integrity_check: ${integrity?.integrity_check ?? 'unknown'}`,
          );
        }
        stats = readDbStats(verifyDb);
      } finally {
        verifyDb.close();
      }

      return {
        mode: 'full-restore',
        dataDir: targetDir,
        ...(backupPath ? { backupPath } : {}),
        importedKbItems: stats.kbItems,
        updatedKbItems: 0,
        skippedKbItems: 0,
        importedSkillDeltas: stats.skillDeltas,
        copiedBlobs: blobRes.count,
        restoredSecret,
        stats,
      };
    }

    // ------------------------------------------------------------------
    // Mode B: --merge-kb-only (Carry over KB + deltas + referenced blobs ONLY)
    // ------------------------------------------------------------------
    let backupPath: string | undefined;
    if (fs.existsSync(targetDbPath)) {
      backupPath = createTimestampedBackupPath(targetDbPath, '.db');
      const existingDb = new DatabaseSync(targetDbPath, { timeout: 10_000 });
      try {
        existingDb.exec('PRAGMA busy_timeout = 10000;');
        existingDb.exec(`VACUUM INTO ${sqlStringLiteral(backupPath)};`);
      } finally {
        existingDb.close();
      }
    }

    const srcDb = new DatabaseSync(srcDbPath, { readOnly: true });
    const targetSwarmDb = new SwarmDb({ dbPath: targetDbPath, busyTimeoutMs: 10_000 });

    let importedKbItems = 0;
    let updatedKbItems = 0;
    let skippedKbItems = 0;
    let importedSkillDeltas = 0;
    let copiedBlobs = 0;
    let finalStats: ReturnType<typeof readDbStats>;

    try {
      const hasMemoryTable = Boolean(
        (
          srcDb
            .prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'memory_items'`)
            .get() as { ok?: number } | undefined
        )?.ok,
      );
      const hasDeltasTable = Boolean(
        (
          srcDb
            .prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'skill_deltas'`)
            .get() as { ok?: number } | undefined
        )?.ok,
      );

      const srcMemoryRows: RawMemoryRow[] = hasMemoryTable
        ? (srcDb
            .prepare(`SELECT * FROM memory_items ORDER BY created_at ASC`)
            .all()
            .map((r) => Object.assign({}, r)) as unknown as RawMemoryRow[])
        : [];
      const srcDeltaRows: RawSkillDeltaRow[] = hasDeltasTable
        ? (srcDb
            .prepare(`SELECT * FROM skill_deltas ORDER BY revision ASC, created_at ASC`)
            .all()
            .map((r) => Object.assign({}, r)) as unknown as RawSkillDeltaRow[])
        : [];

      const idMap = new Map<string, string>(); // src memory_item.id -> target memory_item.id

      targetSwarmDb.inImmediateTransaction(() => {
        const hasProject = (projectId: string | null): boolean =>
          Boolean(
            projectId &&
              targetSwarmDb.get<{ ok: number }>(`SELECT 1 AS ok FROM projects WHERE id = ?`, projectId),
          );
        const hasWorkItem = (itemId: string | null): boolean =>
          Boolean(
            itemId &&
              targetSwarmDb.get<{ ok: number }>(`SELECT 1 AS ok FROM work_items WHERE id = ?`, itemId),
          );
        const hasMember = (memberId: string | null): boolean =>
          Boolean(
            memberId &&
              targetSwarmDb.get<{ ok: number }>(`SELECT 1 AS ok FROM members WHERE id = ?`, memberId),
          );

        for (const row of srcMemoryRows) {
          const validProjectId = hasProject(row.project_id) ? row.project_id : null;
          const validSourceItemId = hasWorkItem(row.source_item_id) ? row.source_item_id : null;
          const validAuthorMemberId = hasMember(row.author_member_id) ? row.author_member_id : null;

          // Promote project/work_item scoped cards whose source project doesn't exist in semifinal DB to team scope
          const effectiveScope =
            validProjectId || row.scope === 'team' ? row.scope : 'team';

          const meta = parseJsonObjectSafe(row.metadata_json);
          if (row.project_id && !validProjectId) {
            meta['migratedFromProjectId'] = row.project_id;
          }
          if (row.source_item_id && !validSourceItemId) {
            meta['migratedFromItemId'] = row.source_item_id;
          }
          if (row.scope !== effectiveScope) {
            meta['migratedFromScope'] = row.scope;
          }
          const nextMetaJson = JSON.stringify(meta);

          const existingById = targetSwarmDb.get<{
            id: string;
            revision: number;
            updated_at: string;
          }>(`SELECT id, revision, updated_at FROM memory_items WHERE id = ?`, row.id);

          if (existingById) {
            idMap.set(row.id, existingById.id);
            if (row.revision > existingById.revision || row.updated_at > existingById.updated_at) {
              targetSwarmDb.run(
                `UPDATE memory_items
                 SET scope = ?, project_id = ?, source_item_id = ?, kind = ?, category = ?,
                     title = ?, summary = ?, detail_doc = ?, tags_json = ?, status = ?,
                     revision = ?, hit_count = MAX(hit_count, ?),
                     useful_votes = MAX(useful_votes, ?), fail_votes = MAX(fail_votes, ?),
                     author_member_id = ?, author_name = ?, promoted_automatically = ?,
                     metadata_json = ?, updated_at = ?
                 WHERE id = ?`,
                effectiveScope,
                validProjectId,
                validSourceItemId,
                row.kind,
                row.category,
                row.title,
                row.summary,
                row.detail_doc,
                row.tags_json,
                row.status,
                row.revision,
                row.hit_count,
                row.useful_votes,
                row.fail_votes,
                validAuthorMemberId,
                row.author_name,
                row.promoted_automatically,
                nextMetaJson,
                row.updated_at,
                row.id,
              );
              reindexMemoryFts(targetSwarmDb, row);
              updatedKbItems++;
            } else {
              skippedKbItems++;
            }
            continue;
          }

          // Deduplicate identical seeded cards (same category + case-insensitive title + summary)
          const existingByTitle = targetSwarmDb.get<{
            id: string;
            summary: string;
            detail_doc: string | null;
          }>(
            `SELECT id, summary, detail_doc FROM memory_items
             WHERE LOWER(category) = LOWER(?) AND LOWER(title) = LOWER(?)
             LIMIT 1`,
            row.category,
            row.title,
          );
          if (
            existingByTitle &&
            existingByTitle.summary === row.summary &&
            (existingByTitle.detail_doc ?? '') === (row.detail_doc ?? '')
          ) {
            idMap.set(row.id, existingByTitle.id);
            skippedKbItems++;
            continue;
          }

          targetSwarmDb.run(
            `INSERT INTO memory_items (
              id, scope, project_id, source_item_id, kind, category, title, summary, detail_doc,
              tags_json, status, revision, hit_count, useful_votes, fail_votes,
              author_member_id, author_name, promoted_automatically, metadata_json,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            row.id,
            effectiveScope,
            validProjectId,
            validSourceItemId,
            row.kind,
            row.category,
            row.title,
            row.summary,
            row.detail_doc,
            row.tags_json,
            row.status,
            row.revision,
            row.hit_count,
            row.useful_votes,
            row.fail_votes,
            validAuthorMemberId,
            row.author_name,
            row.promoted_automatically,
            nextMetaJson,
            row.created_at,
            row.updated_at,
          );
          reindexMemoryFts(targetSwarmDb, row);
          idMap.set(row.id, row.id);
          importedKbItems++;
        }

        // Merge ACE skill_deltas for all mapped memory_items
        for (const delta of srcDeltaRows) {
          const targetMemoryId = idMap.get(delta.memory_item_id);
          if (!targetMemoryId) continue;

          const validDeltaSourceItemId = hasWorkItem(delta.source_item_id)
            ? delta.source_item_id
            : null;
          const res = targetSwarmDb.run(
            `INSERT OR IGNORE INTO skill_deltas (
              id, memory_item_id, revision, action,
              prev_title, prev_summary, prev_detail_doc, prev_status,
              next_title, next_summary, next_detail_doc, next_status,
              rationale, source_item_id, author_name, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            delta.id,
            targetMemoryId,
            delta.revision,
            delta.action,
            delta.prev_title as SQLInputValue,
            delta.prev_summary as SQLInputValue,
            delta.prev_detail_doc as SQLInputValue,
            delta.prev_status as SQLInputValue,
            delta.next_title,
            delta.next_summary,
            delta.next_detail_doc as SQLInputValue,
            delta.next_status,
            delta.rationale,
            validDeltaSourceItemId,
            delta.author_name,
            delta.created_at,
          );
          if (res.changes > 0) {
            importedSkillDeltas++;
          }
        }
      });

      // Copy ONLY blobs referenced by merged memory_items / skill_deltas
      const referencedBlobs = collectReferencedBlobHashes(
        srcDb,
        srcMemoryRows,
        srcDeltaRows,
        srcBlobsDir,
      );
      if (referencedBlobs.size > 0) {
        const targetBlobsDir = path.join(targetDir, 'blobs');
        fs.mkdirSync(targetBlobsDir, { recursive: true });
        for (const sha of referencedBlobs) {
          const srcBlob = path.join(srcBlobsDir, sha);
          const dstBlob = path.join(targetBlobsDir, sha);
          if (!fs.existsSync(dstBlob)) {
            fs.copyFileSync(srcBlob, dstBlob);
            copiedBlobs++;
          }
        }
      }

      finalStats = readDbStats(targetSwarmDb.db);
    } finally {
      srcDb.close();
      targetSwarmDb.close();
    }

    return {
      mode: 'merge-kb-only',
      dataDir: targetDir,
      ...(backupPath ? { backupPath } : {}),
      importedKbItems,
      updatedKbItems,
      skippedKbItems,
      importedSkillDeltas,
      copiedBlobs,
      restoredSecret: false,
      stats: finalStats,
    };
  } finally {
    if (tempExtractDir) {
      fs.rmSync(tempExtractDir, { recursive: true, force: true });
    }
  }
}

export async function runSnapshotCommand(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs(argv, {
    booleanFlags: ['merge-kb-only', 'force', 'json'],
    valueFlags: ['data-dir', 'db-path', 'out', 'in'],
  });

  if (getBoolFlag(parsed.flags, 'help') || parsed.positionals.length === 0) {
    printSnapshotHelp();
    return 0;
  }

  const sub = parsed.positionals[0]!;
  const asJson = getBoolFlag(parsed.flags, 'json');

  if (sub === 'export') {
    const dataDir =
      getStringFlag(parsed.flags, 'data-dir') ?? process.env['AGENTSWARM_DATA_DIR'] ?? './data';
    const dbPath = getStringFlag(parsed.flags, 'db-path') ?? process.env['AGENTSWARM_DB_PATH'];
    const out = getStringFlag(parsed.flags, 'out');
    const force = getBoolFlag(parsed.flags, 'force');

    if (!out) {
      throw new CliUsageError(
        'Missing required flag --out <dest.tar.gz|dir>. Usage: agentswarm snapshot export --data-dir <dir> --out <dest.tar.gz|dir>',
      );
    }

    const res = exportSnapshot({ dataDir, dbPath, out, force });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return 0;
    }

    console.log(`Snapshot exported (${res.format}): ${res.outPath}`);
    console.log(
      `  Stats : projects=${res.manifest.stats.projects}, items=${res.manifest.stats.items}, kb=${res.manifest.stats.kbItems}, deltas=${res.manifest.stats.skillDeltas}, blobs=${res.manifest.stats.blobs}`,
    );
    console.log(
      `  DB    : ${res.manifest.dbBytes} bytes (WAL-safe VACUUM INTO), secret=${res.manifest.hasServerSecret ? 'included' : 'none'}`,
    );
    return 0;
  }

  if (sub === 'import') {
    const inPath = getStringFlag(parsed.flags, 'in');
    const dataDir =
      getStringFlag(parsed.flags, 'data-dir') ?? process.env['AGENTSWARM_DATA_DIR'];
    const mergeKbOnly = getBoolFlag(parsed.flags, 'merge-kb-only');

    if (!inPath) {
      throw new CliUsageError(
        'Missing required flag --in <src.tar.gz|dir>. Usage: agentswarm snapshot import --in <src.tar.gz|dir> --data-dir <targetDir> [--merge-kb-only]',
      );
    }
    if (!dataDir) {
      throw new CliUsageError(
        'Missing required flag --data-dir <targetDir>. Specify the destination data directory explicitly.',
      );
    }

    const res = importSnapshot({ inPath, dataDir, mergeKbOnly });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return 0;
    }

    console.log(`Snapshot imported (${res.mode}) into ${res.dataDir}`);
    if (res.backupPath) {
      console.log(`  Backup : ${res.backupPath}`);
    }
    if (res.mode === 'merge-kb-only') {
      console.log(
        `  Merged : +${res.importedKbItems} KB items (${res.updatedKbItems} updated, ${res.skippedKbItems} unchanged), +${res.importedSkillDeltas} skill deltas, +${res.copiedBlobs} referenced blobs`,
      );
      console.log(
        `  Target : projects=${res.stats.projects}, items=${res.stats.items} (untouched), kb=${res.stats.kbItems}`,
      );
    } else {
      console.log(
        `  State  : projects=${res.stats.projects}, items=${res.stats.items}, kb=${res.stats.kbItems}, deltas=${res.stats.skillDeltas}, blobs=${res.copiedBlobs}, secret=${res.restoredSecret ? 'restored' : 'none'}`,
      );
    }
    return 0;
  }

  throw new CliUsageError(`Unknown snapshot subcommand "${sub}". Use: export | import`);
}
