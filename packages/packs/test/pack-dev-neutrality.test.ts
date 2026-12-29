import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ClaimConflictError,
  FailClosedError,
  SwarmEngine,
} from '@agentswarm/core';
import { claimModulePath, devPack } from '../src/dev/index.js';

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...collectTsFiles(full));
    } else if (entry.endsWith('.ts') || entry.endsWith('.sql')) {
      out.push(full);
    }
  }
  return out;
}

test('Layer A (@agentswarm/core) works completely without pack-ctf registered using pack-dev skeleton', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'asw-dev-neutral-test-'));
  const engine = new SwarmEngine({
    dataDir: dir,
    dbPath: join(dir, 'swarm.db'),
    packs: [devPack], // NOTE: ctfPack is NOT registered!
    defaultProject: {
      slug: 'agentswarm-repo',
      name: 'AgentSwarm Engineering',
      packId: 'dev',
    },
  });

  try {
    // Confirm pack-ctf is NOT registered
    assert.equal(engine.packs.has('ctf'), false);
    assert.equal(engine.packs.has('dev'), true);
    assert.equal(engine.packs.findTool('ctf_submit_flag'), null);
    assert.ok(engine.packs.findTool('dev_request_review', 'dev'));

    const maintainer = engine.bootstrapAdmin('maintainer').member;
    const devA = engine.issueMemberToken({ name: 'dev_a' }).member;
    const devB = engine.issueMemberToken({ name: 'dev_b' }).member;

    const issue = engine.ensureWorkItem({
      title: 'Fix SSE reconnect race',
      category: 'bugfix',
      description: 'Avoid dropping events between Last-Event-ID replay and live subscription',
      metadata: {
        repo: 'agentswarm',
        branch: 'fix/sse-reconnect',
        pr_number: 42,
        priority: 'p1',
        module_paths: ['packages/server/src/sse.ts'],
      },
      session: { memberId: devA.id, harness: 'codex', model: 'gpt-5' },
    });
    assert.equal(issue.action, 'CREATED');
    assert.equal(issue.project.packId, 'dev');
    assert.equal(issue.item.metadata.pr_number, 42);

    const sA = issue.session!;
    const sB = engine.registerSession({
      memberId: devB.id,
      projectId: issue.project.id,
      itemId: issue.item.id,
      harness: 'claude',
      model: 'claude-opus',
    });

    // War-board renders pack-dev columns (ISSUE/PR, REPO, BRANCH) without any CTF columns
    const warBoard = engine.formatWarBoard(issue.project.id);
    assert.match(warBoard, /ISSUE\/PR/);
    assert.match(warBoard, /REPO/);
    assert.match(warBoard, /fix\/sse-reconne/);
    assert.ok(!warBoard.includes('CHALLENGE'));

    // Exclusive module/path scope claim blocks concurrent edit on the same path
    const pathClaim = claimModulePath(engine, {
      itemId: issue.item.id,
      modulePath: 'packages\\server\\src\\sse.ts',
      sessionId: sA.id,
    });
    assert.equal(pathClaim.scopeKey, 'path:packages/server/src/sse.ts');

    assert.throws(
      () =>
        claimModulePath(engine, {
          itemId: issue.item.id,
          modulePath: 'packages/server/src/sse.ts',
          sessionId: sB.id,
        }),
      ClaimConflictError,
    );

    // Upload patch artifact and invoke `dev_request_review` via generic pack tool executor
    const patchArt = engine.uploadArtifact({
      itemId: issue.item.id,
      sessionId: sA.id,
      kind: 'PATCH',
      filename: 'sse.patch',
      content: 'diff --git a/packages/server/src/sse.ts b/packages/server/src/sse.ts\n',
    }).artifact;

    const reviewRes = (await engine.executePackTool(
      'dev_request_review',
      {
        item_id: issue.item.slug,
        review_of: 'PR #42 (fix/sse-reconnect)',
        summary: 'Buffer live events during replay; unit tests green.',
        artifact_id: patchArt.id,
      },
      { sessionId: sA.id, projectId: issue.project.id },
    )) as { ticket: { id: string; status: string; kind: string } };

    assert.equal(reviewRes.ticket.status, 'PENDING_APPROVAL');
    assert.equal(reviewRes.ticket.kind, 'dev_merge_approval');

    // Human maintainer approves merge -> atomically flips WorkItem to MERGED & revokes path claim!
    const resolved = engine.resolveApprovalTicket(reviewRes.ticket.id, {
      decision: 'APPROVED',
      resolvedByMemberId: maintainer.id,
      resolutionNote: 'LGTM, merged to main',
    });
    assert.equal(resolved.ticket.status, 'APPROVED');

    const mergedItem = engine.workItems.getById(issue.item.id)!;
    assert.equal(mergedItem.status, 'MERGED');
    assert.equal(mergedItem.isTerminal, true);
    assert.equal(engine.claims.getClaimById(pathClaim.claim.id)?.status, 'REVOKED');

    // ensureWorkItem short-circuits with ALREADY_TERMINAL + STOP_IMMEDIATELY
    const rejoined = engine.ensureWorkItem({
      title: 'fix_sse_reconnect_race',
      sessionId: sB.id,
    });
    assert.equal(rejoined.action, 'ALREADY_TERMINAL');
    assert.equal(rejoined.isTerminal, true);
    assert.equal(rejoined.envelope.directive, 'STOP_IMMEDIATELY');

    // Further non-postmortem mutations fail closed
    assert.throws(
      () =>
        engine.reportWork({
          itemId: issue.item.id,
          sessionId: sB.id,
          kind: 'PROGRESS',
          title: 'Extra commit',
          summary: 'Should be blocked after MERGED',
        }),
      FailClosedError,
    );
  } finally {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Static architecture guard: packages/core/src contains ZERO CTF-specific hardcoding', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  // Compiled test lives at packages/packs/dist/test/pack-dev-neutrality.test.js
  const coreSrcDir = resolve(here, '../../../core/src');
  const files = collectTsFiles(coreSrcDir);
  assert.ok(files.length > 5, `Expected core source files under ${coreSrcDir}`);

  const forbiddenTokens = [
    'ctf_submit_flag',
    'flag_submissions',
    'pack-ctf',
    'ctfPack',
    'FLAG_SOLVED',
    'attempts_remaining',
    'target_leases',
  ];

  for (const file of files) {
    const content = readFileSync(file, 'utf8');
    for (const token of forbiddenTokens) {
      assert.equal(
        content.includes(token),
        false,
        `Layer A violation: found CTF-specific token "${token}" in ${file}`,
      );
    }
  }
});
