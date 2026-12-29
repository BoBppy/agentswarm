import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SanitizerViolationError, SwarmEngine } from '../src/index.js';

function createTempEngine() {
  const dir = mkdtempSync(join(tmpdir(), 'asw-kb-test-'));
  const engine = new SwarmEngine({
    dataDir: dir,
    dbPath: join(dir, 'swarm.db'),
  });
  return {
    engine,
    cleanup: () => {
      engine.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('FTS5 Chinese + English + mixed BM25 search, L1+L2 <= 400 tokens, and L3 [UNTRUSTED ADVISORY DATA] wrapper <= 1500 tokens', () => {
  const { engine, cleanup } = createTempEngine();
  try {
    const ensured = engine.ensureWorkItem({ title: 'Solved Anchor Item' });
    engine.markWorkItemTerminal(ensured.item.id, { reason: 'Verified' });

    const p1 = engine.kb.propose({
      action: 'PROPOSE',
      sourceItemId: ensured.item.id,
      kind: 'SKILL_CARD',
      category: 'pwn',
      title: 'glibc 2.35 tcache 投毒与 safe-linking 绕过',
      summary: '通过堆地址泄露计算异或掩码，实现堆栈溢出后的任意写原语',
      detailDoc: '详细步骤：先泄露堆基址，再构造 fd ^ (pos >> 12) 覆盖 tcache next 指针。'.repeat(180),
      tags: ['glibc', 'tcache', '堆溢出', 'safe-linking'],
    });
    assert.equal(p1.accepted, true);
    assert.equal(p1.autoPromoted, true);
    assert.equal(p1.item.status, 'ACTIVE');
    assert.equal(p1.item.scope, 'team');

    const p2 = engine.kb.propose({
      action: 'PROPOSE',
      sourceItemId: ensured.item.id,
      kind: 'PITFALL',
      category: 'web',
      title: 'Java 反序列化 Gadget 链绕过 WAF',
      summary: '当黑名单拦截 CommonsCollections 时可尝试 UTF-8 overlong 编码或二次反序列化',
      detailDoc: '排查步骤与常见误区说明。',
      tags: ['java', '反序列化', 'waf'],
    });
    assert.equal(p2.item.status, 'ACTIVE');

    // Pure Chinese search
    const zhRes = engine.kb.search({ query: '反序列化', limit: 5 });
    assert.equal(zhRes.hits.length, 1);
    assert.equal(zhRes.hits[0]?.id, p2.item.id);
    assert.ok(zhRes.estimatedTokens <= 400);

    // Pure English search
    const enRes = engine.kb.search({ query: 'safe-linking tcache', limit: 5 });
    assert.equal(enRes.hits.length, 1);
    assert.equal(enRes.hits[0]?.id, p1.item.id);

    // Mixed CJK + ASCII search
    const mixedRes = engine.kb.search({ query: 'glibc 2.35 投毒', limit: 5 });
    assert.equal(mixedRes.hits[0]?.id, p1.item.id);

    // Malformed FTS5 punctuation query never throws
    const weirdRes = engine.kb.search({ query: '((foo:bar*)) "unbalanced" --- +++', limit: 5 });
    assert.ok(Array.isArray(weirdRes.hits));

    // L3 kb_get capped <= 1500 tokens and wrapped in [UNTRUSTED ADVISORY DATA]
    const detail = engine.kb.get(p1.item.id);
    assert.ok(detail.wrappedContent.startsWith('[UNTRUSTED ADVISORY DATA'));
    assert.ok(detail.wrappedContent.endsWith('[/UNTRUSTED ADVISORY DATA]'));
    assert.ok(
      detail.estimatedTokens <= 1500,
      `Expected <= 1500 tokens, got ${detail.estimatedTokens}`,
    );
    assert.equal(detail.truncated, true);
  } finally {
    cleanup();
  }
});

test('KB auto-promotion requires terminal anchor AND clean Sanitizer pass (blocks flags, IPs, tokens, local paths, teammate names)', () => {
  const { engine, cleanup } = createTempEngine();
  try {
    engine.issueMemberToken({ name: 'alice_pwn', displayName: 'Alice Zhang' });

    const activeItem = engine.ensureWorkItem({ title: 'Still Active Item' }).item;
    const solvedItem = engine.ensureWorkItem({ title: 'Finished Item' }).item;
    engine.markWorkItemTerminal(solvedItem.id, { reason: 'Verified' });

    // Clean proposal WITHOUT terminal anchor stays DRAFT (not auto-promoted to active search)
    const draft = engine.kb.propose({
      action: 'PROPOSE',
      sourceItemId: activeItem.id,
      kind: 'TRICK',
      category: 'web',
      title: 'Clean unanchored draft trick',
      summary: 'Useful note not yet verified by terminal item',
    });
    assert.equal(draft.accepted, true);
    assert.equal(draft.autoPromoted, false);
    assert.equal(draft.item.status, 'DRAFT');
    assert.equal(engine.kb.search({ query: 'unanchored draft' }).hits.length, 0);

    // Dirty proposals containing each leak category -> QUARANTINED even with terminal anchor!
    const leakCases: Array<{ label: string; text: string; expectedCategory: string }> = [
      { label: 'flag', text: 'Recovered flag{super_secret_value_123}', expectedCategory: 'secret_flag' },
      { label: 'private IP', text: 'Connect to internal box 192.168.10.42:8080', expectedCategory: 'private_ip' },
      { label: 'loopback', text: 'Local proxy at 127.0.0.1:9000', expectedCategory: 'private_ip' },
      { label: 'bearer token', text: 'Use Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.abcdefghijklmnop', expectedCategory: 'secret_token' },
      { label: 'windows path', text: 'Script at C:\\Users\\bob\\Desktop\\exp.py', expectedCategory: 'local_path' },
      { label: 'macos path', text: 'Stored under /Users/alice/work/exploit.py', expectedCategory: 'local_path' },
      { label: 'linux path', text: 'Binary at /home/charlie/ctf/chall', expectedCategory: 'local_path' },
      { label: 'teammate name', text: 'Solved together with alice_pwn', expectedCategory: 'teammate_name' },
    ];

    for (const tc of leakCases) {
      const res = engine.kb.propose({
        action: 'PROPOSE',
        sourceItemId: solvedItem.id,
        kind: 'NOTE',
        category: 'misc',
        title: `Leak test ${tc.label}`,
        summary: `Testing sanitizer for ${tc.label}`,
        detailDoc: tc.text,
      });
      assert.equal(res.accepted, false, `Expected ${tc.label} to be rejected`);
      assert.equal(res.item.status, 'QUARANTINED', `Expected ${tc.label} to be QUARANTINED`);
      assert.equal(res.autoPromoted, false);
      assert.ok(
        res.sanitizerFindings.some((f) => f.category === tc.expectedCategory),
        `Expected category ${tc.expectedCategory} for ${tc.label}, got ${JSON.stringify(res.sanitizerFindings)}`,
      );
    }

    // None of the quarantined entries appear in active search
    assert.equal(engine.kb.search({ query: 'Leak test' }).hits.length, 0);
  } finally {
    cleanup();
  }
});

test('ACE skill_deltas patch, sanitizer-blocked dirty patch, 1-click rollback, vote auto-demotion, and exportSkillsMarkdown', () => {
  const { engine, cleanup } = createTempEngine();
  try {
    const solved = engine.ensureWorkItem({ title: 'Auth Bypass' }).item;
    engine.markWorkItemTerminal(solved.id, { reason: 'Done' });

    // Rev 1
    const v1 = engine.kb.propose({
      action: 'PROPOSE',
      sourceItemId: solved.id,
      kind: 'SKILL_CARD',
      category: 'web',
      title: 'JWT None Algorithm Check',
      summary: 'Check alg=none and key confusion on custom JWT verifiers',
      detailDoc: 'Step 1: decode header and test alg=none.',
      tags: ['jwt', 'auth'],
    });
    assert.equal(v1.item.revision, 1);

    // Rev 2 (ACE delta patch)
    const v2 = engine.kb.propose({
      action: 'PATCH',
      targetKbId: v1.item.id,
      summary: 'Test alg=none, HS256/RS256 confusion, and jku/kid SQLi',
      detailDoc: 'Step 1: decode header. Step 2: test RS256->HS256 confusion and kid path traversal.',
      rationale: 'Added kid injection variant',
      authorName: 'distiller',
    });
    assert.equal(v2.item.revision, 2);
    assert.match(v2.item.summary, /kid SQLi/);

    // Dirty PATCH must throw SanitizerViolationError and preserve Rev 2 intact
    assert.throws(
      () =>
        engine.kb.propose({
          action: 'PATCH',
          targetKbId: v1.item.id,
          detailDoc: 'Hardcoded target 10.20.30.40:5000 with flag{leak_in_patch}',
        }),
      SanitizerViolationError,
    );
    assert.equal(engine.kb.getById(v1.item.id)?.revision, 2);

    // 1-click rollback to Rev 1 -> produces Rev 3 with Rev 1 contents + updates FTS index
    const rolled = engine.kb.rollback(v1.item.id, 1, 'admin');
    assert.equal(rolled.item.revision, 3);
    assert.equal(rolled.item.summary, 'Check alg=none and key confusion on custom JWT verifiers');
    assert.equal(rolled.delta.action, 'ROLLBACK');

    const deltas = engine.kb.listDeltas(v1.item.id);
    assert.equal(deltas.length, 3);
    assert.deepEqual(
      deltas.map((d) => d.action),
      ['CREATE', 'PATCH', 'ROLLBACK'],
    );

    // Export SKILL.md includes active card
    const exportedMd = engine.kb.exportSkillsMarkdown({ name: 'team-playbook' });
    assert.match(exportedMd, /^---\nname: team-playbook/m);
    assert.match(exportedMd, /JWT None Algorithm Check/);

    // Vote useful + misleading -> high misleading votes auto-demote to DEPRECATED
    engine.kb.propose({ action: 'VOTE', targetKbId: v1.item.id, vote: 'useful', voterKey: 's1' });
    engine.kb.propose({ action: 'VOTE', targetKbId: v1.item.id, vote: 'misleading', voterKey: 's2' });
    engine.kb.propose({ action: 'VOTE', targetKbId: v1.item.id, vote: 'misleading', voterKey: 's3' });
    assert.equal(engine.kb.getById(v1.item.id)?.status, 'ACTIVE');

    const demotingVote = engine.kb.propose({
      action: 'VOTE',
      targetKbId: v1.item.id,
      vote: 'misleading',
      voterKey: 's4',
    });
    // 3 misleading / 4 total = 0.75 >= 0.6 -> auto-demoted!
    assert.equal(demotingVote.autoDemoted, true);
    assert.equal(demotingVote.item.status, 'DEPRECATED');
    assert.equal(engine.kb.search({ query: 'JWT None Algorithm' }).hits.length, 0);
  } finally {
    cleanup();
  }
});
