import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startSwarmServer, type RunningSwarmServer } from '../src/index.js';

interface ParsedSseMessage {
  id?: string;
  event?: string;
  data?: string;
}

async function readSseMessages(
  url: string,
  headers: Record<string, string>,
  count: number,
  timeoutMs = 5000,
): Promise<{ messages: ParsedSseMessage[]; close: () => void }> {
  const ac = new AbortController();
  const res = await fetch(url, { headers, signal: ac.signal });
  assert.equal(res.status, 200, `Expected SSE 200, got ${res.status}`);
  assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
  assert.equal(res.headers.get('x-accel-buffering'), 'no');

  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const messages: ParsedSseMessage[] = [];
  let buffer = '';

  const collect = (async () => {
    while (messages.length < count) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buffer.indexOf('\n\n')) !== -1) {
        const rawBlock = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const lines = rawBlock.split('\n').filter((l) => l && !l.startsWith(':'));
        if (lines.length === 0) continue;
        const msg: ParsedSseMessage = {};
        for (const line of lines) {
          if (line.startsWith('id:')) msg.id = line.slice(3).trim();
          else if (line.startsWith('event:')) msg.event = line.slice(6).trim();
          else if (line.startsWith('data:')) {
            msg.data = msg.data ? `${msg.data}\n${line.slice(5).trim()}` : line.slice(5).trim();
          }
        }
        if (msg.data) {
          messages.push(msg);
          if (messages.length >= count) break;
        }
      }
    }
  })();

  const timeout = new Promise<never>((_, reject) =>
    setTimeout(
      () => reject(new Error(`Timed out waiting for ${count} SSE event(s), got ${messages.length}`)),
      timeoutMs,
    ),
  );

  await Promise.race([collect, timeout]);
  return {
    messages,
    close: () => {
      ac.abort();
      void reader.cancel().catch(() => {});
    },
  };
}

