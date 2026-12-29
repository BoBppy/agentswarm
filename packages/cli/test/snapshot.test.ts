import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SwarmEngine } from '@agentswarm/core';
import { BUILTIN_PACKS } from '@agentswarm/packs';
import {
  SNAPSHOT_DB_FILENAME,
  SNAPSHOT_MANIFEST_FILENAME,
  exportSnapshot,
  importSnapshot,
  runCli,
  type SnapshotManifest,
} from '../src/index.js';

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('snapshot: hot WAL-safe export (while active writer holds WAL open) -> full restore & --merge-kb-only', async (t) => {
  const root = makeTmpDir('agentswarm-snapshot-test-');
  const prelimDataDir = path.join(root, 'prelim-vps-data');
  const archiveOut = path.join(root, 'prelim-snapshot.tar.gz');
  const dirOut = path.join(root, 'prelim-snapshot-dir');
  const restoredDataDir = path.join(root, 'restored-lan-data');
  const semifinalDataDir = path.join(root, 'semifinal-lan-data');

  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 1) Spin up live Preliminary VPS SwarmEngine (WAL mode!) and leave it OPEN while exporting!
  const prelimEngine = new SwarmEngine({
    dataDir: prelimDataDir,
    packs: BUILTIN_PACKS,
    defaultProject: { slug: 'ctf-prelim', name: 'CTF Preliminary', packId: 'ctf' },
  });
  t.after(() => {
    try {
      prelimEngine.close();
    } catch {
      // already closed
    }
  });

  assert.equal(prelimEngine.db.getJournalMode().toLowerCase(), 'wal');

  // Write .server_secret just like startSwarmServer does
  const secretValue = 'a'.repeat(64);
  fs.writeFileSync(path.join(prelimDataDir, '.server_secret'), `${secretValue}\n`, { mode: 0o600 });

  const admin = prelimEngine.bootstrapAdmin('captain', 'asw_prelim_admin_token').member;
  const prelimProject = prelimEngine.getOrBootstrapDefaultProject();

  // Create preliminary challenges + artifacts (one referenced by KB, one unreferenced!)
  const chall1 = prelimEngine.ensureWorkItem({
    project: prelimProject.slug,
    title: 'Prelim Crypto ARX-ZUC-256',
    category: 'crypto',
    description: 'Preliminary challenge that should NOT clutter semifinal War-Room',
    memberId: admin.id,
  });
  const chall2 = prelimEngine.ensureWorkItem({
    project: prelimProject.slug,
    title: 'Prelim Web WasmHub',
    category: 'web',
    memberId: admin.id,
  });

  const { artifact: referencedArt } = prelimEngine.uploadArtifact({
    itemId: chall1.item.id,
    memberId: admin.id,
    authorName: 'captain',
    kind: 'SOLVE_SCRIPT',
    filename: 'lll_glitch_filter.py',
    content: '# Reusable LLL glitch-row outlier filter\nprint("verified")\n',
    verified: true,
  });

  const { artifact: unreferencedArt } = prelimEngine.uploadArtifact({
    itemId: chall2.item.id,
    memberId: admin.id,
    authorName: 'captain',
    kind: 'LOG',
    filename: 'prelim_only_dump.bin',
    content: 'PRELIMINARY_ONLY_BLOB_DO_NOT_COPY_IN_KB_MERGE',
  });

  // Add KB items (1 team card referencing artifact sha256 + 1 project-scoped CJK card with ACE PATCH!)
  const kb1 = prelimEngine.kb.propose({
    action: 'PROPOSE',
    scope: 'team',
    kind: 'TRICK',
    category: 'crypto',
    title: 'Filter LWE Glitch Rows Before LLL',
    summary: 'Discard outlier rows via residual norm before Kannan embedding.',
    detailDoc: `Reference script artifact ${referencedArt.id} (sha256: ${referencedArt.sha256}).`,
    tags: ['lwe', 'lll', 'crypto'],
    sourceItemId: chall1.item.id,
    authorMemberId: admin.id,
    authorName: 'captain',
    forceActivate: true,
  });
  assert.equal(kb1.accepted, true);

  const kb1Patched = prelimEngine.kb.propose({
    action: 'PATCH',
    targetKbId: kb1.item.id,
    title: 'Filter LWE Glitch Rows Before LLL',
    summary: 'Discard outlier rows via residual norm and verify SHAKE256 weight order before LLL.',
    detailDoc: `Updated playbook referencing ${referencedArt.id} (${referencedArt.sha256}).`,
    rationale: 'Added weight-order pitfall from CTF prelims',
    sourceItemId: chall1.item.id,
    authorName: 'captain',
  });
  assert.equal(kb1Patched.accepted, true);

  const kb2 = prelimEngine.kb.propose({
    action: 'PROPOSE',
    scope: 'project',
    projectId: prelimProject.id,
    kind: 'PITFALL',
    category: 'web',
    title: 'Go 反代路径穿越归一化陷阱',
    summary: '不要盲信前端 WAF 拦截，先验证后端 clean path 是否保留双编码分号。',
    detailDoc: '实测案例：先测 raw TCP 请求再构造 payload。',
    tags: ['waf', 'go', 'path-normalization'],
    authorName: 'captain',
    forceActivate: true,
  });
  assert.equal(kb2.accepted, true);

  // Confirm active uncheckpointed WAL file exists right now while exporting!
  const walFile = path.join(prelimDataDir, `${SNAPSHOT_DB_FILENAME}-wal`);
  assert.equal(fs.existsSync(walFile), true, 'Active WAL file should exist during live export');

  // 2) Hot WAL-safe export to BOTH `.tar.gz` and directory while prelimEngine is STILL OPEN!
  const exportCode = await runCli([
    'snapshot',
    'export',
    '--data-dir',
    prelimDataDir,
    '--out',
    archiveOut,
  ]);
  assert.equal(exportCode, 0);
  assert.equal(fs.existsSync(archiveOut), true);

  const dirExport = exportSnapshot({ dataDir: prelimDataDir, out: dirOut });
  assert.equal(dirExport.format, 'dir');
  assert.equal(dirExport.manifest.hasServerSecret, true);
  assert.equal(dirExport.manifest.stats.projects, 1);
  assert.equal(dirExport.manifest.stats.items, 2);
  assert.ok(dirExport.manifest.stats.kbItems >= 2);
  assert.ok(dirExport.manifest.stats.skillDeltas >= 3);
  assert.equal(dirExport.manifest.stats.blobs, 2);
  assert.ok(dirExport.manifest.timestamp.length > 10);

  const manifestOnDisk = JSON.parse(
    fs.readFileSync(path.join(dirOut, SNAPSHOT_MANIFEST_FILENAME), 'utf8'),
  ) as SnapshotManifest;
  assert.equal(manifestOnDisk.stats.items, 2);
  assert.equal(manifestOnDisk.stats.blobs, 2);

  // 3) Full Restore into fresh targetDir, then restore AGAIN to verify automatic backup!
  const restoreCode = await runCli([
    'snapshot',
    'import',
    '--in',
    archiveOut,
    '--data-dir',
    restoredDataDir,
  ]);
  assert.equal(restoreCode, 0);
  assert.equal(
    fs.readFileSync(path.join(restoredDataDir, '.server_secret'), 'utf8').trim(),
    secretValue,
  );
  assert.equal(
    fs.existsSync(path.join(restoredDataDir, 'blobs', referencedArt.sha256)),
    true,
  );
  assert.equal(
    fs.existsSync(path.join(restoredDataDir, 'blobs', unreferencedArt.sha256)),
    true,
  );

  // Boot a real SwarmEngine on the restored LAN dataDir!
  const restoredEngine = new SwarmEngine({
    dataDir: restoredDataDir,
    packs: BUILTIN_PACKS,
  });
  try {
    const projects = restoredEngine.projects.list();
    assert.equal(projects.length, 1);
    assert.equal(projects[0]!.slug, 'ctf-prelim');
    const items = restoredEngine.workItems.listByProject(projects[0]!.id);
    assert.equal(items.length, 2);
    const searchRes = restoredEngine.kb.search({ query: 'Kannan SHAKE256' });
    assert.ok(searchRes.hits.some((h) => h.id === kb1.item.id));
  } finally {
    restoredEngine.close();
  }

  // Second full restore onto existing targetDir must create a timestamped backup directory
  const restoreAgain = importSnapshot({ inPath: archiveOut, dataDir: restoredDataDir });
  assert.equal(restoreAgain.mode, 'full-restore');
  assert.ok(restoreAgain.backupPath && fs.existsSync(restoreAgain.backupPath));

  // 4) --merge-kb-only into a fresh Offline Semifinal LAN DB that ALREADY has semifinal challenges!
  const semifinalEngine = new SwarmEngine({
    dataDir: semifinalDataDir,
    packs: BUILTIN_PACKS,
    defaultProject: { slug: 'ctf-semifinal', name: 'CTF Semifinal LAN', packId: 'ctf' },
  });
  const sfAdmin = semifinalEngine.bootstrapAdmin('captain', 'asw_semifinal_admin').member;
  const sfProject = semifinalEngine.getOrBootstrapDefaultProject();
  semifinalEngine.ensureWorkItem({
    project: sfProject.slug,
    title: 'Semifinal Pwn Kernel-01',
    category: 'pwn',
    memberId: sfAdmin.id,
  });
  semifinalEngine.close();

  const mergeRes = importSnapshot({
    inPath: archiveOut,
    dataDir: semifinalDataDir,
    mergeKbOnly: true,
  });
  assert.equal(mergeRes.mode, 'merge-kb-only');
  assert.ok(mergeRes.backupPath && fs.existsSync(mergeRes.backupPath), 'Existing semifinal DB backed up');
  assert.ok(mergeRes.importedKbItems >= 2);
  assert.ok(mergeRes.importedSkillDeltas >= 3);
  assert.equal(mergeRes.copiedBlobs, 1, 'ONLY the referenced blob should be copied');
  assert.equal(mergeRes.stats.projects, 1, 'Semifinal project count untouched');
  assert.equal(mergeRes.stats.items, 1, 'ZERO preliminary challenges leaked into semifinal War-Room');

  // Verify ONLY referenced blob copied, NOT unreferenced preliminary blob!
  assert.equal(
    fs.existsSync(path.join(semifinalDataDir, 'blobs', referencedArt.sha256)),
    true,
    'Referenced KB blob copied',
  );
  assert.equal(
    fs.existsSync(path.join(semifinalDataDir, 'blobs', unreferencedArt.sha256)),
    false,
    'Unreferenced preliminary blob must NOT be copied in --merge-kb-only',
  );

  // Reopen semifinal SwarmEngine and verify War-Room clean + English & CJK FTS5 search + ACE deltas!
  const sfVerify = new SwarmEngine({
    dataDir: semifinalDataDir,
    packs: BUILTIN_PACKS,
  });
  try {
    const sfProjects = sfVerify.projects.list();
    assert.equal(sfProjects.length, 1);
    assert.equal(sfProjects[0]!.slug, 'ctf-semifinal');
    const sfItems = sfVerify.workItems.listByProject(sfProjects[0]!.id);
    assert.equal(sfItems.length, 1);
    assert.equal(sfItems[0]!.title, 'Semifinal Pwn Kernel-01');

    // English FTS5 hit
    const enHits = sfVerify.kb.search({ query: 'SHAKE256 LLL', scope: 'team' });
    assert.ok(enHits.hits.some((h) => h.id === kb1.item.id), 'Merged English KB card searchable via FTS5');
    // CJK FTS5 hit (project-scoped prelim card was automatically promoted to team scope!)
    const zhHits = sfVerify.kb.search({ query: '路径穿越 归一化', scope: 'team' });
    assert.ok(zhHits.hits.some((h) => h.id === kb2.item.id), 'Merged CJK KB card promoted to team & searchable via FTS5');

    // ACE skill_deltas history preserved!
    const detail = sfVerify.kb.get(kb1.item.id);
    assert.equal(detail.item.revision, 2);
    const deltaRows = sfVerify.db.all<{ id: string }>(
      `SELECT id FROM skill_deltas WHERE memory_item_id = ?`,
      kb1.item.id,
    );
    assert.ok(deltaRows.length >= 2, 'ACE skill_deltas history preserved');
  } finally {
    sfVerify.close();
  }

  // 5) Re-running --merge-kb-only is 100% idempotent (0 duplicates!)
  const mergeAgain = importSnapshot({
    inPath: archiveOut,
    dataDir: semifinalDataDir,
    mergeKbOnly: true,
  });
  assert.equal(mergeAgain.importedKbItems, 0);
  assert.equal(mergeAgain.updatedKbItems, 0);
  assert.ok(mergeAgain.skippedKbItems >= 2);
  assert.equal(mergeAgain.copiedBlobs, 0);
});
