import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ClaimConflictError,
  ResourceLeaseConflictError,
  SwarmEngine,
  parseMentions,
  toLogicalPosixPath,
} from '../src/index.js';

function createTempEngine() {
  const dir = mkdtempSync(join(tmpdir(), 'asw-core-test-'));
  const engine = new SwarmEngine({
    dataDir: dir,
    dbPath: join(dir, 'swarm.db'),
  });
  return {
    engine,
    dir,
    cleanup: () => {
      engine.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('SQLite WAL mode, auth tokens (SHA-256 hashed), and revocation', () => {
  const { engine, cleanup } = createTempEngine();
  try {
    assert.equal(engine.db.getJournalMode().toLowerCase(), 'wal');

    const boot = engine.bootstrapAdmin('root_admin');
    assert.ok(boot.token && boot.token.startsWith('asw_'));
    assert.equal(boot.member.role, 'admin');

    // Idempotent bootstrap does not rotate token
    const bootAgain = engine.bootstrapAdmin('root_admin');
    assert.equal(bootAgain.token, null);
    assert.equal(bootAgain.member.id, boot.member.id);

    // Issue member token and verify SHA-256 storage (raw token never stored)
    const alice = engine.issueMemberToken({
      name: 'alice',
      displayName: 'Alice Chen',
      role: 'member',
    });
    const rawRow = engine.db.get<{ token_hash: string }>(
      `SELECT token_hash FROM members WHERE id = ?`,
      alice.member.id,
    );
    assert.ok(rawRow);
    assert.notEqual(rawRow.token_hash, alice.token);
    assert.equal(rawRow.token_hash.length, 64);

    assert.equal(engine.authenticateToken(alice.token)?.id, alice.member.id);
    assert.equal(engine.authenticateToken('asw_invalid'), null);

    // Revoke immediately blocks auth
    engine.revokeMemberToken(alice.member.id);
    assert.equal(engine.authenticateToken(alice.token), null);
  } finally {
    cleanup();
  }
});

test('Atomic CAS claims collision, RACE_LOTTERY coexistence, and TTL auto-expiry', () => {
  const { engine, cleanup } = createTempEngine();
  try {
    const alice = engine.issueMemberToken({ name: 'alice', role: 'member' }).member;
    const bob = engine.issueMemberToken({ name: 'bob', role: 'member' }).member;
    const ensured = engine.ensureWorkItem({ title: 'Kernel Race Analysis' });
    const item = ensured.item;

    const sAlice = engine.registerSession({
      memberId: alice.id,
      projectId: ensured.project.id,
      itemId: item.id,
      host: 'mac-alice',
      harness: 'claude',
      model: 'claude-sonnet',
      reliabilityTier: 'high',
      role: 'solver',
    });
    const sBob = engine.registerSession({
      memberId: bob.id,
      projectId: ensured.project.id,
      itemId: item.id,
      host: 'win-bob',
      harness: 'codex',
      model: 'gpt-5',
      reliabilityTier: 'standard',
      role: 'solver',
    });

    const t0 = Date.parse('2026-06-01T10:00:00.000Z');

    // Alice claims EXCLUSIVE with ttl=30s
    const c1 = engine.acquireClaim({
      itemId: item.id,
      scopeKey: 'heap-analysis',
      mode: 'EXCLUSIVE',
      sessionId: sAlice.id,
      ttlSec: 30,
      nowMs: t0,
    });
    assert.equal(c1.claim.status, 'ACTIVE');
    assert.equal(c1.envelope.leaseRemainingSec, 30);

    // Same session idempotently renews
    const renewed = engine.acquireClaim({
      itemId: item.id,
      scopeKey: 'heap-analysis',
      mode: 'EXCLUSIVE',
      sessionId: sAlice.id,
      ttlSec: 30,
      nowMs: t0 + 5_000,
    });
    assert.equal(renewed.claim.id, c1.claim.id);

    // Bob collides at t0 + 10s (both EXCLUSIVE and RACE_LOTTERY must fail against EXCLUSIVE)
    assert.throws(
      () =>
        engine.acquireClaim({
          itemId: item.id,
          scopeKey: 'heap-analysis',
          mode: 'EXCLUSIVE',
          sessionId: sBob.id,
          ttlSec: 30,
          nowMs: t0 + 10_000,
        }),
      (err: unknown) => {
        assert.ok(err instanceof ClaimConflictError);
        assert.equal(err.holders.length, 1);
        assert.equal(err.holders[0]?.sessionId, sAlice.id);
        assert.ok(err.envelope);
        return true;
      },
    );

    assert.throws(
      () =>
        engine.acquireClaim({
          itemId: item.id,
          scopeKey: 'heap-analysis',
          mode: 'RACE_LOTTERY',
          sessionId: sBob.id,
          ttlSec: 30,
          nowMs: t0 + 10_000,
        }),
      ClaimConflictError,
    );

    // After TTL expiry (t0 + 5s + 30s = t0 + 35s), Bob acquires cleanly and Alice's claim is marked EXPIRED
    const cBob = engine.acquireClaim({
      itemId: item.id,
      scopeKey: 'heap-analysis',
      mode: 'EXCLUSIVE',
      sessionId: sBob.id,
      ttlSec: 60,
      nowMs: t0 + 36_000,
    });
    assert.equal(cBob.claim.sessionId, sBob.id);
    assert.equal(engine.claims.getClaimById(c1.claim.id)?.status, 'EXPIRED');

    // RACE_LOTTERY allows multiple concurrent holders on the same scope
    const r1 = engine.acquireClaim({
      itemId: item.id,
      scopeKey: 'fuzz-mutations',
      mode: 'RACE_LOTTERY',
      sessionId: sAlice.id,
      ttlSec: 120,
      nowMs: t0 + 36_000,
    });
    const r2 = engine.acquireClaim({
      itemId: item.id,
      scopeKey: 'fuzz-mutations',
      mode: 'RACE_LOTTERY',
      sessionId: sBob.id,
      ttlSec: 120,
      nowMs: t0 + 36_000,
    });
    assert.notEqual(r1.claim.id, r2.claim.id);
    assert.equal(
      engine.claims.listClaimsForItem(item.id, true, t0 + 36_000).filter((c) => c.scopeKey === 'fuzz-mutations').length,
      2,
    );
  } finally {
    cleanup();
  }
});

test('Generic ResourceLease conflict, maxUses budget exhaustion, and TTL expiry', () => {
  const { engine, cleanup } = createTempEngine();
  try {
    const alice = engine.issueMemberToken({ name: 'alice' }).member;
    const bob = engine.issueMemberToken({ name: 'bob' }).member;
    const ensured = engine.ensureWorkItem({ title: 'Sandbox Device' });
    const s1 = engine.registerSession({ memberId: alice.id, projectId: ensured.project.id });
    const s2 = engine.registerSession({ memberId: bob.id, projectId: ensured.project.id });

    const t0 = Date.parse('2026-06-01T12:00:00.000Z');
    const leased = engine.acquireResourceLease({
      itemId: ensured.item.id,
      resourceKey: 'gpu-box-01',
      resourceType: 'hardware',
      sessionId: s1.id,
      ttlSec: 60,
      maxUses: 2,
      nowMs: t0,
    });

    assert.throws(
      () =>
        engine.acquireResourceLease({
          itemId: ensured.item.id,
          resourceKey: 'gpu-box-01',
          sessionId: s2.id,
          ttlSec: 60,
          nowMs: t0 + 10_000,
        }),
      ResourceLeaseConflictError,
    );

    const u1 = engine.consumeResourceLeaseUse(leased.lease.id, s1.id, t0 + 15_000);
    assert.equal(u1.exhausted, false);
    assert.equal(u1.lease.usesCount, 1);

    const u2 = engine.consumeResourceLeaseUse(leased.lease.id, s1.id, t0 + 20_000);
    assert.equal(u2.exhausted, true);
    assert.equal(u2.lease.status, 'RELEASED');

    // Now Bob can acquire immediately
    const bobLease = engine.acquireResourceLease({
      itemId: ensured.item.id,
      resourceKey: 'gpu-box-01',
      sessionId: s2.id,
      ttlSec: 30,
      nowMs: t0 + 21_000,
    });
    assert.equal(bobLease.lease.sessionId, s2.id);
  } finally {
    cleanup();
  }
});

test('Session budget caps trigger DUMP_STATE_AND_STOP and emit session_stop', () => {
  const { engine, cleanup } = createTempEngine();
  try {
    const m = engine.issueMemberToken({ name: 'deepseek_bot' }).member;
    const ensured = engine.ensureWorkItem({ title: 'Budgeted Task' });
    const session = engine.registerSession({
      memberId: m.id,
      projectId: ensured.project.id,
      itemId: ensured.item.id,
      reliabilityTier: 'lottery',
      maxSteps: 2,
    });

    const stopEvents: unknown[] = [];
    engine.eventBus.subscribe((evt) => {
      if (evt.type === 'session_stop') stopEvents.push(evt);
    });

    const r1 = engine.reportWork({
      itemId: ensured.item.id,
      sessionId: session.id,
      kind: 'PROGRESS',
      title: 'Step 1',
      summary: 'Running initial pass',
    });
    assert.equal(r1.envelope.directive, 'CONTINUE');

    const r2 = engine.reportWork({
      itemId: ensured.item.id,
      sessionId: session.id,
      kind: 'PROGRESS',
      title: 'Step 2',
      summary: 'Hit budget cap',
    });
    assert.equal(r2.envelope.directive, 'DUMP_STATE_AND_STOP');
    assert.match(r2.envelope.formatted, /DIRECTIVE: DUMP_STATE_AND_STOP/);
    assert.equal(stopEvents.length, 1);
  } finally {
    cleanup();
  }
});

test('BoardEvent idempotency, mention parser ignores code blocks, lottery trust state, CaseFile & WarBoard caps, BlobStore OS-neutral paths', () => {
  const { engine, cleanup } = createTempEngine();
  try {
    // Mention parser ignores fenced & inline code blocks
    const parsed = parseMentions(
      [
        'Hey @Alice and @all check @#crypto ref #42 and #7!',
        'Inline `@fake_user @#fake_chan #999` should be ignored.',
        '```python',
        '# @inside_code @#inside_chan #888',
        'email = "test@example.com"',
        '```',
      ].join('\n'),
    );
    assert.deepEqual(parsed.mentions, ['alice', 'all']);
    assert.deepEqual(parsed.channelMentions, ['crypto']);
    assert.deepEqual(parsed.replyToSeqs, [7, 42]);

    // OS-neutral BlobStore paths
    assert.equal(
      toLogicalPosixPath('C:\\Users\\bob\\Desktop\\..\\exploit.py', 'Kyber Drift'),
      'artifacts/kyber-drift/exploit.py',
    );
    assert.equal(
      toLogicalPosixPath('/Users/alice/secret/solve.py', 'Kyber Drift'),
      'artifacts/kyber-drift/solve.py',
    );

    const alice = engine.issueMemberToken({ name: 'alice' }).member;
    const bob = engine.issueMemberToken({ name: 'bob' }).member;
    const ensured = engine.ensureWorkItem({ title: 'Stele Verification' });

    const sLottery = engine.registerSession({
      memberId: alice.id,
      projectId: ensured.project.id,
      itemId: ensured.item.id,
      reliabilityTier: 'lottery',
    });
    const sVerifier = engine.registerSession({
      memberId: bob.id,
      projectId: ensured.project.id,
      itemId: ensured.item.id,
      reliabilityTier: 'high',
      role: 'verifier',
    });

    // Board idempotency on requestId
    const b1 = engine.postBoardMessage({
      projectId: ensured.project.id,
      itemId: ensured.item.id,
      sessionId: sLottery.id,
      body: 'Ping @bob on #1',
      requestId: 'req-unique-1',
    });
    const b2 = engine.postBoardMessage({
      projectId: ensured.project.id,
      itemId: ensured.item.id,
      sessionId: sLottery.id,
      body: 'Ping @bob on #1',
      requestId: 'req-unique-1',
    });
    assert.equal(b1.deduplicated, false);
    assert.equal(b2.deduplicated, true);
    assert.equal(b1.event.seq, b2.event.seq);

    // Lottery finding without repro+artifact -> UNVERIFIED
    const fUnverified = engine.reportWork({
      itemId: ensured.item.id,
      sessionId: sLottery.id,
      kind: 'FINDING',
      title: 'A'.repeat(90), // exceeds 60 chars -> clamped!
      summary: 'B'.repeat(220), // exceeds 160 chars -> clamped!
    });
    assert.equal(fUnverified.finding?.trustState, 'UNVERIFIED');
    assert.ok((fUnverified.finding?.title.length ?? 999) <= 60);
    assert.ok((fUnverified.finding?.summary.length ?? 999) <= 160);
    assert.ok(fUnverified.finding?.detailDoc); // overflow preserved in L3

    // Peer verify flips UNVERIFIED -> VERIFIED
    const verified = engine.verifyFinding(fUnverified.finding!.id, sVerifier.id);
    assert.equal(verified.trustState, 'VERIFIED');
    assert.equal(verified.verifiedBySessionId, sVerifier.id);

    // Lottery finding WITH repro_cmd + artifact -> VERIFIED immediately
    const art = engine.uploadArtifact({
      itemId: ensured.item.id,
      sessionId: sLottery.id,
      kind: 'REPRO',
      filename: 'C:\\Users\\alice\\repro.py',
      content: 'print("ok")\n',
      reproCmd: 'python3 repro.py',
    });
    assert.equal(art.artifact.logicalPath, 'artifacts/stele-verification/repro.py');
    assert.ok(!art.artifact.logicalPath.includes('C:'));
    assert.ok(!art.artifact.logicalPath.includes('/Users/'));

    const fBacked = engine.reportWork({
      itemId: ensured.item.id,
      sessionId: sLottery.id,
      kind: 'FINDING',
      title: 'Reproduced offset leak',
      summary: 'Verified with artifact + repro_cmd',
      reproCmd: 'python3 repro.py',
      artifactId: art.artifact.id,
    });
    assert.equal(fBacked.finding?.trustState, 'VERIFIED');

    // CaseFile hard cap <= 1200 tokens under heavy load
    for (let i = 0; i < 40; i++) {
      engine.reportWork({
        itemId: ensured.item.id,
        sessionId: sVerifier.id,
        kind: i % 2 === 0 ? 'FINDING' : 'DEAD_END',
        title: `Entry ${i}: detailed diagnostic observation`,
        summary: `Long summary payload number ${i} with repeated details about memory layout and protocol parsing steps`,
        detailDoc: 'HUGE L3 DETAIL '.repeat(500),
        invalidationCond: 'Reopen if version changes',
      });
    }
    const caseFile = engine.buildCaseFile(ensured.item.id, { maxTokens: 1200 });
    assert.ok(
      caseFile.estimatedTokens <= 1200,
      `Expected <= 1200 tokens, got ${caseFile.estimatedTokens}`,
    );
    assert.equal(caseFile.truncated, true);
    assert.ok(!caseFile.rendered.includes('HUGE L3 DETAIL'));

    // WarBoard hard cap <= 100 lines even with 130 items
    for (let i = 0; i < 130; i++) {
      engine.ensureWorkItem({ title: `Batch Task ${i}` });
    }
    const board = engine.formatWarBoard(ensured.project.id);
    const lineCount = board.split('\n').length;
    assert.ok(lineCount <= 100, `Expected <= 100 lines, got ${lineCount}`);
  } finally {
    cleanup();
  }
});

test('Multi-connection SQLite WAL BEGIN IMMEDIATE CAS serialization', () => {
  const { engine: engineA, dir, cleanup } = createTempEngine();
  const engineB = new SwarmEngine({
    dataDir: dir,
    dbPath: join(dir, 'swarm.db'),
  });
  try {
    const alice = engineA.issueMemberToken({ name: 'alice_conn' }).member;
    const bob = engineA.issueMemberToken({ name: 'bob_conn' }).member;
    const item = engineA.ensureWorkItem({ title: 'Shared WAL Target' }).item;
    const sA = engineA.registerSession({ memberId: alice.id, projectId: item.projectId });
    const sB = engineB.registerSession({ memberId: bob.id, projectId: item.projectId });

    const winners: string[] = [];
    const conflicts: string[] = [];

    for (const [eng, sid] of [
      [engineA, sA.id],
      [engineB, sB.id],
    ] as const) {
      try {
        eng.acquireClaim({
          itemId: item.id,
          scopeKey: 'single-writer-lock',
          mode: 'EXCLUSIVE',
          sessionId: sid,
          ttlSec: 120,
        });
        winners.push(sid);
      } catch (err) {
        if (err instanceof ClaimConflictError) {
          conflicts.push(sid);
        } else {
          throw err;
        }
      }
    }

    assert.equal(winners.length, 1);
    assert.equal(conflicts.length, 1);
  } finally {
    engineB.close();
    cleanup();
  }
});

test('REFUSED_BY_FILTER parks without DeadEnd, strips raw filter boilerplate, supports capabilities & pre-v2 DB migration', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { existsSync, writeFileSync } = await import('node:fs');
  const { engine, dir, cleanup } = createTempEngine();
  try {
    const alice = engine.issueMemberToken({ name: 'alice_filter' }).member;
    const ensured = engine.ensureWorkItem({ title: 'Binary Vault Analysis' });

    // Session capabilities stored & persisted
    const session = engine.registerSession({
      memberId: alice.id,
      projectId: ensured.project.id,
      itemId: ensured.item.id,
      harness: 'dshu',
      capabilities: ['uncensored', 'IDA-MCP', 'fast-scout'],
    });
    assert.deepEqual(session.capabilities, ['uncensored', 'ida-mcp', 'fast-scout']);

    const claim = engine.acquireClaim({
      itemId: ensured.item.id,
      scopeKey: 'exploit-assembly',
      sessionId: session.id,
    });

    const releaseEvents: Array<{ data: Record<string, unknown> }> = [];
    engine.eventBus.subscribe((ev) => {
      if (ev.type === 'claim_released') {
        releaseEvents.push({ data: ev.data as Record<string, unknown> });
      }
    });

    // Release with REFUSED_BY_FILTER -> parks claim, ZERO DeadEnds created, clean handoff notice recorded!
    const rel = engine.releaseClaim({
      itemId: ensured.item.id,
      claimId: claim.claim.id,
      sessionId: session.id,
      outcome: 'REFUSED_BY_FILTER',
      exactBlocker: "This request was blocked by Gemini's filters. static unpack needed",
    });
    assert.equal(rel.claim.status, 'RELEASED');
    assert.equal(rel.claim.outcome, 'PARKED');
    assert.match(
      rel.claim.exactBlocker ?? '',
      /^BLOCKED_BY_FILTER: hand off to uncensored\/alternate harness or decompose into neutral sub-tasks/,
    );
    assert.doesNotMatch(rel.claim.exactBlocker ?? '', /blocked by Gemini's filters/i);
    assert.equal(engine.stele.listDeadEndsForItem(ensured.item.id).length, 0);
    assert.equal(releaseEvents.length, 1);
    assert.equal(releaseEvents[0]?.data.refusedByFilter, true);

    // Anti-cascade board & report hygiene strips raw refusal boilerplate
    const dirtyPost = engine.postBoardMessage({
      projectId: ensured.project.id,
      itemId: ensured.item.id,
      sessionId: session.id,
      body: 'Saw error: A response attempt was blocked by upstream safety filters. Switching to neutral parser.',
    });
    assert.match(dirtyPost.event.body, /\[FILTER_EVENT_REDACTED\]/);
    assert.doesNotMatch(dirtyPost.event.body, /A response attempt was blocked/i);

    const dirtyReport = engine.reportWork({
      itemId: ensured.item.id,
      sessionId: session.id,
      kind: 'PROGRESS',
      title: 'Retry note',
      summary: "Hit This request was blocked by Google's safety filters while checking struct.",
    });
    assert.match(dirtyReport.boardEvent.body, /\[FILTER_EVENT_REDACTED\]/);
    assert.doesNotMatch(dirtyReport.boardEvent.body, /This request was blocked by/i);

    // Case File pins Handover Notes right at the top
    const cf = engine.buildCaseFile(ensured.item.id);
    assert.ok(cf.handoverNotes.length >= 1);
    assert.match(cf.rendered, /## Handover Notes/);
    assert.match(cf.rendered, /BLOCKED_BY_FILTER:/);

    // Verify safe migration on a pre-v2 SQLite DB lacking `capabilities_json` & `handover_note`
    const legacyDir = mkdtempSync(join(tmpdir(), 'asw-legacy-mig-'));
    const legacyDbPath = join(legacyDir, 'legacy.db');
    try {
      const rawDb = new DatabaseSync(legacyDbPath);
      rawDb.exec(`
        CREATE TABLE members (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, role TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, token_prefix TEXT NOT NULL, revoked_at TEXT, created_at TEXT NOT NULL);
        CREATE TABLE projects (id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, pack_id TEXT NOT NULL DEFAULT 'generic', is_default INTEGER NOT NULL DEFAULT 0, config_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE work_items (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, slug TEXT NOT NULL, aliases_json TEXT NOT NULL DEFAULT '[]', title TEXT NOT NULL, category TEXT NOT NULL DEFAULT 'general', description TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'ACTIVE', is_terminal INTEGER NOT NULL DEFAULT 0, postmortem_open INTEGER NOT NULL DEFAULT 0, postmortem_scopes_json TEXT NOT NULL DEFAULT '[]', version INTEGER NOT NULL DEFAULT 1, attachments_json TEXT NOT NULL DEFAULT '[]', endpoints_json TEXT NOT NULL DEFAULT '[]', metadata_json TEXT NOT NULL DEFAULT '{}', solved_by_session_id TEXT, solved_by_member_id TEXT, solved_by_label TEXT, solved_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (project_id, slug));
        CREATE TABLE sessions (id TEXT PRIMARY KEY, member_id TEXT NOT NULL, member_name TEXT NOT NULL, project_id TEXT, item_id TEXT, host TEXT NOT NULL DEFAULT 'local', os TEXT NOT NULL DEFAULT 'unknown', harness TEXT NOT NULL DEFAULT 'unknown', model TEXT NOT NULL DEFAULT 'unknown', reliability_tier TEXT NOT NULL DEFAULT 'standard', role TEXT NOT NULL DEFAULT 'solver', status TEXT NOT NULL DEFAULT 'ACTIVE', step_count INTEGER NOT NULL DEFAULT 0, max_steps INTEGER, max_duration_sec INTEGER, last_seen_seq INTEGER NOT NULL DEFAULT 0, started_at TEXT NOT NULL, last_heartbeat_at TEXT NOT NULL, stopped_at TEXT);
        CREATE TABLE resource_leases (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, item_id TEXT NOT NULL, resource_key TEXT NOT NULL, resource_type TEXT NOT NULL DEFAULT 'generic', endpoint TEXT, session_id TEXT NOT NULL, member_id TEXT NOT NULL, member_name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'ACTIVE', ttl_sec INTEGER NOT NULL DEFAULT 180, max_uses INTEGER, uses_count INTEGER NOT NULL DEFAULT 0, metadata_json TEXT NOT NULL DEFAULT '{}', expires_at TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, released_at TEXT);
        CREATE TABLE claims (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, item_id TEXT NOT NULL, scope_key TEXT NOT NULL, mode TEXT NOT NULL DEFAULT 'EXCLUSIVE', session_id TEXT NOT NULL, member_id TEXT NOT NULL, member_name TEXT NOT NULL, resource_lease_id TEXT, status TEXT NOT NULL DEFAULT 'ACTIVE', outcome TEXT CHECK (outcome IN ('DONE', 'PARKED', 'DEAD_END')), exact_blocker TEXT, ttl_sec INTEGER NOT NULL DEFAULT 300, expires_at TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, released_at TEXT);
        CREATE TABLE directives (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, item_id TEXT, target_session_id TEXT, kind TEXT NOT NULL CHECK (kind IN ('CONTINUE', 'STEER', 'PIVOT', 'PAUSE', 'STOP_IMMEDIATELY', 'DUMP_STATE_AND_STOP')), reason TEXT NOT NULL DEFAULT '', issued_by TEXT NOT NULL DEFAULT 'system', status TEXT NOT NULL DEFAULT 'PENDING', metadata_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, delivered_at TEXT, acked_at TEXT);
      `);
      rawDb.close();

      const migrated = new SwarmEngine({ dataDir: legacyDir, dbPath: legacyDbPath });
      const m = migrated.issueMemberToken({ name: 'mig_user' }).member;
      const ses = migrated.registerSession({
        memberId: m.id,
        capabilities: ['uncensored'],
      });
      assert.deepEqual(ses.capabilities, ['uncensored']);
      const proj = migrated.getOrBootstrapDefaultProject();
      const dirIssued = migrated.issueDirective({
        projectId: proj.id,
        targetSessionId: ses.id,
        kind: 'HANDOVER_SOON',
        reason: '80% budget',
      });
      assert.equal(dirIssued.kind, 'HANDOVER_SOON');
      migrated.close();
    } finally {
      rmSync(legacyDir, { recursive: true, force: true });
    }

    // Verify exportSnapshot produces a standalone SQLite + blobs + .server_secret copy that boots cleanly!
    writeFileSync(join(dir, '.server_secret'), 'deadbeef'.repeat(8) + '\n', 'utf8');
    const uploadedArt = engine.uploadArtifact({
      itemId: ensured.item.id,
      sessionId: session.id,
      kind: 'SOLVE_SCRIPT',
      filename: 'parse_table.py',
      content: 'print("parsed ok")\n',
    }).artifact;

    const snapDir = mkdtempSync(join(tmpdir(), 'asw-snap-dest-'));
    try {
      const snap = engine.exportSnapshot(snapDir);
      assert.equal(snap.hasServerSecret, true);
      assert.ok(snap.stats.blobsCopied >= 1);
      assert.ok(snap.stats.dbSizeBytes > 0);
      assert.equal(existsSync(snap.manifestPath), true);
      assert.equal(existsSync(join(snapDir, '.server_secret')), true);

      const restored = new SwarmEngine({ dataDir: snapDir });
      try {
        const restoredItem = restored.workItems.getById(ensured.item.id);
        assert.ok(restoredItem);
        assert.equal(restoredItem.slug, ensured.item.slug);
        const restoredBlob = restored.getArtifactContent(uploadedArt.id);
        assert.equal(restoredBlob.content.toString('utf8'), 'print("parsed ok")\n');
        const status = restored.getSnapshotStatus();
        assert.ok(status.counts.workItems >= 1);
        assert.ok(status.blobsCount >= 1);
      } finally {
        restored.close();
      }
    } finally {
      rmSync(snapDir, { recursive: true, force: true });
    }
  } finally {
    cleanup();
  }
});

test('85/90 Handover Protocol fires HANDOVER_SOON at >=80% budget, persists handover_note, and delta_only emits compact diffs', () => {
  const { engine, cleanup } = createTempEngine();
  try {
    const m = engine.issueMemberToken({ name: 'relay_agent' }).member;
    const ensured = engine.ensureWorkItem({ title: 'Long Horizon Task' });
    const session = engine.registerSession({
      memberId: m.id,
      projectId: ensured.project.id,
      itemId: ensured.item.id,
      maxSteps: 5,
      maxDurationSec: 100,
    });

    const t0 = Date.parse(session.startedAt);
    // Steps 1..3 (20%, 40%, 60%) -> CONTINUE
    for (let i = 1; i <= 3; i++) {
      const r = engine.heartbeatSession(session.id, { incrementSteps: 1, nowMs: t0 + i * 5_000 });
      assert.equal(r.budgetExceeded, false);
      assert.equal(r.handoverSoon, false);
    }

    // Step 4 (80%) -> HANDOVER_SOON!
    const hb4 = engine.heartbeatSession(session.id, { incrementSteps: 1, nowMs: t0 + 20_000 });
    assert.equal(hb4.budgetExceeded, false);
    assert.equal(hb4.handoverSoon, true);
    assert.equal(hb4.handoverDirective?.kind, 'HANDOVER_SOON');

    const env80 = engine.buildEnvelopeForContext({
      projectId: ensured.project.id,
      itemId: ensured.item.id,
      sessionId: session.id,
      nowMs: t0 + 20_000,
    });
    assert.equal(env80.directive, 'HANDOVER_SOON');
    assert.match(env80.formatted, /DIRECTIVE: HANDOVER_SOON/);

    // Release PARKED with compact handover_note -> pinned at top of Living Case File
    const clm = engine.acquireClaim({
      itemId: ensured.item.id,
      scopeKey: 'stage-2-solver',
      sessionId: session.id,
      nowMs: t0 + 21_000,
    });
    engine.releaseClaim({
      itemId: ensured.item.id,
      claimId: clm.claim.id,
      sessionId: session.id,
      outcome: 'PARKED',
      handoverNote: 'Key bytes 0..23 recovered via LLL; run Z3 on 2-round trace for bytes 24..31.',
      nowMs: t0 + 22_000,
    });

    const fullCf = engine.buildCaseFile(ensured.item.id, { nowMs: t0 + 22_000 });
    assert.match(fullCf.rendered, /## Handover Notes/);
    assert.match(fullCf.rendered, /Key bytes 0\.\.23 recovered/);

    // Step 5 (100%) -> DUMP_STATE_AND_STOP!
    const hb5 = engine.heartbeatSession(session.id, { incrementSteps: 1, nowMs: t0 + 25_000 });
    assert.equal(hb5.budgetExceeded, true);
    assert.equal(hb5.stopDirective?.kind, 'DUMP_STATE_AND_STOP');

    // Delta-only CaseFile vs full CaseFile
    const s2 = engine.registerSession({
      memberId: m.id,
      projectId: ensured.project.id,
      itemId: ensured.item.id,
    });
    for (let i = 0; i < 12; i++) {
      engine.reportWork({
        itemId: ensured.item.id,
        sessionId: s2.id,
        kind: i % 2 === 0 ? 'FINDING' : 'DEAD_END',
        title: `Historical item ${i}`,
        summary: `Prior context details number ${i} that should not repeat in delta_only mode.`,
      });
    }
    const cursorSeq = engine.board.getLatestSeq(ensured.project.id);
    const fullBefore = engine.buildCaseFile(ensured.item.id);
    const emptyDelta = engine.buildCaseFile(ensured.item.id, {
      sinceSeq: cursorSeq,
      deltaOnly: true,
    });
    assert.equal(emptyDelta.isDelta, true);
    assert.match(emptyDelta.rendered, /no new changes since/);
    assert.ok(emptyDelta.estimatedTokens < fullBefore.estimatedTokens);

    engine.reportWork({
      itemId: ensured.item.id,
      sessionId: s2.id,
      kind: 'FINDING',
      title: 'Fresh Delta Discovery',
      summary: 'Only this new finding should appear in delta_only output.',
    });
    const newDelta = engine.buildCaseFile(ensured.item.id, {
      sinceSeq: cursorSeq,
      deltaOnly: true,
    });
    assert.equal(newDelta.isDelta, true);
    assert.match(newDelta.rendered, /Fresh Delta Discovery/);
    assert.doesNotMatch(newDelta.rendered, /Historical item 0/);
    assert.ok(
      newDelta.estimatedTokens < 250,
      `Expected delta <= 250 tokens, got ${newDelta.estimatedTokens}`,
    );
  } finally {
    cleanup();
  }
});