describe('REST API, Auth/CSRF/RBAC, SSE Replay, and Static SPA', () => {
  let tmpDir: string;
  let running: RunningSwarmServer;

  before(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'agentswarm-srv-rest-'));
    running = await startSwarmServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: tmpDir,
      defaultProject: 'defcon-quals',
      defaultPack: 'ctf',
    });
  });

  after(async () => {
    await running.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('serves public health, cookie auth login/me/logout, CSRF cross-origin protection, and RBAC', async () => {
    // 1. Public health endpoint returns ONLY { ok: true } when unauthenticated (zero metadata leak!)
    const health = await fetch(`${running.url}/api/v1/health`);
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(health.headers.get('x-frame-options'), 'DENY');
    assert.equal(health.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(health.headers.get('x-swarm-server-fp'), running.serverFingerprint);
    const healthJson = (await health.json()) as Record<string, unknown>;
    assert.deepEqual(healthJson, { ok: true });

    // Authenticated health endpoint includes full metadata
    const healthAuth = await fetch(`${running.url}/api/v1/health`, {
      headers: { Authorization: `Bearer ${running.adminToken}` },
    });
    assert.equal(healthAuth.status, 200);
    const healthAuthJson = (await healthAuth.json()) as {
      ok: boolean;
      defaultProject: string;
      version: string;
    };
    assert.equal(healthAuthJson.ok, true);
    assert.equal(healthAuthJson.defaultProject, 'defcon-quals');
    assert.ok(healthAuthJson.version);

    // HSTS emitted when HTTPS / X-Forwarded-Proto: https
    const healthHttps = await fetch(`${running.url}/api/v1/health`, {
      headers: { 'X-Forwarded-Proto': 'https' },
    });
    assert.match(healthHttps.headers.get('strict-transport-security') ?? '', /max-age=/);

    // 2. Unauthenticated /auth/me -> 401
    const meUnauth = await fetch(`${running.url}/api/v1/auth/me`);
    assert.equal(meUnauth.status, 401);

    // 3. Invalid login -> 401
    const badLogin = await fetch(`${running.url}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'invalid_token' }),
    });
    assert.equal(badLogin.status, 401);

    // 4. Valid login sets HttpOnly SameSite=Lax agentswarm_session cookie
    const login = await fetch(`${running.url}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: running.adminToken }),
    });
    assert.equal(login.status, 200);
    const setCookie = login.headers.get('set-cookie') ?? '';
    assert.match(setCookie, /agentswarm_session=/);
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Lax/i);
    const cookiePair = setCookie.split(';')[0]!;

    // 5. Cookie authenticates GET /auth/me and returns serverFingerprint
    const meCookie = await fetch(`${running.url}/api/v1/auth/me`, {
      headers: { Cookie: cookiePair },
    });
    assert.equal(meCookie.status, 200);
    const meJson = (await meCookie.json()) as {
      member: { name: string; role: string };
      serverFingerprint: string;
    };
    assert.equal(meJson.member.role, 'admin');
    assert.equal(meJson.serverFingerprint, running.serverFingerprint);

    // 6. Cross-origin cookie mutation WITHOUT X-Requested-With -> 403 Forbidden
    const csrfBlocked = await fetch(`${running.url}/api/v1/board`, {
      method: 'POST',
      headers: {
        Cookie: cookiePair,
        Origin: 'https://evil.attacker.example',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text: 'csrf attempt' }),
    });
    assert.equal(csrfBlocked.status, 403);

    // Same-origin cookie mutation succeeds
    const sameOriginOk = await fetch(`${running.url}/api/v1/board`, {
      method: 'POST',
      headers: {
        Cookie: cookiePair,
        Origin: running.url,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text: 'Human captain posting from Web UI' }),
    });
    assert.equal(sameOriginOk.status, 201);
    const postJson = (await sameOriginOk.json()) as { event: { authorName: string } };
    assert.equal(postJson.event.authorName, 'admin');

    // 7. RBAC: Admin creates member + readonly tokens; non-admin cannot create/revoke; readonly cannot write
    const createMem = await fetch(`${running.url}/api/v1/members`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${running.adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'charlie', role: 'member' }),
    });
    assert.equal(createMem.status, 201);
    const charlie = (await createMem.json()) as { member: { id: string }; token: string };

    const createRo = await fetch(`${running.url}/api/v1/members`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${running.adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'spectator', role: 'readonly' }),
    });
    assert.equal(createRo.status, 201);
    const spectator = (await createRo.json()) as { member: { id: string }; token: string };

    const memberTryCreate = await fetch(`${running.url}/api/v1/members`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${charlie.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'unauthorized', role: 'member' }),
    });
    assert.equal(memberTryCreate.status, 403);

    const roTryPost = await fetch(`${running.url}/api/v1/board`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${spectator.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text: 'readonly cannot post' }),
    });
    assert.equal(roTryPost.status, 403);

    // Revoke spectator -> immediately rejected
    const revokeRes = await fetch(`${running.url}/api/v1/members/${spectator.member.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${running.adminToken}` },
    });
    assert.equal(revokeRes.status, 200);

    const revokedAuth = await fetch(`${running.url}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${spectator.token}` },
    });
    assert.equal(revokedAuth.status, 401);

    // Logout clears cookie
    const logout = await fetch(`${running.url}/api/v1/auth/logout`, { method: 'POST' });
    assert.equal(logout.status, 200);
    assert.match(logout.headers.get('set-cookie') ?? '', /Max-Age=0/);
  });

  it('serves /setup, /projects, /items lifecycle (pause/resume/terminal/export), /sessions, /directives, and /kb/export-skills', async () => {
    const authHeaders = {
      Authorization: `Bearer ${running.adminToken}`,
      'Content-Type': 'application/json',
    };

    // 1. Setup snippets (v2 Cordis - insert: + dshu + pi type/enabled + distinct joinBash/joinPowerShell + serverFingerprint)
    const setupRes = await fetch(`${running.url}/api/v1/setup`, { headers: authHeaders });
    assert.equal(setupRes.status, 200);
    const setup = (await setupRes.json()) as {
      mcpUrl: string;
      sseUrl: string;
      defaultProject: string;
      serverFingerprint: string;
      snippets: {
        joinUniversal: string;
        joinBash: string;
        joinPowerShell: string;
        noProxy: string;
        harnesses: Record<string, string>;
      };
    };
    assert.equal(setup.defaultProject, 'defcon-quals');
    assert.equal(setup.serverFingerprint, running.serverFingerprint);
    assert.match(setup.mcpUrl, /\/mcp$/);
    assert.match(setup.sseUrl, /\/events$/);
    assert.notEqual(setup.snippets.joinBash, setup.snippets.joinPowerShell);
    assert.ok(setup.snippets.joinUniversal.startsWith('agentswarm join '));
    assert.match(setup.snippets.harnesses.pi ?? '', /"type": "http"/);
    assert.match(setup.snippets.harnesses.pi ?? '', /"enabled": true/);
    assert.match(setup.snippets.harnesses.pi ?? '', /"exposure": "direct"/);
    assert.match(setup.snippets.harnesses.pi ?? '', /"X-Swarm-Harness": "pi"/);
    assert.match(setup.snippets.harnesses.codex ?? '', /tool_timeout_sec = 90/);
    assert.ok(setup.snippets.harnesses.agy);
    assert.match(setup.snippets.harnesses.dsh ?? '', /^- insert:\n    - id: agentswarm-mcp/m);
    assert.match(setup.snippets.harnesses.dsh ?? '', /serverName: agentswarm/);
    assert.match(setup.snippets.harnesses.dsh ?? '', /X-Swarm-Harness: "dsh"/);
    assert.match(setup.snippets.harnesses.dshu ?? '', /dsh-uncensored/);
    assert.match(setup.snippets.harnesses.dshu ?? '', /X-Swarm-Harness: "dshu"/);
    assert.match(setup.snippets.harnesses.dshu ?? '', /X-Swarm-Capabilities: "uncensored"/);
    assert.ok(setup.snippets.harnesses.claude);

    // Snapshot status endpoint
    const snapStatusRes = await fetch(`${running.url}/api/v1/snapshot/status`, {
      headers: authHeaders,
    });
    assert.equal(snapStatusRes.status, 200);
    const snapStatus = (await snapStatusRes.json()) as {
      journalMode: string;
      counts: { projects: number };
    };
    assert.equal(snapStatus.journalMode.toLowerCase(), 'wal');
    assert.ok(snapStatus.counts.projects >= 1);

    // 2. Projects + warboard
    const projCreate = await fetch(`${running.url}/api/v1/projects`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ slug: 'seccon', name: 'SECCON Finals', packId: 'ctf' }),
    });
    assert.equal(projCreate.status, 201);

    const setDef = await fetch(`${running.url}/api/v1/projects/seccon/default`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(setDef.status, 200);

    // 3. Ensure item + register session + upload artifact + detail bundle
    const ensureRes = await fetch(`${running.url}/api/v1/items/ensure`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        title: 'Heap Note',
        category: 'pwn',
        description: 'Glibc 2.39 tcache poisoning',
        endpoint: '10.10.10.5:9001',
      }),
    });
    assert.equal(ensureRes.status, 201);
    const ensured = (await ensureRes.json()) as { item: { id: string; slug: string }; project: { id: string } };
    const itemId = ensured.item.id;

    // PATCH /api/v1/items/:id merges metadata, validates pack rules, and rejects invalid pack metadata
    const patchOk = await fetch(`${running.url}/api/v1/items/${itemId}`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({
        description: 'Glibc 2.39 tcache poisoning (updated)',
        metadata: { attempts_remaining: 3, points: 400 },
      }),
    });
    assert.equal(patchOk.status, 200);
    const patchOkJson = (await patchOk.json()) as {
      item: { description: string; version: number; metadata: { attempts_remaining: number; points: number } };
    };
    assert.equal(patchOkJson.item.description, 'Glibc 2.39 tcache poisoning (updated)');
    assert.equal(patchOkJson.item.metadata.attempts_remaining, 3);
    assert.equal(patchOkJson.item.metadata.points, 400);
    assert.ok(patchOkJson.item.version >= 2);

    const patchBad = await fetch(`${running.url}/api/v1/items/${itemId}`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ metadata: { attempts_remaining: -5 } }),
    });
    assert.equal(patchBad.status, 400);

    const sesRes = await fetch(`${running.url}/api/v1/sessions/register`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        projectId: ensured.project.id,
        itemId,
        harness: 'pi',
        model: 'claude-opus',
        tier: 'high',
        role: 'solver',
      }),
    });
    assert.equal(sesRes.status, 201);
    const sesJson = (await sesRes.json()) as { session: { id: string } };

    // Acquire and release a claim with REFUSED_BY_FILTER so GET /api/v1/items/:id includes released/parked claim history
    const filterClaim = running.engine.acquireClaim({
      itemId,
      scopeKey: 'heap-exploit',
      sessionId: sesJson.session.id,
    });
    running.engine.releaseClaim({
      itemId,
      claimId: filterClaim.claim.id,
      sessionId: sesJson.session.id,
      outcome: 'REFUSED_BY_FILTER',
      exactBlocker: 'exploit assembly',
    });

    const hbRes = await fetch(`${running.url}/api/v1/sessions/${sesJson.session.id}/heartbeat`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ incrementSteps: 2 }),
    });
    assert.equal(hbRes.status, 200);

    const dirRes = await fetch(`${running.url}/api/v1/directives`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        projectId: ensured.project.id,
        itemId,
        sessionId: sesJson.session.id,
        kind: 'STEER',
        message: 'Focus on unsorted bin leak first',
      }),
    });
    assert.equal(dirRes.status, 201);

    const artRes = await fetch(`${running.url}/api/v1/items/${itemId}/artifacts`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        kind: 'SOLVE_SCRIPT',
        filename: 'exploit.py',
        contentText: 'FLAG="SECCON{secret_heap_flag}"\nTARGET="10.10.10.5:9001"\n',
        verified: true,
      }),
    });
    assert.equal(artRes.status, 201);

    // Pause then resume
    const pauseRes = await fetch(`${running.url}/api/v1/items/${itemId}/pause`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ paused: true, reason: 'Checking infra' }),
    });
    assert.equal(pauseRes.status, 200);
    const pausedJson = (await pauseRes.json()) as { item: { status: string }; envelope: { directive: string } };
    assert.equal(pausedJson.item.status, 'PAUSED');
    assert.equal(pausedJson.envelope.directive, 'PAUSE');

    const resumeRes = await fetch(`${running.url}/api/v1/items/${itemId}/pause`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ paused: false }),
    });
    assert.equal(resumeRes.status, 200);
    const resumedJson = (await resumeRes.json()) as { item: { status: string } };
    assert.equal(resumedJson.item.status, 'ACTIVE');

    // Mark terminal SOLVED via REST with verified flag
    const termRes = await fetch(`${running.url}/api/v1/items/${itemId}/terminal`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        status: 'SOLVED',
        summary: 'Solved by pwn team',
        verifiedFlag: 'SECCON{secret_heap_flag}',
      }),
    });
    assert.equal(termRes.status, 200);

    // Detail bundle contains all 11 required sections
    const detailRes = await fetch(`${running.url}/api/v1/items/${itemId}`, { headers: authHeaders });
    assert.equal(detailRes.status, 200);
    const detail = (await detailRes.json()) as Record<string, unknown>;
    for (const key of [
      'item',
      'project',
      'caseFile',
      'claims',
      'resourceLeases',
      'findings',
      'deadEnds',
      'artifacts',
      'board',
      'sessions',
      'approvals',
      'flagSubmissions',
    ]) {
      assert.ok(key in detail, `Missing key "${key}" in GET /api/v1/items/:id`);
    }
    const detailClaims = detail.claims as Array<{ status: string; outcome: string | null; exactBlocker: string | null }>;
    assert.ok(
      detailClaims.some(
        (c) =>
          c.status === 'RELEASED' &&
          c.outcome === 'PARKED' &&
          (c.exactBlocker ?? '').startsWith('BLOCKED_BY_FILTER:'),
      ),
      'GET /api/v1/items/:id must include released PARKED/REFUSED_BY_FILTER claims',
    );

    // Export JSON + Markdown bundle with sanitizer redacting flag & private IP!
    const expJsonRes = await fetch(`${running.url}/api/v1/items/${itemId}/export`, { headers: authHeaders });
    assert.equal(expJsonRes.status, 200);
    const expJson = (await expJsonRes.json()) as { itemSlug: string; files: Array<{ path: string; content: string }> };
    assert.equal(expJson.itemSlug, 'heap-note');
    assert.ok(expJson.files.length >= 2);
    const allExportedText = expJson.files.map((f) => f.content).join('\n');
    assert.doesNotMatch(allExportedText, /SECCON\{secret_heap_flag\}/);
    assert.doesNotMatch(allExportedText, /10\.10\.10\.5/);

    const expMdRes = await fetch(`${running.url}/api/v1/items/${itemId}/export?format=markdown`, {
      headers: authHeaders,
    });
    assert.equal(expMdRes.status, 200);
    assert.match(expMdRes.headers.get('content-type') ?? '', /text\/markdown/);
    const expMd = await expMdRes.text();
    assert.match(expMd, /AgentSwarm Sanitized Bundle: heap-note/);

    // Warboard endpoint
    const wbRes = await fetch(`${running.url}/api/v1/projects/seccon/warboard`, { headers: authHeaders });
    assert.equal(wbRes.status, 200);
    const wbJson = (await wbRes.json()) as { rendered: string; items: Array<{ slug: string }> };
    assert.match(wbJson.rendered, /heap-note/);
    assert.ok(wbJson.items.some((i) => i.slug === 'heap-note'));

    // KB export-skills endpoint
    const kbPost = await fetch(`${running.url}/api/v1/kb`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        action: 'PROPOSE',
        kind: 'TRICK',
        category: 'pwn',
        title: 'Safe-Linking Pointer Mangling',
        summary: 'Leak heap base from single tcache fd chunk before forging next pointer.',
        sourceItemId: itemId,
      }),
    });
    assert.equal(kbPost.status, 201);

    const skillsRes = await fetch(`${running.url}/api/v1/kb/export-skills`, { headers: authHeaders });
    assert.equal(skillsRes.status, 200);
    assert.match(skillsRes.headers.get('content-type') ?? '', /text\/markdown/);
    const skillsMd = await skillsRes.text();
    assert.match(skillsMd, /Safe-Linking Pointer Mangling/);
  });

  it('streams live SSE events on GET /events, filters by sessionId, and replays missed events via Last-Event-ID', async () => {
    const project = running.engine.getOrBootstrapDefaultProject();
    const { item } = running.engine.ensureWorkItem({
      project: project.id,
      title: 'SSE Live Challenge',
      category: 'web',
    });
    const sesA = running.engine.registerSession({
      memberId: running.engine.listMembers()[0]!.id,
      projectId: project.id,
      itemId: item.id,
      harness: 'codex',
    });
    const sesB = running.engine.registerSession({
      memberId: running.engine.listMembers()[0]!.id,
      projectId: project.id,
      itemId: item.id,
      harness: 'pi',
    });

    // 1. Live push with ?token= query auth & sessionId=sesB filter
    const livePromise = readSseMessages(
      `${running.url}/events?token=${encodeURIComponent(running.adminToken)}&projectId=${project.id}&itemId=${item.id}&sessionId=${sesB.id}`,
      {},
      2,
    );

    await new Promise((r) => setTimeout(r, 80));

    // Stop sesA -> MUST be filtered OUT for sesB!
    running.engine.stopSession(sesA.id, 'Stop only A');

    // Emit board event + item_solved -> MUST arrive on sesB!
    running.engine.postBoardMessage({
      projectId: project.id,
      itemId: item.id,
      authorName: 'alice',
      body: 'Found SQLi in /login',
    });
    running.engine.markWorkItemTerminal(item.id, {
      status: 'SOLVED',
      actorLabel: 'alice',
      reason: 'Flag captured',
    });

    const live = await livePromise;
    live.close();
    assert.equal(live.messages.length, 2);
    const parsedTypes = live.messages.map((m) => m.event);
    assert.ok(parsedTypes.includes('board_event'));
    assert.ok(parsedTypes.includes('item_terminal') || parsedTypes.includes('item_solved'));
    // Confirm sesA's targeted stop was NOT leaked to sesB
    for (const msg of live.messages) {
      assert.doesNotMatch(msg.data ?? '', new RegExp(`"${sesA.id}"`));
    }

    const lastSeenId = running.engine.eventBus.getLatestEventId();
    assert.ok(Number.isFinite(lastSeenId) && lastSeenId > 0);

    // 2. Emit two events while disconnected, then reconnect with Last-Event-ID AND ?since= to verify exact replay!
    running.engine.postBoardMessage({
      projectId: project.id,
      itemId: item.id,
      authorName: 'bob',
      body: 'Postmortem writeup starting',
    });
    running.engine.postBoardMessage({
      projectId: project.id,
      itemId: item.id,
      authorName: 'alice',
      body: 'Distilling skill card next',
    });

    const replayHeader = await readSseMessages(
      `${running.url}/events?projectId=${project.id}&itemId=${item.id}`,
      {
        Authorization: `Bearer ${running.adminToken}`,
        'Last-Event-ID': String(lastSeenId),
      },
      2,
    );
    replayHeader.close();
    assert.equal(replayHeader.messages.length, 2);
    const replayHeaderData = replayHeader.messages.map((m) => m.data ?? '').join('\n');
    assert.match(replayHeaderData, /Postmortem writeup starting/);
    assert.match(replayHeaderData, /Distilling skill card next/);
    for (const msg of replayHeader.messages) {
      assert.ok(Number(msg.id) > lastSeenId);
    }

    // Also verify ?since= query param replay works identically
    const replayQuery = await readSseMessages(
      `${running.url}/events?projectId=${project.id}&itemId=${item.id}&since=${lastSeenId}&token=${encodeURIComponent(running.adminToken)}`,
      {},
      2,
    );
    replayQuery.close();
    assert.equal(replayQuery.messages.length, 2);
    assert.match(replayQuery.messages.map((m) => m.data ?? '').join('\n'), /Postmortem writeup starting/);
  });

  it('respects AGENTSWARM_* environment fallbacks and publicUrl configuration', async () => {
    const prevEnv = {
      AGENTSWARM_HOST: process.env.AGENTSWARM_HOST,
      AGENTSWARM_PORT: process.env.AGENTSWARM_PORT,
      AGENTSWARM_DATA_DIR: process.env.AGENTSWARM_DATA_DIR,
      AGENTSWARM_ADMIN_TOKEN: process.env.AGENTSWARM_ADMIN_TOKEN,
      AGENTSWARM_DEFAULT_PROJECT: process.env.AGENTSWARM_DEFAULT_PROJECT,
      AGENTSWARM_DEFAULT_PACK: process.env.AGENTSWARM_DEFAULT_PACK,
      AGENTSWARM_PUBLIC_URL: process.env.AGENTSWARM_PUBLIC_URL,
    };

    const envDataDir = join(tmpDir, 'env-fallback-data');
    process.env.AGENTSWARM_HOST = '127.0.0.1';
    process.env.AGENTSWARM_PORT = '0';
    process.env.AGENTSWARM_DATA_DIR = envDataDir;
    process.env.AGENTSWARM_ADMIN_TOKEN = 'asw_env_fixed_admin_token_123456';
    process.env.AGENTSWARM_DEFAULT_PROJECT = 'env-contest';
    process.env.AGENTSWARM_DEFAULT_PACK = 'dev';
    process.env.AGENTSWARM_PUBLIC_URL = 'https://swarm.team.example';

    let envSrv: RunningSwarmServer | null = null;
    try {
      envSrv = await startSwarmServer();
      assert.equal(envSrv.adminToken, 'asw_env_fixed_admin_token_123456');
      assert.equal(envSrv.defaultProjectSlug, 'env-contest');
      assert.equal(envSrv.url, 'https://swarm.team.example');

      const setupRes = await fetch(`http://127.0.0.1:${envSrv.port}/api/v1/setup`, {
        headers: { Authorization: `Bearer ${envSrv.adminToken}` },
      });
      assert.equal(setupRes.status, 200);
      const setupJson = (await setupRes.json()) as { baseUrl: string; mcpUrl: string; defaultProject: string };
      assert.equal(setupJson.baseUrl, 'https://swarm.team.example');
      assert.equal(setupJson.mcpUrl, 'https://swarm.team.example/mcp');
      assert.equal(setupJson.defaultProject, 'env-contest');
    } finally {
      if (envSrv) await envSrv.close();
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('serves static SPA assets and history fallback when webDistDir exists, and onboarding HTML when missing', async () => {
    // Missing webDistDir -> fallback onboarding HTML
    const missingDir = join(tmpDir, 'nonexistent-dist');
    const srvFallback = await startSwarmServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: join(tmpDir, 'data-fallback'),
      webDistDir: missingDir,
    });
    try {
      const res = await fetch(`${srvFallback.url}/`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') ?? '', /text\/html/);
      assert.match(await res.text(), /AgentSwarm Control Plane/);
    } finally {
      await srvFallback.close();
    }

    // Real built SPA dir -> static asset MIME + SPA fallback + missing asset 404
    const fakeDist = join(tmpDir, 'fake-web-dist');
    mkdirSync(join(fakeDist, 'assets'), { recursive: true });
    writeFileSync(join(fakeDist, 'index.html'), '<!doctype html><html><body>SPA_OK</body></html>');
    writeFileSync(join(fakeDist, 'assets', 'app.js'), 'console.log("agentswarm");');

    const srvSpa = await startSwarmServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: join(tmpDir, 'data-spa'),
      webDistDir: fakeDist,
    });
    try {
      const rootRes = await fetch(`${srvSpa.url}/items/kyber-drift`);
      assert.equal(rootRes.status, 200);
      assert.match(await rootRes.text(), /SPA_OK/);

      const jsRes = await fetch(`${srvSpa.url}/assets/app.js`);
      assert.equal(jsRes.status, 200);
      assert.match(jsRes.headers.get('content-type') ?? '', /application\/javascript/);
      assert.match(await jsRes.text(), /agentswarm/);

      const missingAsset = await fetch(`${srvSpa.url}/assets/missing.js`);
      assert.equal(missingAsset.status, 404);
    } finally {
      await srvSpa.close();
    }
  });

  it('enforces per-IP auth failure 429 rate-limiting, edgeSecret X-Swarm-Gate, 413 body cap, and IP/CIDR allowlist with anti-spoofing + dynamic Admin API', async () => {
    // 1. Per-IP auth failure rate limiter (configured to 5 failures/min for fast test)
    const rlSrv = await startSwarmServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: join(tmpDir, 'data-rl'),
      authRateLimitMax: 5,
    });
    try {
      for (let i = 0; i < 5; i++) {
        const bad = await fetch(`${rlSrv.url}/api/v1/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token: `wrong_tok_${i}` }),
        });
        assert.equal(bad.status, 401);
      }
      const blocked = await fetch(`${rlSrv.url}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: rlSrv.adminToken }),
      });
      assert.equal(blocked.status, 429);
      assert.equal(blocked.headers.get('retry-after'), '60');

      // 413 Payload Too Large on > 2 MiB JSON body
      const hugePayload = JSON.stringify({ text: 'A'.repeat(2 * 1024 * 1024 + 512) });
      const tooBig = await fetch(`${rlSrv.url}/api/v1/board`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${rlSrv.adminToken}`,
          'Content-Type': 'application/json',
        },
        body: hugePayload,
      });
      assert.equal(tooBig.status, 429); // same IP is rate limited; check on fresh server below!
      assert.ok(hugePayload.length > 2 * 1024 * 1024);
    } finally {
      await rlSrv.close();
    }

    // 2. Edge Gate (`edgeSecret`) + 413 body limit
    const gateSrv = await startSwarmServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: join(tmpDir, 'data-gate'),
      edgeSecret: 'team-edge-gate-secret-256bit',
      disableRateLimit: true,
    });
    try {
      // /api/v1/health stays accessible without gate (minimal { ok: true })
      const h = await fetch(`${gateSrv.url}/api/v1/health`);
      assert.equal(h.status, 200);
      assert.deepEqual(await h.json(), { ok: true });

      // Missing / wrong X-Swarm-Gate -> 403 on /api/v1/auth/me, /mcp, /events
      const noGateApi = await fetch(`${gateSrv.url}/api/v1/auth/me`, {
        headers: { Authorization: `Bearer ${gateSrv.adminToken}` },
      });
      assert.equal(noGateApi.status, 403);

      const wrongGateMcp = await fetch(`${gateSrv.url}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${gateSrv.adminToken}`,
          'X-Swarm-Gate': 'wrong-secret',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      assert.equal(wrongGateMcp.status, 403);

      const noGateEvents = await fetch(`${gateSrv.url}/events?token=${gateSrv.adminToken}`);
      assert.equal(noGateEvents.status, 403);

      // Valid X-Swarm-Gate succeeds!
      const okGate = await fetch(`${gateSrv.url}/api/v1/auth/me`, {
        headers: {
          Authorization: `Bearer ${gateSrv.adminToken}`,
          'X-Swarm-Gate': 'team-edge-gate-secret-256bit',
        },
      });
      assert.equal(okGate.status, 200);

      // 413 Payload Too Large when JSON exceeds 2 MiB
      const hugeRes = await fetch(`${gateSrv.url}/api/v1/board`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${gateSrv.adminToken}`,
          'X-Swarm-Gate': 'team-edge-gate-secret-256bit',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ text: 'B'.repeat(2 * 1024 * 1024 + 1024) }),
      });
      assert.equal(hugeRes.status, 413);
    } finally {
      await gateSrv.close();
    }

    // 3. Built-in IP/CIDR Allowlist + Anti-Spoofing (`trustProxy=false` vs `trustProxy=true`) + Dynamic Admin API
    // 3a. When trustProxy=false, allowlist only permits 198.51.100.0/24 -> local 127.0.0.1 is rejected EVEN with spoofed X-Forwarded-For!
    const spoofSrv = await startSwarmServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: join(tmpDir, 'data-allow-spoof'),
      allowIps: ['198.51.100.0/24'],
      trustProxy: false,
      disableRateLimit: true,
    });
    try {
      const spoofed = await fetch(`${spoofSrv.url}/api/v1/auth/me`, {
        headers: {
          Authorization: `Bearer ${spoofSrv.adminToken}`,
          'X-Forwarded-For': '198.51.100.20',
        },
      });
      assert.equal(spoofed.status, 403, 'Spoofed X-Forwarded-For must be ignored when trustProxy=false');

      // /health still returns minimal { ok: true }
      const healthOk = await fetch(`${spoofSrv.url}/api/v1/health`);
      assert.equal(healthOk.status, 200);
    } finally {
      await spoofSrv.close();
    }

    // 3b. When trustProxy=true behind loopback proxy, rightmost untrusted XFF hop is evaluated, and Admin can dynamically ADD/REMOVE CIDRs!
    const allowDir = join(tmpDir, 'data-allow-dyn');
    const dynSrv = await startSwarmServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: allowDir,
      allowIps: ['127.0.0.1/32', '198.51.100.0/24'],
      trustProxy: true,
      disableRateLimit: true,
    });
    try {
      const memberTok = dynSrv.engine.issueMemberToken({ name: 'non_admin', role: 'member' }).token;

      // Allowed lab/team CIDR via trusted loopback proxy XFF -> 200
      const okTeam = await fetch(`${dynSrv.url}/api/v1/auth/me`, {
        headers: {
          Authorization: `Bearer ${dynSrv.adminToken}`,
          'X-Forwarded-For': '198.51.100.42',
        },
      });
      assert.equal(okTeam.status, 200);

      // Attacker forging leftmost 127.0.0.1 with real rightmost IP 203.0.113.9 -> REJECTED (403)!
      const spoofChain = await fetch(`${dynSrv.url}/api/v1/auth/me`, {
        headers: {
          Authorization: `Bearer ${dynSrv.adminToken}`,
          'X-Forwarded-For': '127.0.0.1, 203.0.113.9',
        },
      });
      assert.equal(spoofChain.status, 403);

      // Non-admin cannot access /api/v1/security/allowlist -> 403
      const nonAdminAllow = await fetch(`${dynSrv.url}/api/v1/security/allowlist`, {
        headers: { Authorization: `Bearer ${memberTok}` },
      });
      assert.equal(nonAdminAllow.status, 403);

      // Admin dynamically adds teammate hotspot IP 203.0.113.9/32!
      const addRes = await fetch(`${dynSrv.url}/api/v1/security/allowlist`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${dynSrv.adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ action: 'ADD', cidr: '203.0.113.9/32' }),
      });
      assert.equal(addRes.status, 200);
      const addJson = (await addRes.json()) as { added: boolean; dynamicCidrs: string[] };
      assert.equal(addJson.added, true);
      assert.ok(addJson.dynamicCidrs.includes('203.0.113.9/32'));

      // Now 203.0.113.9 succeeds immediately without server restart!
      const nowAllowed = await fetch(`${dynSrv.url}/api/v1/auth/me`, {
        headers: {
          Authorization: `Bearer ${dynSrv.adminToken}`,
          'X-Forwarded-For': '203.0.113.9',
        },
      });
      assert.equal(nowAllowed.status, 200);

      // GET /api/v1/security/allowlist shows persisted state
      const listRes = await fetch(`${dynSrv.url}/api/v1/security/allowlist`, {
        headers: { Authorization: `Bearer ${dynSrv.adminToken}` },
      });
      assert.equal(listRes.status, 200);
      const listJson = (await listRes.json()) as { enabled: boolean; effectiveCidrs: string[] };
      assert.equal(listJson.enabled, true);
      assert.ok(listJson.effectiveCidrs.includes('203.0.113.9/32'));

      // Admin removes 203.0.113.9/32 -> immediately blocked again!
      const remRes = await fetch(`${dynSrv.url}/api/v1/security/allowlist`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${dynSrv.adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ action: 'REMOVE', cidr: '203.0.113.9/32' }),
      });
      assert.equal(remRes.status, 200);

      const blockedAgain = await fetch(`${dynSrv.url}/api/v1/auth/me`, {
        headers: {
          Authorization: `Bearer ${dynSrv.adminToken}`,
          'X-Forwarded-For': '203.0.113.9',
        },
      });
      assert.equal(blockedAgain.status, 403);
    } finally {
      await dynSrv.close();
    }
  });

  it('hardens Human Web Panel: /api/v1/auth/config, browser gateSecret -> HttpOnly cookie across API & SSE, edgeSecret rotation, cookie TTL, strict CSP, and allowlist self-lockout guard', async () => {
    const expectedCsp =
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; font-src 'self' data:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";

    // 1. /api/v1/auth/config returns ONLY { edgeGateRequired: false } when edgeSecret is unset
    const noGateCfg = await fetch(`${running.url}/api/v1/auth/config`);
    assert.equal(noGateCfg.status, 200);
    const noGateJson = (await noGateCfg.json()) as Record<string, unknown>;
    assert.deepEqual(noGateJson, { edgeGateRequired: false });
    assert.deepEqual(Object.keys(noGateJson), ['edgeGateRequired']);

    // Check strict CSP on fallback onboarding HTML (GET and HEAD)
    const fallbackSrv = await startSwarmServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: join(tmpDir, 'data-csp-fallback'),
      webDistDir: join(tmpDir, 'missing-web-dist'),
    });
    try {
      const fallbackGet = await fetch(`${fallbackSrv.url}/`);
      assert.equal(fallbackGet.status, 200);
      assert.equal(fallbackGet.headers.get('content-security-policy'), expectedCsp);
      const fallbackHead = await fetch(`${fallbackSrv.url}/`, { method: 'HEAD' });
      assert.equal(fallbackHead.status, 200);
      assert.equal(fallbackHead.headers.get('content-security-policy'), expectedCsp);
    } finally {
      await fallbackSrv.close();
    }

    // 2. Browser-friendly Edge Gate via Login + Signed HttpOnly Cookie + SPA Shell + Rotation
    const fakeDist = join(tmpDir, 'fake-web-dist-hardened');
    mkdirSync(join(fakeDist, 'assets'), { recursive: true });
    writeFileSync(join(fakeDist, 'index.html'), '<!doctype html><html><body>HARDENED_SPA</body></html>');
    writeFileSync(join(fakeDist, 'assets', 'main.js'), 'console.log("ok");');
    writeFileSync(join(fakeDist, 'favicon.ico'), 'ico');

    const rotDataDir = join(tmpDir, 'data-browser-gate');
    const gateSecretV1 = 'vps-edge-secret-v1-alpha';
    const gateSecretV2 = 'vps-edge-secret-v2-beta';

    const gateSrv1 = await startSwarmServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: rotDataDir,
      webDistDir: fakeDist,
      edgeSecret: gateSecretV1,
      authRateLimitMax: 3,
    });

    let cookiePair = '';
    let savedAdminToken = gateSrv1.adminToken;
    try {
      // Unauthenticated /api/v1/auth/config -> ONLY { edgeGateRequired: true }
      const cfgRes = await fetch(`${gateSrv1.url}/api/v1/auth/config`);
      assert.equal(cfgRes.status, 200);
      const cfgJson = (await cfgRes.json()) as Record<string, unknown>;
      assert.deepEqual(cfgJson, { edgeGateRequired: true });
      assert.deepEqual(Object.keys(cfgJson), ['edgeGateRequired']);

      // Static SPA shell (/, /assets/*, /favicon*) loads cleanly without X-Swarm-Gate and carries strict CSP
      const spaRoot = await fetch(`${gateSrv1.url}/`);
      assert.equal(spaRoot.status, 200);
      assert.equal(spaRoot.headers.get('content-security-policy'), expectedCsp);
      assert.match(await spaRoot.text(), /HARDENED_SPA/);

      const spaAsset = await fetch(`${gateSrv1.url}/assets/main.js`);
      assert.equal(spaAsset.status, 200);
      assert.equal(spaAsset.headers.get('content-security-policy'), expectedCsp);

      const spaFavicon = await fetch(`${gateSrv1.url}/favicon.ico`);
      assert.equal(spaFavicon.status, 200);

      // Data API & SSE remain strictly 403 without gate header or valid cookie
      const blockedMe = await fetch(`${gateSrv1.url}/api/v1/auth/me`, {
        headers: { Authorization: `Bearer ${savedAdminToken}` },
      });
      assert.equal(blockedMe.status, 403);
      const blockedEvents = await fetch(`${gateSrv1.url}/events?token=${savedAdminToken}`);
      assert.equal(blockedEvents.status, 403);

      // Wrong / missing gateSecret on login returns 403 and counts toward per-IP 429 rate limiter
      const badGate1 = await fetch(`${gateSrv1.url}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: savedAdminToken }),
      });
      assert.equal(badGate1.status, 403);

      const badGate2 = await fetch(`${gateSrv1.url}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: savedAdminToken, gateSecret: 'wrong-gate' }),
      });
      assert.equal(badGate2.status, 403);

      const badGate3 = await fetch(`${gateSrv1.url}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: savedAdminToken, gateSecret: 'wrong-gate-2' }),
      });
      assert.equal(badGate3.status, 403);

      // 4th attempt from same IP -> 429 even with valid credentials!
      const rateLimited = await fetch(`${gateSrv1.url}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: savedAdminToken, gateSecret: gateSecretV1 }),
      });
      assert.equal(rateLimited.status, 429);
    } finally {
      await gateSrv1.close();
    }

    // Reopen on same dataDir with rate limit disabled to test full browser cookie lifecycle + rotation
    const gateSrv1b = await startSwarmServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: rotDataDir,
      webDistDir: fakeDist,
      edgeSecret: gateSecretV1,
      disableRateLimit: true,
    });
    try {
      // Login via body gateSecret (NO X-Swarm-Gate header!) + HTTPS proxy header -> sets Secure HttpOnly cookie
      const loginRes = await fetch(`${gateSrv1b.url}/api/v1/auth/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-Proto': 'https',
        },
        body: JSON.stringify({ token: savedAdminToken, gateSecret: gateSecretV1 }),
      });
      assert.equal(loginRes.status, 200);
      const setCookie = loginRes.headers.get('set-cookie') ?? '';
      assert.match(setCookie, /agentswarm_session=/);
      assert.match(setCookie, /HttpOnly/i);
      assert.match(setCookie, /SameSite=Lax/i);
      assert.match(setCookie, /Secure/i);
      assert.match(setCookie, /Max-Age=604800/);
      cookiePair = setCookie.split(';')[0]!;

      // Verify embedded gateHash matches sha256(edgeSecret).slice(0, 16)
      const rawCookieVal = cookiePair.slice('agentswarm_session='.length);
      const encodedPayload = rawCookieVal.slice(0, rawCookieVal.lastIndexOf('.'));
      const decodedPayload = JSON.parse(
        Buffer.from(encodedPayload, 'base64url').toString('utf8'),
      ) as { gateHash?: string; iat?: number };
      const { createHash } = await import('node:crypto');
      const expectedGateHash = createHash('sha256').update(gateSecretV1, 'utf8').digest('hex').slice(0, 16);
      assert.equal(decodedPayload.gateHash, expectedGateHash);
      assert.equal(typeof decodedPayload.iat, 'number');

      // Login via X-Swarm-Gate header (without body gateSecret) also still works!
      const headerLoginRes = await fetch(`${gateSrv1b.url}/api/v1/auth/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Swarm-Gate': gateSecretV1,
        },
        body: JSON.stringify({ token: savedAdminToken }),
      });
      assert.equal(headerLoginRes.status, 200);

      // HttpOnly cookie passes edge gate across /api/v1/* (GET + POST) WITHOUT X-Swarm-Gate header!
      const meWithCookie = await fetch(`${gateSrv1b.url}/api/v1/auth/me`, {
        headers: { Cookie: cookiePair },
      });
      assert.equal(meWithCookie.status, 200);

      const postWithCookie = await fetch(`${gateSrv1b.url}/api/v1/board`, {
        method: 'POST',
        headers: {
          Cookie: cookiePair,
          'Content-Type': 'application/json',
          'X-Requested-With': 'AgentSwarm-Web',
        },
        body: JSON.stringify({ text: 'Browser cookie passed edge gate!' }),
      });
      assert.equal(postWithCookie.status, 201);

      // HttpOnly cookie ALSO passes edge gate on GET /events (SSE)!
      const sseController = new AbortController();
      const sseRes = await fetch(`${gateSrv1b.url}/events`, {
        headers: { Cookie: cookiePair },
        signal: sseController.signal,
      });
      assert.equal(sseRes.status, 200);
      assert.match(sseRes.headers.get('content-type') ?? '', /text\/event-stream/);
      const reader = sseRes.body!.getReader();
      const firstChunk = await reader.read();
      assert.match(Buffer.from(firstChunk.value ?? []).toString('utf8'), /: connected/);
      sseController.abort();
      await reader.cancel().catch(() => {});
    } finally {
      await gateSrv1b.close();
    }

    // Rotate edgeSecret on the SAME dataDir -> old cookie MUST be immediately rejected (403)!
    const gateSrv2 = await startSwarmServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: rotDataDir,
      webDistDir: fakeDist,
      edgeSecret: gateSecretV2,
      disableRateLimit: true,
    });
    try {
      const staleMe = await fetch(`${gateSrv2.url}/api/v1/auth/me`, {
        headers: { Cookie: cookiePair },
      });
      assert.equal(staleMe.status, 403, 'Old cookie must be invalidated when edgeSecret rotates');

      const staleEvents = await fetch(`${gateSrv2.url}/events`, {
        headers: { Cookie: cookiePair },
      });
      assert.equal(staleEvents.status, 403, 'Old cookie must be rejected on /events after edgeSecret rotation');

      // Re-login with rotated gateSecret issues a valid new cookie
      const relogin = await fetch(`${gateSrv2.url}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: savedAdminToken, gateSecret: gateSecretV2 }),
      });
      assert.equal(relogin.status, 200);
      const freshCookie = (relogin.headers.get('set-cookie') ?? '').split(';')[0]!;
      const freshMe = await fetch(`${gateSrv2.url}/api/v1/auth/me`, {
        headers: { Cookie: freshCookie },
      });
      assert.equal(freshMe.status, 200);
    } finally {
      await gateSrv2.close();
    }

    // 3. Server-side absolute cookie expiry via AGENTSWARM_SESSION_TTL_HOURS
    const prevTtlEnv = process.env.AGENTSWARM_SESSION_TTL_HOURS;
    process.env.AGENTSWARM_SESSION_TTL_HOURS = '0.00005'; // ~180ms
    const ttlSrv = await startSwarmServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: join(tmpDir, 'data-ttl'),
      disableRateLimit: true,
    });
    try {
      const ttlLogin = await fetch(`${ttlSrv.url}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: ttlSrv.adminToken }),
      });
      assert.equal(ttlLogin.status, 200);
      const ttlSetCookie = ttlLogin.headers.get('set-cookie') ?? '';
      assert.match(ttlSetCookie, /Max-Age=1/);
      const ttlCookie = ttlSetCookie.split(';')[0]!;

      const immediateMe = await fetch(`${ttlSrv.url}/api/v1/auth/me`, {
        headers: { Cookie: ttlCookie },
      });
      assert.equal(immediateMe.status, 200);

      await new Promise((r) => setTimeout(r, 260));
      const expiredMe = await fetch(`${ttlSrv.url}/api/v1/auth/me`, {
        headers: { Cookie: ttlCookie },
      });
      assert.equal(expiredMe.status, 401, 'Expired cookie must be rejected server-side via iat check');
    } finally {
      await ttlSrv.close();
      if (prevTtlEnv === undefined) delete process.env.AGENTSWARM_SESSION_TTL_HOURS;
      else process.env.AGENTSWARM_SESSION_TTL_HOURS = prevTtlEnv;
    }

    // 4. Allowlist clientIp + Self-Lockout Protection (ADD with includeCurrentIp + REMOVE guard + force override)
    const lockSrv = await startSwarmServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: join(tmpDir, 'data-lockout'),
      trustProxy: true,
      disableRateLimit: true,
    });
    try {
      const adminIp = '198.51.100.88';
      const teammateIp = '203.0.113.5';

      // GET /api/v1/security/allowlist returns exact resolved clientIp
      const initialList = await fetch(`${lockSrv.url}/api/v1/security/allowlist`, {
        headers: {
          Authorization: `Bearer ${lockSrv.adminToken}`,
          'X-Forwarded-For': adminIp,
        },
      });
      assert.equal(initialList.status, 200);
      const initJson = (await initialList.json()) as {
        enabled: boolean;
        clientIp: string;
        staticCidrs: string[];
        dynamicCidrs: string[];
        effectiveCidrs: string[];
      };
      assert.equal(initJson.enabled, false);
      assert.equal(initJson.clientIp, adminIp);
      assert.deepEqual(initJson.effectiveCidrs, []);

      // Enabling allowlist from empty with includeCurrentIp: true atomically adds adminIp/32 as well!
      const addWithGuard = await fetch(`${lockSrv.url}/api/v1/security/allowlist`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${lockSrv.adminToken}`,
          'Content-Type': 'application/json',
          'X-Forwarded-For': adminIp,
        },
        body: JSON.stringify({ action: 'ADD', cidr: `${teammateIp}/32`, includeCurrentIp: true }),
      });
      assert.equal(addWithGuard.status, 200);
      const addJson = (await addWithGuard.json()) as {
        enabled: boolean;
        clientIp: string;
        autoAddedClientCidr: string | null;
        dynamicCidrs: string[];
        effectiveCidrs: string[];
      };
      assert.equal(addJson.enabled, true);
      assert.equal(addJson.clientIp, adminIp);
      assert.equal(addJson.autoAddedClientCidr, `${adminIp}/32`);
      assert.ok(addJson.dynamicCidrs.includes(`${teammateIp}/32`));
      assert.ok(addJson.dynamicCidrs.includes(`${adminIp}/32`));

      // Admin is NOT locked out, teammate is allowed, outsider is blocked
      const adminOk = await fetch(`${lockSrv.url}/api/v1/auth/me`, {
        headers: { Authorization: `Bearer ${lockSrv.adminToken}`, 'X-Forwarded-For': adminIp },
      });
      assert.equal(adminOk.status, 200);
      const outsiderBlocked = await fetch(`${lockSrv.url}/api/v1/auth/me`, {
        headers: { Authorization: `Bearer ${lockSrv.adminToken}`, 'X-Forwarded-For': '203.0.113.99' },
      });
      assert.equal(outsiderBlocked.status, 403);

      // Attempting to REMOVE admin's own IP while teammate's IP remains active -> 400 self-lockout warning!
      const selfLockAttempt = await fetch(`${lockSrv.url}/api/v1/security/allowlist`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${lockSrv.adminToken}`,
          'Content-Type': 'application/json',
          'X-Forwarded-For': adminIp,
        },
        body: JSON.stringify({ action: 'REMOVE', cidr: `${adminIp}/32` }),
      });
      assert.equal(selfLockAttempt.status, 400);
      const lockErr = (await selfLockAttempt.json()) as { message: string };
      assert.match(lockErr.message, /lockout/i);

      // Removing teammate's IP first succeeds (admin still matched)
      const remTeammate = await fetch(`${lockSrv.url}/api/v1/security/allowlist`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${lockSrv.adminToken}`,
          'Content-Type': 'application/json',
          'X-Forwarded-For': adminIp,
        },
        body: JSON.stringify({ action: 'REMOVE', cidr: `${teammateIp}/32` }),
      });
      assert.equal(remTeammate.status, 200);

      // Removing the LAST remaining IP (leaving allowlist empty/open) succeeds without force!
      const remLast = await fetch(`${lockSrv.url}/api/v1/security/allowlist`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${lockSrv.adminToken}`,
          'Content-Type': 'application/json',
          'X-Forwarded-For': adminIp,
        },
        body: JSON.stringify({ action: 'REMOVE', cidr: `${adminIp}/32` }),
      });
      assert.equal(remLast.status, 200);
      const remLastJson = (await remLast.json()) as { enabled: boolean; effectiveCidrs: string[] };
      assert.equal(remLastJson.enabled, false);
      assert.deepEqual(remLastJson.effectiveCidrs, []);

      // IPv6 clientIp auto-added as /128 when enabling from empty with includeCurrentIp: true
      const ipv6Admin = '2001:db8::42';
      const addV6 = await fetch(`${lockSrv.url}/api/v1/security/allowlist`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${lockSrv.adminToken}`,
          'Content-Type': 'application/json',
          'X-Forwarded-For': ipv6Admin,
        },
        body: JSON.stringify({ action: 'ADD', cidr: `${teammateIp}/32`, includeCurrentIp: true }),
      });
      assert.equal(addV6.status, 200);
      const addV6Json = (await addV6.json()) as { autoAddedClientCidr: string; effectiveCidrs: string[] };
      assert.equal(addV6Json.autoAddedClientCidr, `${ipv6Admin}/128`);
      assert.ok(addV6Json.effectiveCidrs.includes(`${ipv6Admin}/128`));

      // force: true explicitly overrides self-lockout guard on REMOVE
      const forceRem = await fetch(`${lockSrv.url}/api/v1/security/allowlist`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${lockSrv.adminToken}`,
          'Content-Type': 'application/json',
          'X-Forwarded-For': ipv6Admin,
        },
        body: JSON.stringify({ action: 'REMOVE', cidr: `${ipv6Admin}/128`, force: true }),
      });
      assert.equal(forceRem.status, 200);
      const nowLocked = await fetch(`${lockSrv.url}/api/v1/auth/me`, {
        headers: { Authorization: `Bearer ${lockSrv.adminToken}`, 'X-Forwarded-For': ipv6Admin },
      });
      assert.equal(nowLocked.status, 403);
    } finally {
      await lockSrv.close();
    }
  });
});
