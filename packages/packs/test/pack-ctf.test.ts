import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FailClosedError,
  ResourceLeaseConflictError,
  SwarmEngine,
} from '@agentswarm/core';
import {
  acquireTargetLease,
  broadcastIsomorphismIntel,
  ctfPack,
  exportChallengeBundle,
  findRelatedIntel,
  markChallengeSolved,
  submitFlag,
  useTargetLease,
} from '../src/index.js';

function createCtfEngine() {
  const dir = mkdtempSync(join(tmpdir(), 'asw-ctf-test-'));
  const engine = new SwarmEngine({
    dataDir: dir,
    dbPath: join(dir, 'swarm.db'),
    packs: [ctfPack],
    defaultProject: {
      slug: 'ctf2026',
      name: 'CTF 2026',
      packId: 'ctf',
      config: { flag_regex: '^(?:flag|CTF|DEMOCTF)\\{[^\\r\\n{}]+\\}$' },
    },
  });
  return {
    engine,
    cleanup: () => {
      engine.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('pack-ctf TargetInstance lease exclusion, battery exhaustion, and atomic revocation on SOLVED', () => {
  const { engine, cleanup } = createCtfEngine();
  try {
    const alice = engine.issueMemberToken({ name: 'alice_pwn' }).member;
    const bob = engine.issueMemberToken({ name: 'bob_pwn' }).member;

    const chall = engine.ensureWorkItem({
      title: 'Fragile Heap Box',
      category: 'pwn',
      endpoint: 'nc 10.0.50.10 9999',
      metadata: { points: 500, attempts_remaining: 20 },
    });

    const sAlice = engine.registerSession({
      memberId: alice.id,
      projectId: chall.project.id,
      itemId: chall.item.id,
      harness: 'pi',
    });
    const sBob = engine.registerSession({
      memberId: bob.id,
      projectId: chall.project.id,
      itemId: chall.item.id,
      harness: 'claude',
    });

    const lease = acquireTargetLease(engine, {
      itemId: chall.item.id,
      sessionId: sAlice.id,
      endpoint: 'http://10.0.50.10:9999/',
      proto: 'tcp',
      singleSession: true,
      maxUses: 2,
      ttlSec: 120,
    });

    // Bob cannot collide on the same target endpoint (even expressed as `nc host port`)
    assert.throws(
      () =>
        acquireTargetLease(engine, {
          itemId: chall.item.id,
          sessionId: sBob.id,
          endpoint: 'nc 10.0.50.10 9999',
          proto: 'nc',
        }),
      ResourceLeaseConflictError,
    );

    const u1 = useTargetLease(engine, lease.lease.id, sAlice.id);
    assert.equal(u1.exhausted, false);

    // Human Mark Solved revokes active lease + claims & opens POSTMORTEM
    const clm = engine.acquireClaim({
      itemId: chall.item.id,
      scopeKey: 'rop-chain',
      sessionId: sAlice.id,
    });

    const solvedEvents: unknown[] = [];
    engine.eventBus.subscribe((e) => {
      if (e.type === 'item_solved') solvedEvents.push(e);
    });

    const solved = markChallengeSolved(engine, {
      itemId: chall.item.id,
      memberId: alice.id,
      flag: 'CTF{target_lease_revoked_ok}',
    });
    assert.equal(solved.item.status, 'SOLVED');
    assert.equal(solved.revokedClaims, 1);
    assert.equal(solved.revokedLeases, 1);
    assert.equal(engine.claims.getClaimById(clm.claim.id)?.status, 'REVOKED');
    assert.equal(engine.claims.getResourceLeaseById(lease.lease.id)?.status, 'REVOKED');
    assert.equal(solvedEvents.length, 1);

    // Latecomer ensureWorkItem gets ALREADY_SOLVED + STOP_IMMEDIATELY immediately!
    const late = engine.ensureWorkItem({
      title: 'fragile_heap_box',
      sessionId: sBob.id,
    });
    assert.equal(late.action, 'ALREADY_SOLVED');
    assert.equal(late.isTerminal, true);
    assert.equal(late.envelope.directive, 'STOP_IMMEDIATELY');
  } finally {
    cleanup();
  }
});

test('pack-ctf Submission Governor: format check, repro requirement, dedup, >10 accept, <=10 verifier gate, <=3 approval gate, and post-SOLVED fail-closed', async () => {
  const { engine, cleanup } = createCtfEngine();
  try {
    const admin = engine.bootstrapAdmin('captain').member;
    const alice = engine.issueMemberToken({ name: 'alice' }).member;
    const bob = engine.issueMemberToken({ name: 'bob' }).member;

    // ---- Case A: >10 attempts (format check, repro check, wrong dedup, then accept via pack tool) ----
    const challHigh = engine.ensureWorkItem({
      title: 'Easy Web SSTI',
      category: 'web',
      metadata: { points: 200, attempts_remaining: 15 },
    });
    const sAlice = engine.registerSession({
      memberId: alice.id,
      projectId: challHigh.project.id,
      itemId: challHigh.item.id,
      harness: 'claude',
    });
    const sBob = engine.registerSession({
      memberId: bob.id,
      projectId: challHigh.project.id,
      itemId: challHigh.item.id,
      harness: 'codex',
      role: 'verifier',
    });

    // Missing format -> REJECTED_FORMAT (attempts still 15)
    const badFmt = submitFlag(engine, {
      itemId: challHigh.item.id,
      sessionId: sAlice.id,
      flag: 'not_a_valid_flag',
      reproArtifactId: 'missing',
    });
    assert.equal(badFmt.decision, 'REJECTED_FORMAT');
    assert.equal(badFmt.attemptsRemaining, 15);

    // Missing repro artifact -> REJECTED_MISSING_REPRO
    const noRepro = submitFlag(engine, {
      itemId: challHigh.item.id,
      sessionId: sAlice.id,
      flag: 'CTF{ssti_flag_1}',
    });
    assert.equal(noRepro.decision, 'REJECTED_MISSING_REPRO');

    // Upload repro script
    const reproHigh = engine.uploadArtifact({
      itemId: challHigh.item.id,
      sessionId: sAlice.id,
      kind: 'SOLVE_SCRIPT',
      filename: 'solve.py',
      content: 'print("CTF{ssti_flag_1}")\n',
      reproCmd: 'python3 solve.py',
    }).artifact;

    // Platform WRONG -> decrements attempts to 14 & records in rejected_flags
    const wrongRes = submitFlag(engine, {
      itemId: challHigh.item.id,
      sessionId: sAlice.id,
      flag: 'CTF{wrong_guess_999}',
      reproArtifactId: reproHigh.id,
      platformOutcome: 'WRONG',
    });
    assert.equal(wrongRes.decision, 'REJECTED_WRONG');
    assert.equal(wrongRes.attemptsRemaining, 14);

    // Resubmitting exact same wrong flag -> REJECTED_DUPLICATE without burning an attempt!
    const dupRes = submitFlag(engine, {
      itemId: challHigh.item.id,
      sessionId: sBob.id,
      flag: 'CTF{wrong_guess_999}',
      reproArtifactId: reproHigh.id,
    });
    assert.equal(dupRes.decision, 'REJECTED_DUPLICATE');
    assert.equal(dupRes.attemptsRemaining, 14);

    // Accept via generic `executePackTool('ctf_submit_flag', ...)`
    const bobClaim = engine.acquireClaim({
      itemId: challHigh.item.id,
      scopeKey: 'waf-bypass',
      sessionId: sBob.id,
    });
    const accepted = (await engine.executePackTool(
      'ctf_submit_flag',
      {
        item_id: challHigh.item.slug,
        flag: 'CTF{ssti_flag_1}',
        repro_artifact_id: reproHigh.id,
      },
      { sessionId: sAlice.id, projectId: challHigh.project.id },
    )) as { decision: string; item: { status: string; version: number; postmortemOpen: boolean; postmortemScopes: string[] } };

    assert.equal(accepted.decision, 'ACCEPTED');
    assert.equal(accepted.item.status, 'SOLVED');
    assert.ok(accepted.item.version >= 3);
    assert.equal(accepted.item.postmortemOpen, true);
    assert.deepEqual(accepted.item.postmortemScopes, ['WRITEUP', 'DISTILL']);
    assert.equal(engine.claims.getClaimById(bobClaim.claim.id)?.status, 'REVOKED');

    // Bob's further solve mutations are Fail-Closed with STOP_IMMEDIATELY!
    assert.throws(
      () =>
        engine.reportWork({
          itemId: challHigh.item.id,
          sessionId: sBob.id,
          kind: 'FINDING',
          title: 'Too late',
          summary: 'Should be rejected fail-closed',
        }),
      (err: unknown) => {
        assert.ok(err instanceof FailClosedError);
        assert.equal(err.envelope.directive, 'STOP_IMMEDIATELY');
        return true;
      },
    );

    // Postmortem WRITEUP & DISTILL claims ARE allowed after SOLVED!
    const wpClaim = engine.acquireClaim({
      itemId: challHigh.item.id,
      scopeKey: 'WRITEUP',
      sessionId: sBob.id,
    });
    assert.equal(wpClaim.claim.status, 'ACTIVE');

    // ---- Case B: attempts_remaining <= 10 requires independent verifier confirmation ----
    const challMed = engine.ensureWorkItem({
      title: 'Medium Crypto Oracle',
      category: 'crypto',
      metadata: { points: 400, attempts_remaining: 8 },
    });
    const reproMed = engine.uploadArtifact({
      itemId: challMed.item.id,
      sessionId: sAlice.id,
      kind: 'SOLVE_SCRIPT',
      filename: 'oracle_solve.py',
      content: 'print("ok")\n',
    }).artifact;

    // Cross-challenge reproArtifactId MUST be rejected!
    const crossArt = submitFlag(engine, {
      itemId: challMed.item.id,
      sessionId: sAlice.id,
      flag: 'CTF{crypto_med_ok}',
      reproArtifactId: reproHigh.id,
    });
    assert.equal(crossArt.decision, 'REJECTED_MISSING_REPRO');

    // First session submission -> NEEDS_VERIFICATION
    const firstMed = submitFlag(engine, {
      itemId: challMed.item.id,
      sessionId: sAlice.id,
      flag: 'CTF{crypto_med_ok}',
      reproArtifactId: reproMed.id,
    });
    assert.equal(firstMed.decision, 'NEEDS_VERIFICATION');
    assert.equal(engine.workItems.getById(challMed.item.id)?.status, 'ACTIVE');

    // Same session trying again still NEEDS_VERIFICATION (cannot self-verify!)
    const selfRetry = submitFlag(engine, {
      itemId: challMed.item.id,
      sessionId: sAlice.id,
      flag: 'CTF{crypto_med_ok}',
      reproArtifactId: reproMed.id,
      verifiedBySessionId: sAlice.id,
    });
    assert.equal(selfRetry.decision, 'NEEDS_VERIFICATION');

    // Distinct verifier session (Bob) confirms same flag -> ACCEPTED & SOLVED!
    const secondMed = submitFlag(engine, {
      itemId: challMed.item.id,
      sessionId: sBob.id,
      flag: 'CTF{crypto_med_ok}',
      reproArtifactId: reproMed.id,
    });
    assert.equal(secondMed.decision, 'ACCEPTED');
    assert.equal(secondMed.item.status, 'SOLVED');

    // ---- Case C: attempts_remaining <= 3 creates PENDING_APPROVAL Needs-You ticket ----
    const challLow = engine.ensureWorkItem({
      title: 'Hard Kernel Escape',
      category: 'pwn',
      metadata: { points: 1000, attempts_remaining: 2 },
    });
    const reproLow = engine.uploadArtifact({
      itemId: challLow.item.id,
      sessionId: sAlice.id,
      kind: 'EXPLOIT',
      filename: 'kexp.py',
      content: 'print("root")\n',
    }).artifact;

    // First candidate -> PENDING_APPROVAL ticket -> human REJECTS
    const lowRejectCandidate = submitFlag(engine, {
      itemId: challLow.item.id,
      sessionId: sAlice.id,
      flag: 'CTF{false_positive_flag}',
      reproArtifactId: reproLow.id,
    });
    assert.equal(lowRejectCandidate.decision, 'PENDING_APPROVAL');
    assert.ok(lowRejectCandidate.ticket);
    assert.equal(lowRejectCandidate.ticket.status, 'PENDING_APPROVAL');

    engine.resolveApprovalTicket(lowRejectCandidate.ticket.id, {
      decision: 'REJECTED',
      resolvedByMemberId: admin.id,
      resolutionNote: 'Looks like local dummy flag',
    });
    assert.equal(engine.workItems.getById(challLow.item.id)?.status, 'ACTIVE');

    // Resubmitting operator-rejected flag is blocked as REJECTED_DUPLICATE
    const dupAfterOpReject = submitFlag(engine, {
      itemId: challLow.item.id,
      sessionId: sAlice.id,
      flag: 'CTF{false_positive_flag}',
      reproArtifactId: reproLow.id,
    });
    assert.equal(dupAfterOpReject.decision, 'REJECTED_DUPLICATE');

    // Real flag -> PENDING_APPROVAL -> human APPROVES -> atomically flips to SOLVED!
    const lowReal = submitFlag(engine, {
      itemId: challLow.item.id,
      sessionId: sAlice.id,
      flag: 'CTF{real_kernel_pwn_flag}',
      reproArtifactId: reproLow.id,
    });
    assert.equal(lowReal.decision, 'PENDING_APPROVAL');
    assert.ok(lowReal.ticket);

    const resolved = engine.resolveApprovalTicket(lowReal.ticket.id, {
      decision: 'APPROVED',
      resolvedByMemberId: admin.id,
      resolutionNote: 'Verified on scoreboard!',
    });
    assert.equal(resolved.ticket.status, 'APPROVED');
    assert.equal(engine.workItems.getById(challLow.item.id)?.status, 'SOLVED');
  } finally {
    cleanup();
  }
});

test('pack-ctf cross-challenge isomorphism INTEL counter & strictly isolated sanitized exportChallengeBundle', () => {
  const { engine, cleanup } = createCtfEngine();
  try {
    const alice = engine.issueMemberToken({
      name: 'alice_rev',
      displayName: 'Alice Lin',
    }).member;
    const bob = engine.issueMemberToken({
      name: 'bob_web',
      displayName: 'Bob Wang',
    }).member;

    const challA = engine.ensureWorkItem({
      title: 'Challenge Alpha',
      category: 'web',
      description: 'Internal staging host 10.10.20.30:8080 by alice_rev',
      metadata: { points: 500, family_tag: 'spring-gateway', tech_stack: 'java17' },
    });
    const challB = engine.ensureWorkItem({
      title: 'Challenge Beta',
      category: 'pwn',
      description: 'SECRET_CHALLENGE_B_MARKER_ONLY_IN_BETA',
      metadata: { points: 600, family_tag: 'spring-gateway', tech_stack: 'java17' },
    });

    const sAlice = engine.registerSession({
      memberId: alice.id,
      projectId: challA.project.id,
      itemId: challA.item.id,
    });
    const sBob = engine.registerSession({
      memberId: bob.id,
      projectId: challB.project.id,
      itemId: challB.item.id,
    });

    // Cross-challenge isomorphism INTEL broadcast from Alpha surfaces as NEW_INTEL on Beta!
    broadcastIsomorphismIntel(engine, {
      itemId: challA.item.id,
      sessionId: sAlice.id,
      familyTag: 'spring-gateway',
      techStack: 'java17',
      title: 'Shared SpEL filter bypass',
      summary: 'Use T(java.lang.Runtime) via unicode escape in gateway route predicate',
    });

    const betaBrief = engine.getWorkBrief({
      project: challB.project.id,
      itemId: challB.item.id,
      sessionId: sBob.id,
    });
    assert.equal(betaBrief.mode, 'CASE_FILE');
    assert.ok(betaBrief.envelope.newIntel >= 1);
    assert.match(betaBrief.envelope.formatted, /NEW_INTEL: [1-9]/);

    const related = findRelatedIntel(engine, {
      projectId: challB.project.id,
      familyTag: 'spring-gateway',
      excludeItemId: challA.item.id,
    });
    assert.equal(related.length, 0);
    const relatedForBeta = findRelatedIntel(engine, {
      projectId: challB.project.id,
      familyTag: 'spring-gateway',
      excludeItemId: challB.item.id,
    });
    assert.equal(relatedForBeta.length, 1);

    // Populate Challenge A with sensitive values (flag, private IP, bearer token, Win/Mac paths, teammate names)
    const solveA = engine.uploadArtifact({
      itemId: challA.item.id,
      sessionId: sAlice.id,
      kind: 'SOLVE_SCRIPT',
      filename: 'C:\\Users\\bob_web\\Desktop\\solve.py',
      content: [
        '# Author: alice_rev & bob_web',
        'TARGET = "http://192.168.1.99:8080/api"',
        'AUTH = "Bearer eyJhbGciOiJIUzI1NiJ9.eyJ1c2VyIjoiYWRtaW4ifQ.signature12345678"',
        'LOCAL = "/Users/alice/work/exploit.py"',
        'WIN = "C:\\\\Users\\\\bob\\\\exp.py"',
        'print("DEMOCTF{top_secret_alpha_flag_99}")',
      ].join('\n'),
      reproCmd: 'python3 /Users/alice/work/solve.py http://10.10.20.30:8080',
      verified: true,
    }).artifact;

    engine.reportWork({
      itemId: challA.item.id,
      sessionId: sAlice.id,
      kind: 'FINDING',
      title: 'Exploit chain for Alpha',
      summary: 'Found RCE against 10.10.20.30:8080 with key sk-live-supersecretapikey123456',
      detailDoc: 'Verified by alice_rev; recovered DEMOCTF{top_secret_alpha_flag_99}',
      reproCmd: 'python3 /home/alice/solve.py',
      artifactId: solveA.id,
    });

    // Populate Challenge B with distinct marker + script to assert ZERO cross-challenge bleed!
    engine.uploadArtifact({
      itemId: challB.item.id,
      sessionId: sBob.id,
      kind: 'SOLVE_SCRIPT',
      filename: 'beta_only_script.py',
      content: 'print("BETA_ONLY_SCRIPT_BODY")\n',
      verified: true,
    });
    engine.reportWork({
      itemId: challB.item.id,
      sessionId: sBob.id,
      kind: 'FINDING',
      title: 'BETA_ONLY_FINDING_TITLE',
      summary: 'BETA_ONLY_FINDING_SUMMARY',
    });

    submitFlag(engine, {
      itemId: challA.item.id,
      sessionId: sAlice.id,
      flag: 'DEMOCTF{top_secret_alpha_flag_99}',
      reproArtifactId: solveA.id,
    });

    // Export Challenge A bundle via exportChallengeBundle (also wired to engine.exportWorkItem)
    const bundle = exportChallengeBundle(engine, challA.item.id);
    assert.equal(bundle.sanitized, true);
    assert.ok(bundle.redactionCount > 0);

    const fileMap = new Map(bundle.files.map((f) => [f.path, f.content]));
    assert.ok(fileMap.has('wp.md'));
    assert.ok(fileMap.has('solve.py'));
    assert.ok(fileMap.has('redacted_log.md'));
    assert.equal(fileMap.has('beta_only_script.py'), false);

    const allExportedText = bundle.files.map((f) => f.content).join('\n');

    // ZERO cross-challenge bleed from Challenge B!
    assert.ok(!allExportedText.includes('SECRET_CHALLENGE_B_MARKER_ONLY_IN_BETA'));
    assert.ok(!allExportedText.includes('BETA_ONLY_SCRIPT_BODY'));
    assert.ok(!allExportedText.includes('BETA_ONLY_FINDING_TITLE'));
    assert.ok(!allExportedText.includes('Challenge Beta'));

    // ZERO sensitive leaks survive sanitization!
    assert.ok(!allExportedText.includes('DEMOCTF{top_secret_alpha_flag_99}'));
    assert.ok(!allExportedText.includes('10.10.20.30'));
    assert.ok(!allExportedText.includes('192.168.1.99'));
    assert.ok(!allExportedText.includes('eyJhbGciOiJIUzI1NiJ9'));
    assert.ok(!allExportedText.includes('sk-live-supersecretapikey123456'));
    assert.ok(!allExportedText.includes('/Users/alice/'));
    assert.ok(!allExportedText.includes('/home/alice/'));
    assert.ok(!allExportedText.includes('C:\\Users\\bob'));
    assert.ok(!allExportedText.includes('alice_rev'));
    assert.ok(!allExportedText.includes('bob_web'));
  } finally {
    cleanup();
  }
});

test('pack-ctf idempotently seeds built-in authorized-ctf-neutral-decomposition SKILL_CARD once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'asw-ctf-seed-test-'));
  const dbPath = join(dir, 'swarm.db');
  const engine1 = new SwarmEngine({
    dataDir: dir,
    dbPath,
    packs: [ctfPack],
    defaultProject: { slug: 'ctf2026', name: 'CTF', packId: 'ctf' },
  });
  try {
    const cards1 = engine1.kb.list({ scope: 'team', category: 'workflow', status: 'ACTIVE' });
    const seeded = cards1.filter(
      (c) => c.metadata.seedSlug === 'authorized-ctf-neutral-decomposition',
    );
    assert.equal(seeded.length, 1);
    assert.equal(seeded[0]?.kind, 'SKILL_CARD');
    assert.match(seeded[0]?.summary ?? '', /REFUSED_BY_FILTER/);
    assert.match(seeded[0]?.detailDoc ?? '', /dshu/);

    const searchRes = engine1.kb.search({ query: 'REFUSED_BY_FILTER decomposition dshu' });
    assert.ok(searchRes.hits.some((h) => h.id === seeded[0]?.id));
  } finally {
    engine1.close();
  }

  // Reopen same DB -> must NOT duplicate built-in seed card
  const engine2 = new SwarmEngine({
    dataDir: dir,
    dbPath,
    packs: [ctfPack],
    defaultProject: { slug: 'ctf2026', name: 'CTF', packId: 'ctf' },
  });
  try {
    const cards2 = engine2.kb.list({ scope: 'team', category: 'workflow', status: 'ACTIVE' });
    const seeded2 = cards2.filter(
      (c) => c.metadata.seedSlug === 'authorized-ctf-neutral-decomposition',
    );
    assert.equal(seeded2.length, 1);
  } finally {
    engine2.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
