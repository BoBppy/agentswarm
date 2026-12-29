import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FailClosedError, SwarmEngine, sha256Hex } from '../src/index.js';

function createTempEngine() {
  const dir = mkdtempSync(join(tmpdir(), 'asw-ensure-test-'));
  const engine = new SwarmEngine({
    dataDir: dir,
    dbPath: join(dir, 'swarm.db'),
    defaultProject: { slug: 'workspace-main', name: 'Workspace Main', packId: 'generic' },
  });
  return {
    engine,
    cleanup: () => {
      engine.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('ensureWorkItem multi-dimensional dedup (slug, sha256, endpoint, filename+title) and default project bootstrap', () => {
  const { engine, cleanup } = createTempEngine();
  try {
    const alice = engine.issueMemberToken({ name: 'alice' }).member;
    const bob = engine.issueMemberToken({ name: 'bob' }).member;
    const fileHash = sha256Hex('kyber-drift-binary-payload-v1');

    // 1. Auto-bootstraps default project & creates item
    const created = engine.ensureWorkItem({
      title: 'Kyber Drift',
      category: 'crypto',
      description: 'Lattice challenge with noisy oracle',
      attachmentNames: ['kyber_server.py', 'Dockerfile'],
      attachmentHashes: [fileHash],
      endpoint: 'http://198.51.100.12:1337/oracle',
      session: { memberId: alice.id, harness: 'pi', model: 'claude-opus' },
    });
    assert.equal(created.action, 'CREATED');
    assert.equal(created.project.slug, 'workspace-main');
    assert.equal(created.project.isDefault, true);
    assert.equal(created.item.slug, 'kyber-drift');
    assert.equal(created.envelope.directive, 'CONTINUE');

    // 2. Canonical slug normalization: `kyber_drift` and `kyber-drift` both join existing!
    const joinedUnderscore = engine.ensureWorkItem({
      title: 'kyber_drift',
      session: { memberId: bob.id, harness: 'codex', model: 'gpt-5' },
    });
    assert.equal(joinedUnderscore.action, 'JOINED_EXISTING');
    assert.equal(joinedUnderscore.matchReason, 'slug');
    assert.equal(joinedUnderscore.item.id, created.item.id);

    const joinedHyphen = engine.ensureWorkItem({
      title: '  KYBER-DRIFT  ',
    });
    assert.equal(joinedHyphen.action, 'JOINED_EXISTING');
    assert.equal(joinedHyphen.matchReason, 'slug');
    assert.equal(joinedHyphen.item.id, created.item.id);

    // 3. Matching by overlapping sha256 hash even when teammate typed a totally different title
    const joinedByHash = engine.ensureWorkItem({
      title: 'Weird Lattice Box',
      attachmentHashes: [fileHash],
    });
    assert.equal(joinedByHash.action, 'JOINED_EXISTING');
    assert.equal(joinedByHash.matchReason, 'attachment_hash');
    assert.equal(joinedByHash.item.id, created.item.id);

    // 4. Matching by normalized endpoint (`nc host port` matches `http://host:port/oracle`)
    const joinedByEndpoint = engine.ensureWorkItem({
      title: 'Unknown Port 1337 Service',
      endpoint: 'nc 198.51.100.12 1337',
    });
    assert.equal(joinedByEndpoint.action, 'JOINED_EXISTING');
    assert.equal(joinedByEndpoint.matchReason, 'endpoint');
    assert.equal(joinedByEndpoint.item.id, created.item.id);

    // 5. Matching by exact non-generic attachment filename + similar title
    const joinedByFileAndTitle = engine.ensureWorkItem({
      title: 'Kyber Drift v2',
      attachmentNames: ['kyber_server.py'],
    });
    assert.equal(joinedByFileAndTitle.action, 'JOINED_EXISTING');
    assert.equal(joinedByFileAndTitle.matchReason, 'attachment_name_title');
    assert.equal(joinedByFileAndTitle.item.id, created.item.id);

    // 6. Unrelated item sharing only generic `Dockerfile` does NOT falsely merge!
    const separate = engine.ensureWorkItem({
      title: 'Completely Different Web App',
      attachmentNames: ['Dockerfile'],
    });
    assert.equal(separate.action, 'CREATED');
    assert.notEqual(separate.item.id, created.item.id);

    // 7. Switching default project
    const p2 = engine.createProject({ slug: 'second-proj', name: 'Second Project' });
    engine.setDefaultProject(p2.slug);
    assert.equal(engine.getOrBootstrapDefaultProject().id, p2.id);
  } finally {
    cleanup();
  }
});

test('Terminal Fail-Closed guard, STOP_IMMEDIATELY on ensureWorkItem, Pause guard, and Postmortem slot exception', () => {
  const { engine, cleanup } = createTempEngine();
  try {
    const alice = engine.issueMemberToken({ name: 'alice' }).member;
    const bob = engine.issueMemberToken({ name: 'bob' }).member;

    const ensured = engine.ensureWorkItem({
      title: 'Target Alpha',
      session: { memberId: alice.id, harness: 'claude', model: 'opus' },
    });
    const sAlice = ensured.session!;
    const sBob = engine.registerSession({
      memberId: bob.id,
      projectId: ensured.project.id,
      itemId: ensured.item.id,
      harness: 'pi',
      model: 'sonnet',
    });

    const clm = engine.acquireClaim({
      itemId: ensured.item.id,
      scopeKey: 'recon',
      sessionId: sBob.id,
    });

    // Pause blocks mutations with PAUSE directive
    engine.setWorkItemPaused(ensured.item.id, true, 'admin');
    assert.throws(
      () =>
        engine.reportWork({
          itemId: ensured.item.id,
          sessionId: sBob.id,
          kind: 'PROGRESS',
          title: 'Still working',
          summary: 'Should be blocked while paused',
        }),
      (err: unknown) => {
        assert.ok(err instanceof FailClosedError);
        assert.equal(err.code, 'ITEM_PAUSED');
        assert.equal(err.envelope.directive, 'PAUSE');
        return true;
      },
    );

    // Resume allows work again
    engine.setWorkItemPaused(ensured.item.id, false, 'admin');
    const prog = engine.reportWork({
      itemId: ensured.item.id,
      sessionId: sBob.id,
      kind: 'PROGRESS',
      title: 'Resumed',
      summary: 'Back online',
    });
    assert.equal(prog.envelope.directive, 'CONTINUE');

    // Transition to terminal DONE -> revokes active claims & emits STOP_IMMEDIATELY
    const term = engine.markWorkItemTerminal(ensured.item.id, {
      sessionId: sAlice.id,
      reason: 'Completed analysis',
    });
    assert.equal(term.item.isTerminal, true);
    assert.equal(term.item.status, 'DONE');
    assert.equal(term.revokedClaims, 1);
    assert.equal(engine.claims.getClaimById(clm.claim.id)?.status, 'REVOKED');

    // Latecomer calling ensureWorkItem immediately gets terminal short-circuit + STOP_IMMEDIATELY!
    const late = engine.ensureWorkItem({
      title: 'target_alpha',
      sessionId: sBob.id,
    });
    assert.equal(late.action, 'ALREADY_TERMINAL');
    assert.equal(late.isTerminal, true);
    assert.equal(late.envelope.directive, 'STOP_IMMEDIATELY');
    assert.match(late.envelope.formatted, /DIRECTIVE: STOP_IMMEDIATELY/);

    // Non-postmortem mutations are strictly Fail-Closed
    assert.throws(
      () =>
        engine.acquireClaim({
          itemId: ensured.item.id,
          scopeKey: 'exploit-attempt',
          sessionId: sBob.id,
        }),
      (err: unknown) => {
        assert.ok(err instanceof FailClosedError);
        assert.equal(err.code, 'ITEM_TERMINAL');
        assert.equal(err.envelope.directive, 'STOP_IMMEDIATELY');
        return true;
      },
    );

    assert.throws(
      () =>
        engine.reportWork({
          itemId: ensured.item.id,
          sessionId: sBob.id,
          kind: 'FINDING',
          title: 'Late finding',
          summary: 'Blocked on terminal item',
        }),
      FailClosedError,
    );

    // Authorized postmortem slot (DISTILL) + WRITEUP upload ARE permitted!
    const pmClaim = engine.acquireClaim({
      itemId: ensured.item.id,
      scopeKey: 'DISTILL',
      sessionId: sBob.id,
    });
    assert.equal(pmClaim.claim.status, 'ACTIVE');
    assert.equal(pmClaim.envelope.directive, 'CONTINUE');

    const wpArt = engine.uploadArtifact({
      itemId: ensured.item.id,
      sessionId: sBob.id,
      kind: 'WRITEUP',
      filename: 'postmortem.md',
      content: '# Postmortem summary\n',
    });
    assert.equal(wpArt.artifact.kind, 'WRITEUP');
  } finally {
    cleanup();
  }
});
