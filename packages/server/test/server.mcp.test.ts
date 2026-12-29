import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { estimateTokens } from '@agentswarm/core';
import { startSwarmServer, type RunningSwarmServer } from '../src/index.js';

interface JsonRpcResponse {
  jsonrpc: string;
  id: number | string;
  result?: {
    protocolVersion?: string;
    serverInfo?: { name: string; version: string };
    tools?: Array<{
      name: string;
      description?: string;
      inputSchema?: {
        type?: string;
        properties?: Record<string, { type?: string }>;
      };
    }>;
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
  };
  error?: { code: number; message: string };
}

let rpcId = 1;

async function mcpPost(
  baseUrl: string,
  token: string,
  method: string,
  params?: Record<string, unknown>,
  opts: {
    query?: string;
    accept?: string;
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; contentType: string; json: JsonRpcResponse; rawText: string }> {
  const qs = opts.query ?? '';
  const res = await fetch(`${baseUrl}/mcp${qs}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: opts.accept ?? 'application/json, text/event-stream',
      ...(opts.headers ?? {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: rpcId++,
      method,
      ...(params !== undefined ? { params } : {}),
    }),
  });
  const contentType = res.headers.get('content-type') ?? '';
  const rawText = await res.text();
  const json = JSON.parse(rawText) as JsonRpcResponse;
  return { status: res.status, contentType, json, rawText };
}

async function callTool(
  baseUrl: string,
  token: string,
  name: string,
  args: Record<string, unknown>,
  opts: { query?: string; headers?: Record<string, string> } = {},
): Promise<{ text: string; isError: boolean }> {
  const { status, json } = await mcpPost(
    baseUrl,
    token,
    'tools/call',
    { name, arguments: args },
    opts,
  );
  assert.equal(status, 200, `Expected HTTP 200 for tool ${name}, got ${status}`);
  assert.ok(json.result, `Expected JSON-RPC result for ${name}: ${JSON.stringify(json)}`);
  const text = json.result.content?.map((c) => c.text ?? '').join('\n') ?? '';
  return { text, isError: Boolean(json.result.isError) };
}

function extractMatch(text: string, regex: RegExp, label: string): string {
  const m = regex.exec(text);
  assert.ok(m && m[1], `Failed to extract ${label} from:\n${text}`);
  return m[1];
}

describe('Streamable HTTP MCP Server End-to-End (v2 Lean + Full Compatibility)', () => {
  let tmpDir: string;
  let running: RunningSwarmServer;
  let aliceToken: string;
  let bobToken: string;

  before(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'agentswarm-srv-mcp-'));
    running = await startSwarmServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: tmpDir,
      defaultProject: 'ctf2027',
      defaultPack: 'ctf',
      disableRateLimit: true,
    });
    aliceToken = running.engine.issueMemberToken({ name: 'alice', role: 'member' }).token;
    bobToken = running.engine.issueMemberToken({ name: 'bob', role: 'member' }).token;
  });

  after(async () => {
    await running.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('rejects unprompted GET /mcp immediately with 405 + Allow: POST (AGY compatibility) and supports DELETE /mcp', async () => {
    const getUnauth = await fetch(`${running.url}/mcp`, {
      method: 'GET',
      headers: { Accept: 'text/event-stream' },
    });
    assert.equal(getUnauth.status, 405);
    assert.equal(getUnauth.headers.get('allow'), 'POST');

    const getAuth = await fetch(`${running.url}/mcp`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${aliceToken}`,
        Accept: 'text/event-stream',
      },
    });
    assert.equal(getAuth.status, 405);
    assert.equal(getAuth.headers.get('allow'), 'POST');

    const unauthPost = await fetch(`${running.url}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(unauthPost.status, 401);

    const delRes = await fetch(`${running.url}/mcp`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${aliceToken}` },
    });
    assert.equal(delRes.status, 204);
  });

  it('exposes ultra-lean default profile (<=2,800 B, >=80% cut, zero $schema/additionalProperties, pack-scoped visibility) AND preserves ?profile=full (13 legacy tools)', async () => {
    const init = await mcpPost(
      running.url,
      aliceToken,
      'initialize',
      {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'test-harness', version: '1.0.0' },
      },
      { accept: 'application/json' },
    );
    assert.equal(init.status, 200);
    assert.match(init.contentType, /application\/json/);
    assert.equal(init.json.result?.serverInfo?.name, 'agentswarm');

    // 1. Default lean profile on CTF project -> 5 tools, <= 2,800 bytes, zero pack leak!
    const leanCtf = await mcpPost(running.url, aliceToken, 'tools/list');
    assert.equal(leanCtf.status, 200);
    const leanTools = leanCtf.json.result?.tools ?? [];
    const leanNames = leanTools.map((t) => t.name);
    assert.deepEqual(leanNames, [
      'work_sync',
      'work_claim',
      'work_report',
      'ctf_submit_flag',
      'swarm_call',
    ]);
    assert.ok(!leanNames.includes('dev_request_review'), 'dev_request_review must NOT leak onto CTF projects');

    const serializedLean = JSON.stringify(leanCtf.json.result);
    assert.ok(
      serializedLean.length <= 2600,
      `Expected lean ctf tools/list <= 2,600 bytes, got ${serializedLean.length} bytes`,
    );
    assert.ok(!serializedLean.includes('$schema'), 'Must strip Zod $schema boilerplate');
    assert.ok(
      !serializedLean.includes('additionalProperties'),
      'Must strip additionalProperties boilerplate',
    );

    // Verify all lean tool parameters are flat primitives
    for (const tool of leanTools) {
      const props = tool.inputSchema?.properties ?? {};
      for (const [propName, propSpec] of Object.entries(props)) {
        if (propSpec.type) {
          assert.notEqual(propSpec.type, 'object', `${tool.name}.${propName} must be flat`);
          assert.notEqual(propSpec.type, 'array', `${tool.name}.${propName} must be flat`);
        }
      }
    }

    // 2. Pack-scoped visibility on `dev` and `generic` projects
    running.engine.createProject({ slug: 'backend-repo', name: 'Backend Repo', packId: 'dev' });
    running.engine.createProject({ slug: 'ops-generic', name: 'Ops Generic', packId: 'generic' });

    const leanDev = await mcpPost(running.url, aliceToken, 'tools/list', undefined, {
      query: '?project=backend-repo',
    });
    const devNames = (leanDev.json.result?.tools ?? []).map((t) => t.name);
    assert.deepEqual(devNames, [
      'work_sync',
      'work_claim',
      'work_report',
      'dev_request_review',
      'swarm_call',
    ]);
    assert.ok(!devNames.includes('ctf_submit_flag'), 'ctf_submit_flag must NOT leak onto dev projects');

    const leanGen = await mcpPost(running.url, aliceToken, 'tools/list', undefined, {
      query: '?project=ops-generic',
    });
    const genNames = (leanGen.json.result?.tools ?? []).map((t) => t.name);
    assert.deepEqual(genNames, ['work_sync', 'work_claim', 'work_report', 'swarm_call']);
    assert.ok(!genNames.includes('ctf_submit_flag'));
    assert.ok(!genNames.includes('dev_request_review'));

    // 3. Backwards-compatible `?profile=full` registers all 13 legacy tools!
    const fullList = await mcpPost(running.url, aliceToken, 'tools/list', undefined, {
      query: '?profile=full',
    });
    const fullNames = new Set((fullList.json.result?.tools ?? []).map((t) => t.name));
    for (const toolName of [
      'work_ensure',
      'work_brief',
      'work_claim',
      'work_report',
      'work_release',
      'work_artifact',
      'board_post',
      'swarm_poll',
      'kb_search',
      'kb_get',
      'kb_propose',
      'ctf_submit_flag',
      'dev_request_review',
    ]) {
      assert.ok(fullNames.has(toolName), `Missing legacy full tool: ${toolName}`);
    }
  });

  it('executes full v2 lean workflow: X-Swarm-* headers, work_sync (create/join/delta_only), work_claim (CLAIM/RELEASE/REFUSED_BY_FILTER/handover), work_report (+POST +hygiene), swarm_call lazy ops, and ctf_submit_flag', async () => {
    const aliceHeaders = {
      'X-Swarm-Harness': 'pi',
      'X-Swarm-Model': 'deepseek-flash',
      'X-Swarm-Tier': 'high',
      'X-Swarm-Role': 'solver',
      'X-Swarm-Host': 'mac-alice',
      'X-Swarm-OS': 'darwin',
      'X-Swarm-Capabilities': 'ida-mcp,fast-scout',
    };
    const bobHeaders = {
      'X-Swarm-Harness': 'dshu',
      'X-Swarm-Model': 'deepseek-flash',
      'X-Swarm-Tier': 'lottery',
      'X-Swarm-Role': 'solver',
      'X-Swarm-Host': 'linux-bob',
      'X-Swarm-OS': 'linux',
      'X-Swarm-Capabilities': 'uncensored,exploit',
    };

    // 1. Alice creates challenge via work_sync with X-Swarm-* headers & compact attachments
    const created = await callTool(
      running.url,
      aliceToken,
      'work_sync',
      {
        title: 'ARX ZUC 256',
        category: 'crypto',
        description: 'Weighted LWE + 2-round fault trace ARX recovery',
        attachments: 'data.json:11112222333344445555666677778888,chal.md',
        endpoint: 'nc 10.99.0.1 1337',
      },
      { headers: aliceHeaders },
    );
    assert.equal(created.isError, false);
    assert.match(created.text, /Action: CREATED/);
    const itemId = extractMatch(created.text, /Item ID: (itm_[a-z0-9]+)/, 'itemId');
    const aliceSessionId = extractMatch(created.text, /Session ID: (ses_[a-z0-9]+)/, 'aliceSessionId');

    // Verify X-Swarm-* headers populated session metadata & capabilities!
    const aliceSession = running.engine.sessions.getById(aliceSessionId);
    assert.ok(aliceSession);
    assert.equal(aliceSession.harness, 'pi');
    assert.equal(aliceSession.model, 'deepseek-flash');
    assert.equal(aliceSession.reliabilityTier, 'high');
    assert.equal(aliceSession.host, 'mac-alice');
    assert.equal(aliceSession.os, 'darwin');
    assert.deepEqual(aliceSession.capabilities, ['ida-mcp', 'fast-scout']);

    // 2. Bob joins same challenge via work_sync -> JOINED_EXISTING
    const joined = await callTool(
      running.url,
      bobToken,
      'work_sync',
      { title: 'arx_zuc_256' },
      { headers: bobHeaders },
    );
    assert.equal(joined.isError, false);
    assert.match(joined.text, /Action: JOINED_EXISTING \(matched by slug\)/);
    const bobSessionId = extractMatch(joined.text, /Session ID: (ses_[a-z0-9]+)/, 'bobSessionId');
    assert.deepEqual(running.engine.sessions.getById(bobSessionId)?.capabilities, [
      'uncensored',
      'exploit',
    ]);

    // 3. Alice claims scope & releases with REFUSED_BY_FILTER -> parked with clean handoff notice, ZERO DeadEnds!
    const claimFilter = await callTool(running.url, aliceToken, 'work_claim', {
      item_id: itemId,
      scope_key: 'stage2-exploit',
      session_id: aliceSessionId,
    });
    assert.equal(claimFilter.isError, false);
    const claimFilterId = extractMatch(claimFilter.text, /Claim ID: (clm_[a-z0-9]+)/, 'claimFilterId');

    const relFilter = await callTool(running.url, aliceToken, 'work_claim', {
      item_id: itemId,
      action: 'RELEASE',
      claim_id: claimFilterId,
      outcome: 'REFUSED_BY_FILTER',
      exact_blocker: 'This request was blocked by Gemini filters. exploit assembly step',
      handover_note: 'Keystream equations ready in stage1; hand off to uncensored dshu.',
      session_id: aliceSessionId,
    });
    assert.equal(relFilter.isError, false);
    assert.match(relFilter.text, /outcome=PARKED, via=REFUSED_BY_FILTER/);
    assert.match(relFilter.text, /BLOCKED_BY_FILTER:/);
    assert.doesNotMatch(relFilter.text, /blocked by Gemini filters/i);
    assert.equal(running.engine.stele.listDeadEndsForItem(itemId).length, 0);

    // 4. Bob posts on board via unified work_report(kind="POST") with anti-cascade hygiene
    const postRes = await callTool(running.url, bobToken, 'work_report', {
      kind: 'POST',
      item_id: itemId,
      summary: '@alice A response attempt was blocked earlier — taking over on dshu!',
      request_id: 'lean-post-1',
      session_id: bobSessionId,
    });
    assert.equal(postRes.isError, false);
    assert.match(postRes.text, /Posted #\d+ in #main/);
    assert.match(postRes.text, /Mentions: alice/);

    // 5. work_sync(delta_only=true) emits ONLY new deltas since seq cursor
    const syncFull = await callTool(running.url, aliceToken, 'work_sync', {
      item_id: itemId,
      session_id: aliceSessionId,
    });
    assert.equal(syncFull.isError, false);
    assert.match(syncFull.text, /## Handover Notes/);
    const cursorSeq = Number(extractMatch(syncFull.text, /seq=#(\d+)/, 'cursorSeq'));

    const repFinding = await callTool(running.url, bobToken, 'work_report', {
      kind: 'FINDING',
      item_id: itemId,
      title: 'Recovered 24 key bytes via LLL',
      summary: 'Filtered 8 glitch rows; CVP returns exact 24-byte prefix.',
      session_id: bobSessionId,
    });
    assert.equal(repFinding.isError, false);

    const syncDelta = await callTool(running.url, aliceToken, 'work_sync', {
      item_id: itemId,
      since_seq: cursorSeq,
      delta_only: true,
      session_id: aliceSessionId,
    });
    assert.equal(syncDelta.isError, false);
    assert.match(syncDelta.text, /# CASE DELTA:/);
    assert.match(syncDelta.text, /Recovered 24 key bytes via LLL/);
    assert.ok(estimateTokens(syncDelta.text) < 260, `Delta sync too large: ${estimateTokens(syncDelta.text)} tok`);

    // 6. swarm_call lazy loading: help, kb_search, kb_get, work_artifact (LIST capped <= 15!), target_lease, swarm_poll (<= 600 tok!)
    const helpAll = await callTool(running.url, aliceToken, 'swarm_call', { op: 'help' });
    assert.equal(helpAll.isError, false);
    assert.match(helpAll.text, /work_artifact/);

    const helpArt = await callTool(running.url, aliceToken, 'swarm_call', {
      op: 'help',
      id: 'work_artifact',
    });
    assert.equal(helpArt.isError, false);
    assert.match(helpArt.text, /"UPLOAD"\|"LIST"\|"GET_URL"\|"VERIFY"/);

    // Seeded built-in CTF workflow KB card is discoverable via swarm_call(kb_search) & kb_get!
    const kbSearch = await callTool(running.url, aliceToken, 'swarm_call', {
      op: 'kb_search',
      query: 'REFUSED_BY_FILTER dshu',
    });
    assert.equal(kbSearch.isError, false);
    const seedKbId = extractMatch(kbSearch.text, /\[(kb_[a-z0-9]+)/, 'seedKbId');

    const kbGet = await callTool(running.url, aliceToken, 'swarm_call', {
      op: 'kb_get',
      id: seedKbId,
    });
    assert.equal(kbGet.isError, false);
    assert.match(kbGet.text, /\[UNTRUSTED ADVISORY DATA/);
    assert.match(kbGet.text, /REFUSED_BY_FILTER/);

    // Target lease acquire & release via swarm_call
    const leaseAcq = await callTool(running.url, aliceToken, 'swarm_call', {
      op: 'target_lease',
      id: itemId,
      action: 'ACQUIRE',
      args_json: JSON.stringify({ endpoint: '10.99.0.1:1337', ttl_sec: 120 }),
      session_id: aliceSessionId,
    });
    assert.equal(leaseAcq.isError, false);
    const leaseId = extractMatch(leaseAcq.text, /Resource Lease ID: (rls_[a-z0-9]+)/, 'leaseId');

    const leaseRel = await callTool(running.url, aliceToken, 'swarm_call', {
      op: 'target_lease',
      id: leaseId,
      action: 'RELEASE',
      session_id: aliceSessionId,
    });
    assert.equal(leaseRel.isError, false);
    assert.match(leaseRel.text, /Released resource lease/);

    // Upload 17 artifacts -> work_artifact(LIST) must cap strictly to newest 15!
    let lastArtId = '';
    for (let i = 1; i <= 17; i++) {
      const up = await callTool(running.url, aliceToken, 'swarm_call', {
        op: 'work_artifact',
        id: itemId,
        action: 'UPLOAD',
        args_json: JSON.stringify({
          kind: 'SOLVE_SCRIPT',
          filename: `solve_${i}.py`,
          content_text: `print("flag{arx_zuc_win_${i}}")\n`,
          repro_cmd: `python3 solve_${i}.py`,
        }),
        session_id: aliceSessionId,
      });
      assert.equal(up.isError, false);
      lastArtId = extractMatch(up.text, /Uploaded artifact (art_[a-z0-9]+)/, 'lastArtId');
    }
    const artList = await callTool(running.url, aliceToken, 'swarm_call', {
      op: 'work_artifact',
      id: itemId,
      action: 'LIST',
      session_id: aliceSessionId,
    });
    assert.equal(artList.isError, false);
    assert.match(artList.text, /15\/17, showing newest 15/);
    assert.match(artList.text, /solve_17\.py/);
    assert.doesNotMatch(artList.text, /solve_1\.py/);

    // Flood 25 long board posts -> swarm_poll output strictly capped <= 600 tokens!
    const pollBaseSeq = running.engine.board.getLatestSeq(
      running.engine.getOrBootstrapDefaultProject().id,
    );
    for (let i = 0; i < 25; i++) {
      running.engine.postBoardMessage({
        projectId: running.engine.getOrBootstrapDefaultProject().id,
        itemId,
        authorName: 'bob',
        body: `Long trace line ${i}: ` + 'x'.repeat(180),
      });
    }
    const pollCapped = await callTool(running.url, aliceToken, 'swarm_call', {
      op: 'swarm_poll',
      id: itemId,
      args_json: JSON.stringify({ since_seq: pollBaseSeq, wait_sec: 0 }),
      session_id: aliceSessionId,
    });
    assert.equal(pollCapped.isError, false);
    assert.ok(
      estimateTokens(pollCapped.text) <= 600,
      `Expected swarm_poll output <= 600 tok, got ${estimateTokens(pollCapped.text)}`,
    );

    // 7. Verify work_sync with wait_sec wakes immediately on new board post
    const waitBaseSeq = running.engine.board.getLatestSeq(
      running.engine.getOrBootstrapDefaultProject().id,
    );
    const waitPromise = callTool(running.url, bobToken, 'work_sync', {
      item_id: itemId,
      since_seq: waitBaseSeq,
      delta_only: true,
      wait_sec: 15,
      session_id: bobSessionId,
    });
    await new Promise((r) => setTimeout(r, 80));
    await callTool(running.url, aliceToken, 'work_report', {
      kind: 'POST',
      item_id: itemId,
      summary: '@bob ready to submit final flag',
      session_id: aliceSessionId,
    });
    const waitRes = await waitPromise;
    assert.equal(waitRes.isError, false);
    assert.match(waitRes.text, /woke_by=event/);
    assert.match(waitRes.text, /ready to submit final flag/);

    // 8. Submit flag via first-class ctf_submit_flag -> ACCEPTED & SOLVED!
    const submit = await callTool(running.url, aliceToken, 'ctf_submit_flag', {
      item_id: itemId,
      flag: 'CTF{arx_zuc_lean_win}',
      repro_artifact_id: lastArtId,
      session_id: aliceSessionId,
    });
    assert.equal(submit.isError, false);
    assert.match(submit.text, /Submission Decision: ACCEPTED/);
    assert.match(submit.text, /DIRECTIVE: STOP_IMMEDIATELY/);
  });

  it('preserves full legacy ?profile=full lifecycle including swarm_poll SSE progress notifications and dev_request_review', async () => {
    const fullQuery = '?profile=full';
    const created = await callTool(
      running.url,
      aliceToken,
      'work_ensure',
      {
        title: 'Legacy Kyber',
        category: 'crypto',
        harness: 'agy',
        model: 'gemini-pro',
        tier: 'high',
      },
      { query: fullQuery },
    );
    assert.equal(created.isError, false);
    assert.match(created.text, /Action: CREATED/);
    const itemId = extractMatch(created.text, /Item ID: (itm_[a-z0-9]+)/, 'legacy itemId');

    // Verify SSE notifications/progress on legacy swarm_poll
    const latestSeq = running.engine.board.getLatestSeq(
      running.engine.getOrBootstrapDefaultProject().id,
    );
    const streamRes = await fetch(`${running.url}/mcp?profile=full`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bobToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: rpcId++,
        method: 'tools/call',
        params: {
          name: 'swarm_poll',
          arguments: {
            project: 'ctf2027',
            since_seq: latestSeq,
            wait_sec: 6,
          },
          _meta: { progressToken: 'poll-prog-v2' },
        },
      }),
    });
    assert.equal(streamRes.status, 200);
    assert.match(streamRes.headers.get('content-type') ?? '', /text\/event-stream/);
    const ssePayload = await streamRes.text();
    assert.match(ssePayload, /notifications\/progress/);
    assert.match(ssePayload, /poll-prog-v2/);
    assert.match(ssePayload, /woke_by=timeout \| wait_cap=6s/);

    // Verify dev_request_review works cleanly via ?project=backend-repo on lean profile
    const devSync = await callTool(
      running.url,
      aliceToken,
      'work_sync',
      { project: 'backend-repo', title: 'Fix JWT clock skew', category: 'bugfix' },
      { query: '?project=backend-repo' },
    );
    assert.equal(devSync.isError, false);
    const devItemId = extractMatch(devSync.text, /Item ID: (itm_[a-z0-9]+)/, 'dev itemId');

    const revRes = await callTool(
      running.url,
      aliceToken,
      'dev_request_review',
      { item_id: devItemId, branch: 'fix/jwt-clock-skew', summary: 'Added 30s leeway' },
      { query: '?project=backend-repo' },
    );
    assert.equal(revRes.isError, false);
    assert.match(revRes.text, /Review Requested/);
    assert.ok(itemId);
  });

  it('supports independent verifier artifact VERIFY + verified_by_session_id on lean ctf_submit_flag for <=10-attempt Governor gate', async () => {
    // 1. Solver creates low-attempt challenge (attempts_remaining = 5 -> requires independent verifier!)
    const created = await callTool(
      running.url,
      aliceToken,
      'work_sync',
      { title: 'Tight Attempt Pwn', category: 'pwn' },
      { headers: { 'X-Swarm-Role': 'solver', 'X-Swarm-Harness': 'pi' } },
    );
    assert.equal(created.isError, false);
    const itemId = extractMatch(created.text, /Item ID: (itm_[a-z0-9]+)/, 'itemId');
    const solverSid = extractMatch(created.text, /Session ID: (ses_[a-z0-9]+)/, 'solverSid');
    const item = running.engine.workItems.getById(itemId)!;
    running.engine.workItems.updateFields(itemId, {
      metadata: { ...item.metadata, attempts_remaining: 5 },
    });

    // Solver uploads repro artifact
    const up = await callTool(running.url, aliceToken, 'swarm_call', {
      op: 'work_artifact',
      id: itemId,
      action: 'UPLOAD',
      args_json: JSON.stringify({
        kind: 'SOLVE_SCRIPT',
        filename: 'exploit.py',
        content_text: 'print("CTF{verified_low_attempt_flag}")\n',
        repro_cmd: 'python3 exploit.py',
      }),
      session_id: solverSid,
    });
    assert.equal(up.isError, false);
    const artId = extractMatch(up.text, /Uploaded artifact (art_[a-z0-9]+)/, 'artId');

    // Unverified solver submission hits Governor NEEDS_VERIFICATION gate
    const unverifiedSub = await callTool(running.url, aliceToken, 'ctf_submit_flag', {
      item_id: itemId,
      flag: 'CTF{verified_low_attempt_flag}',
      repro_artifact_id: artId,
      session_id: solverSid,
    });
    assert.equal(unverifiedSub.isError, false);
    assert.match(unverifiedSub.text, /Submission Decision: NEEDS_VERIFICATION/);

    // Self-verification by uploader session is rejected
    const selfVerify = await callTool(running.url, aliceToken, 'swarm_call', {
      op: 'work_artifact',
      id: itemId,
      action: 'VERIFY',
      args_json: JSON.stringify({ artifact_id: artId }),
      session_id: solverSid,
    });
    assert.equal(selfVerify.isError, true);
    assert.match(selfVerify.text, /Independent verification required/);

    // 2. Separate verifier session joins & verifies artifact via swarm_call(work_artifact, VERIFY)
    const verJoin = await callTool(
      running.url,
      bobToken,
      'work_sync',
      { title: 'Tight Attempt Pwn' },
      { headers: { 'X-Swarm-Role': 'verifier', 'X-Swarm-Harness': 'codex' } },
    );
    assert.equal(verJoin.isError, false);
    const verifierSid = extractMatch(verJoin.text, /Session ID: (ses_[a-z0-9]+)/, 'verifierSid');
    assert.equal(running.engine.sessions.getById(verifierSid)?.role, 'verifier');

    const verArt = await callTool(running.url, bobToken, 'swarm_call', {
      op: 'work_artifact',
      id: itemId,
      action: 'VERIFY',
      args_json: JSON.stringify({ artifact_id: artId }),
      session_id: verifierSid,
    });
    assert.equal(verArt.isError, false);
    assert.match(verArt.text, new RegExp(`Verified artifact ${artId}`));
    assert.match(verArt.text, new RegExp(`Verified By Session: ${verifierSid}`));
    assert.equal(running.engine.stele.getArtifactById(artId)?.verified, true);
    assert.equal(running.engine.stele.getArtifactById(artId)?.verifiedBySessionId, verifierSid);

    // 3. Lean ctf_submit_flag with verified artifact + verified_by_session_id -> ACCEPTED & SOLVED!
    const acceptedSub = await callTool(running.url, aliceToken, 'ctf_submit_flag', {
      item_id: itemId,
      flag: 'CTF{verified_low_attempt_flag}',
      repro_artifact_id: artId,
      verified_by_session_id: verifierSid,
      session_id: solverSid,
    });
    assert.equal(acceptedSub.isError, false);
    assert.match(acceptedSub.text, /Submission Decision: ACCEPTED/);
    assert.match(acceptedSub.text, /DIRECTIVE: STOP_IMMEDIATELY/);

    // 4. Also verify lean ctf_submit_flag's verified_by_session_id alone satisfies <=10 gate directly
    const created2 = await callTool(running.url, aliceToken, 'work_sync', {
      title: 'Direct Cosign Crypto',
      category: 'crypto',
    });
    const item2Id = extractMatch(created2.text, /Item ID: (itm_[a-z0-9]+)/, 'item2Id');
    const solver2Sid = extractMatch(created2.text, /Session ID: (ses_[a-z0-9]+)/, 'solver2Sid');
    const item2 = running.engine.workItems.getById(item2Id)!;
    running.engine.workItems.updateFields(item2Id, {
      metadata: { ...item2.metadata, attempts_remaining: 6 },
    });
    const up2 = await callTool(running.url, aliceToken, 'swarm_call', {
      op: 'work_artifact',
      id: item2Id,
      action: 'UPLOAD',
      args_json: JSON.stringify({
        kind: 'REPRO',
        filename: 'solve.py',
        content_text: 'print("CTF{direct_cosign_ok}")\n',
        repro_cmd: 'python3 solve.py',
      }),
      session_id: solver2Sid,
    });
    const art2Id = extractMatch(up2.text, /Uploaded artifact (art_[a-z0-9]+)/, 'art2Id');

    const cosigned = await callTool(running.url, aliceToken, 'ctf_submit_flag', {
      item_id: item2Id,
      flag: 'CTF{direct_cosign_ok}',
      repro_artifact_id: art2Id,
      verified_by_session_id: verifierSid,
      session_id: solver2Sid,
    });
    assert.equal(cosigned.isError, false);
    assert.match(cosigned.text, /Submission Decision: ACCEPTED/);
  });
});
