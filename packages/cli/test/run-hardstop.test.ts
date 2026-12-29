import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isPidAlive } from '../src/processTree.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const cliBinPath = path.resolve(here, '../../dist/bin.js');

interface MockSwarmHub {
  url: string;
  sseClients: Set<http.ServerResponse>;
  registeredSessions: Array<Record<string, unknown>>;
  stoppedSessions: Array<{ id: string; body: Record<string, unknown> }>;
  heartbeats: Array<{ id: string; body: Record<string, unknown> }>;
  ensureResponse: Record<string, unknown>;
  emitEvent: (event: Record<string, unknown>) => void;
  close: () => Promise<void>;
}

async function startMockHub(): Promise<MockSwarmHub> {
  const sseClients = new Set<http.ServerResponse>();
  const registeredSessions: Array<Record<string, unknown>> = [];
  const stoppedSessions: Array<{ id: string; body: Record<string, unknown> }> = [];
  const heartbeats: Array<{ id: string; body: Record<string, unknown> }> = [];
  let seq = 1;
  let sessionSeq = 1;

  const hub: MockSwarmHub = {
    url: '',
    sseClients,
    registeredSessions,
    stoppedSessions,
    heartbeats,
    ensureResponse: {
      action: 'CREATED',
      isTerminal: false,
      project: { id: 'prj_test', slug: 'ctf', name: 'CTF', packId: 'pack-ctf' },
      item: { id: 'itm_live_1', slug: 'pwn-1', title: 'Pwn 1', status: 'ACTIVE', isTerminal: false },
    },
    emitEvent(event: Record<string, unknown>) {
      const id = seq++;
      const payload = JSON.stringify({ eventId: id, timestamp: new Date().toISOString(), ...event });
      const frame = `id: ${id}\nevent: ${String(event['type'] ?? 'message')}\ndata: ${payload}\n\n`;
      for (const res of sseClients) {
        try {
          res.write(frame);
        } catch {
          sseClients.delete(res);
        }
      }
    },
    close: async () => {},
  };

  const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

    if (req.method === 'GET' && parsedUrl.pathname === '/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      sseClients.add(res);
      req.on('close', () => {
        sseClients.delete(res);
      });
      return;
    }

    if (req.method === 'POST' && parsedUrl.pathname === '/api/v1/items/ensure') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(hub.ensureResponse));
      return;
    }

    if (req.method === 'POST' && parsedUrl.pathname === '/api/v1/sessions/register') {
      const id = `ses_mock_${sessionSeq++}`;
      registeredSessions.push({ id, ...body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          session: {
            id,
            projectId: body['projectId'] ?? 'prj_test',
            itemId: body['itemId'] ?? null,
            status: 'ACTIVE',
          },
        }),
      );
      return;
    }

    const hbMatch = /^\/api\/v1\/sessions\/([^/]+)\/heartbeat$/.exec(parsedUrl.pathname);
    if (req.method === 'POST' && hbMatch) {
      heartbeats.push({ id: hbMatch[1]!, body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ACTIVE', directive: 'CONTINUE' }));
      return;
    }

    const stopMatch = /^\/api\/v1\/sessions\/([^/]+)\/stop$/.exec(parsedUrl.pathname);
    if (req.method === 'POST' && stopMatch) {
      stoppedSessions.push({ id: stopMatch[1]!, body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `Not found: ${req.method} ${parsedUrl.pathname}` }));
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  hub.url = `http://127.0.0.1:${addr.port}`;

  hub.close = async () => {
    for (const c of sseClients) {
      try {
        c.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };

  return hub;
}

async function waitForFileJson<T>(filePath: string, timeoutMs = 4000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const txt = fs.readFileSync(filePath, 'utf8').trim();
      if (txt.endsWith('}')) {
        try {
          return JSON.parse(txt) as T;
        } catch {
          // still writing
        }
      }
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

async function waitForSseClient(hub: MockSwarmHub, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (hub.sseClients.size > 0) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('Timed out waiting for SSE subscriber to connect');
}

test('run: live SSE item_solved hard-stops BOTH parent and grandchild within < 2s', async (t) => {
  const hub = await startMockHub();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentswarm-run-test-'));
  const pidFile = path.join(tmpDir, 'pids.json');
  t.after(async () => {
    await hub.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // Child script spawns a long-lived grandchild process, records both PIDs + injected env vars, and idles
  const childScript = `
    const fs = require('node:fs');
    const { spawn } = require('node:child_process');
    const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    fs.writeFileSync(process.env.PID_FILE, JSON.stringify({
      parentPid: process.pid,
      grandchildPid: gc.pid,
      envUrl: process.env.AGENTSWARM_URL,
      envItem: process.env.AGENTSWARM_ITEM_ID,
      envSession: process.env.AGENTSWARM_SESSION_ID,
    }));
    setInterval(() => {}, 1000);
  `;

  const runner = spawn(
    process.execPath,
    [
      cliBinPath,
      'run',
      '--url',
      hub.url,
      '--token',
      'asw_test_token',
      '--item',
      'itm_live_1',
      '--role',
      'solver',
      '--harness',
      'codex',
      '--model',
      'gpt-test',
      '--',
      process.execPath,
      '-e',
      childScript,
    ],
    {
      env: { ...process.env, PID_FILE: pidFile },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  let stderrBuf = '';
  runner.stderr.on('data', (d: Buffer) => {
    stderrBuf += d.toString('utf8');
  });

  const exitPromise = new Promise<number | null>((resolve) => {
    runner.once('exit', (code) => resolve(code));
  });

  const info = await waitForFileJson<{
    parentPid: number;
    grandchildPid: number;
    envUrl: string;
    envItem: string;
    envSession: string;
  }>(pidFile);
  await waitForSseClient(hub);

  // Sanity: both parent and grandchild are genuinely alive + env vars injected
  assert.equal(isPidAlive(info.parentPid), true);
  assert.equal(isPidAlive(info.grandchildPid), true);
  assert.equal(info.envUrl, hub.url);
  assert.equal(info.envItem, 'itm_live_1');
  assert.match(info.envSession, /^ses_mock_/);

  // Wait 300ms then broadcast item_solved over SSE
  await new Promise((r) => setTimeout(r, 300));
  const stopEmitAt = Date.now();
  hub.emitEvent({
    type: 'item_solved',
    projectId: 'prj_test',
    itemId: 'itm_live_1',
    data: { status: 'SOLVED', reason: 'Flag accepted by teammate' },
  });

  const exitCode = await exitPromise;
  const elapsedMs = Date.now() - stopEmitAt;

  assert.equal(exitCode, 0, `Expected clean exit code 0, got ${exitCode}. stderr:\n${stderrBuf}`);
  assert.ok(elapsedMs < 2000, `Expected hard-stop in < 2000ms, took ${elapsedMs}ms`);
  assert.match(stderrBuf, /HARD STOP \(item_solved/);

  // Give OS scheduler a tiny tick if needed and assert BOTH parent and grandchild are 100% dead
  assert.equal(isPidAlive(info.parentPid), false, `Parent PID ${info.parentPid} should be dead`);
  assert.equal(
    isPidAlive(info.grandchildPid),
    false,
    `Grandchild PID ${info.grandchildPid} should be dead`,
  );
  assert.equal(hub.stoppedSessions.length, 1);
  assert.equal(hub.stoppedSessions[0]!.id, info.envSession);
});

test('run: escalates to SIGKILL when stubborn parent + grandchild ignore SIGTERM', async (t) => {
  if (process.platform === 'win32') return;

  const hub = await startMockHub();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentswarm-sigkill-test-'));
  const pidFile = path.join(tmpDir, 'pids.json');
  t.after(async () => {
    await hub.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // Both parent and grandchild trap SIGTERM and refuse to exit -> must escalate to SIGKILL
  const stubbornChild = `
    const fs = require('node:fs');
    const { spawn } = require('node:child_process');
    process.on('SIGTERM', () => {});
    const gc = spawn(
      process.execPath,
      ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
      { stdio: 'ignore' }
    );
    fs.writeFileSync(process.env.PID_FILE, JSON.stringify({ parentPid: process.pid, grandchildPid: gc.pid }));
    setInterval(() => {}, 1000);
  `;

  const runner = spawn(
    process.execPath,
    [
      cliBinPath,
      'run',
      '--url',
      hub.url,
      '--token',
      'asw_test_token',
      '--item',
      'itm_stubborn',
      '--kill-grace-ms',
      '350',
      '--',
      process.execPath,
      '-e',
      stubbornChild,
    ],
    {
      env: { ...process.env, PID_FILE: pidFile },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  let stderrBuf = '';
  runner.stderr.on('data', (d: Buffer) => {
    stderrBuf += d.toString('utf8');
  });

  const exitPromise = new Promise<number | null>((resolve) => {
    runner.once('exit', (code) => resolve(code));
  });

  const info = await waitForFileJson<{ parentPid: number; grandchildPid: number }>(pidFile);
  await waitForSseClient(hub);

  assert.equal(isPidAlive(info.parentPid), true);
  assert.equal(isPidAlive(info.grandchildPid), true);

  const t0 = Date.now();
  hub.emitEvent({
    type: 'directive_issued',
    projectId: 'prj_test',
    itemId: 'itm_stubborn',
    data: { kind: 'STOP_IMMEDIATELY', reason: 'operator emergency stop' },
  });

  const exitCode = await exitPromise;
  const elapsedMs = Date.now() - t0;

  assert.equal(exitCode, 0);
  assert.ok(elapsedMs >= 300 && elapsedMs < 2000, `Expected SIGKILL escalation within <2s (got ${elapsedMs}ms)`);
  assert.match(stderrBuf, /sigkill=yes/);
  assert.equal(isPidAlive(info.parentPid), false);
  assert.equal(isPidAlive(info.grandchildPid), false);
});

test('run: --title ALREADY_SOLVED exits 0 immediately without spawning child', async (t) => {
  const hub = await startMockHub();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentswarm-solved-skip-'));
  const markerPath = path.join(tmpDir, 'should-not-exist.txt');
  t.after(async () => {
    await hub.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  hub.ensureResponse = {
    action: 'ALREADY_SOLVED',
    isTerminal: true,
    project: { id: 'prj_test', slug: 'ctf', name: 'CTF', packId: 'pack-ctf' },
    item: {
      id: 'itm_already_done',
      slug: 'wasmhub',
      title: 'WasmHub',
      status: 'SOLVED',
      isTerminal: true,
    },
  };

  const runner = spawn(
    process.execPath,
    [
      cliBinPath,
      'run',
      '--url',
      hub.url,
      '--token',
      'asw_test_token',
      '--title',
      'WasmHub',
      '--',
      process.execPath,
      '-e',
      `require('node:fs').writeFileSync(${JSON.stringify(markerPath)}, 'SPAWNED')`,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  let stderrBuf = '';
  runner.stderr.on('data', (d: Buffer) => {
    stderrBuf += d.toString('utf8');
  });

  const exitCode = await new Promise<number | null>((resolve) => {
    runner.once('exit', (code) => resolve(code));
  });

  assert.equal(exitCode, 0);
  assert.equal(fs.existsSync(markerPath), false, 'Child must NOT be spawned when item is ALREADY_SOLVED');
  assert.equal(hub.registeredSessions.length, 0);
  assert.match(stderrBuf, /ALREADY_SOLVED/);
});

test('run: device sovereignty ignores unrelated item_solved and enforces local --budget-min', async (t) => {
  const hub = await startMockHub();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentswarm-budget-test-'));
  const pidFile = path.join(tmpDir, 'pids.json');
  t.after(async () => {
    await hub.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const childScript = `
    const fs = require('node:fs');
    const { spawn } = require('node:child_process');
    const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    fs.writeFileSync(process.env.PID_FILE, JSON.stringify({ parentPid: process.pid, grandchildPid: gc.pid }));
    setInterval(() => {}, 1000);
  `;

  const runner = spawn(
    process.execPath,
    [
      cliBinPath,
      'run',
      '--url',
      hub.url,
      '--token',
      'asw_test_token',
      '--item',
      'itm_mine',
      '--budget-min',
      '0.015', // ~900ms local wall-clock budget
      '--',
      process.execPath,
      '-e',
      childScript,
    ],
    {
      env: { ...process.env, PID_FILE: pidFile },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  let stderrBuf = '';
  runner.stderr.on('data', (d: Buffer) => {
    stderrBuf += d.toString('utf8');
  });

  const exitPromise = new Promise<number | null>((resolve) => {
    runner.once('exit', (code) => resolve(code));
  });

  const info = await waitForFileJson<{ parentPid: number; grandchildPid: number }>(pidFile);
  await waitForSseClient(hub);

  // Emit item_solved for a DIFFERENT item -> must be ignored!
  hub.emitEvent({
    type: 'item_solved',
    projectId: 'prj_test',
    itemId: 'itm_someone_else',
    data: { status: 'SOLVED' },
  });

  await new Promise((r) => setTimeout(r, 200));
  assert.equal(isPidAlive(info.parentPid), true, 'Unrelated item_solved must NOT kill our local process');

  // Local wall-clock budget (~900ms) should now trigger hard-stop cleanly
  const exitCode = await exitPromise;
  assert.equal(exitCode, 0);
  assert.match(stderrBuf, /LOCAL_BUDGET_EXCEEDED/);
  assert.equal(isPidAlive(info.parentPid), false);
  assert.equal(isPidAlive(info.grandchildPid), false);
});

test('run: --scout preset sets 4-min budget, lottery tier, solver role, and AGENTSWARM_MODE=scout', async (t) => {
  const hub = await startMockHub();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentswarm-scout-test-'));
  const outFile = path.join(tmpDir, 'scout-env.json');
  t.after(async () => {
    await hub.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const childScript = `
    require('node:fs').writeFileSync(process.env.OUT_FILE, JSON.stringify({
      mode: process.env.AGENTSWARM_MODE,
      sessionId: process.env.AGENTSWARM_SESSION_ID,
    }));
  `;

  const runner = spawn(
    process.execPath,
    [
      cliBinPath,
      'run',
      '--url',
      hub.url,
      '--token',
      'asw_test_token',
      '--item',
      'itm_scout_1',
      '--scout',
      '--',
      process.execPath,
      '-e',
      childScript,
    ],
    {
      env: { ...process.env, OUT_FILE: outFile },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  const exitCode = await new Promise<number | null>((resolve) => {
    runner.once('exit', (code) => resolve(code));
  });
  assert.equal(exitCode, 0);

  const childInfo = JSON.parse(fs.readFileSync(outFile, 'utf8')) as {
    mode: string;
    sessionId: string;
  };
  assert.equal(childInfo.mode, 'scout');
  assert.equal(hub.registeredSessions.length, 1);
  assert.equal(hub.registeredSessions[0]!['reliabilityTier'], 'lottery');
  assert.equal(hub.registeredSessions[0]!['role'], 'solver');
  assert.equal(hub.registeredSessions[0]!['maxDurationSec'], 240);
});
