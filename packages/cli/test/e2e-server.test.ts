import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startSwarmServer } from '@agentswarm/server';
import { isPidAlive, runCli } from '../src/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const cliBinPath = path.resolve(here, '../../dist/bin.js');
const cliIndexPath = path.resolve(here, '../../dist/index.js');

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

test('serve: prints startup banner with MCP/LAN/token/NO_PROXY and exits cleanly on SIGTERM', async (t) => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'agentswarm-serve-e2e-'));
  t.after(() => {
    fs.rmSync(tmpData, { recursive: true, force: true });
  });

  // Also validates Docker's `node /app/packages/cli/dist/index.js serve` entrypoint directly
  const proc = spawn(
    process.execPath,
    [
      cliIndexPath,
      'serve',
      '--host',
      '127.0.0.1',
      '--port',
      '0',
      '--data-dir',
      tmpData,
      '--default-project',
      'ctf-e2e',
      '--default-pack',
      'ctf',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  let stdout = '';
  let stderr = '';
  proc.stdout.on('data', (d: Buffer) => {
    stdout += d.toString('utf8');
  });
  proc.stderr.on('data', (d: Buffer) => {
    stderr += d.toString('utf8');
  });

  // Wait for startup banner to print
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !stdout.includes('NO_PROXY=')) {
    await new Promise((r) => setTimeout(r, 40));
  }

  assert.match(stdout, /AgentSwarm Server Running/);
  assert.match(stdout, /Web War-Room \(Local\)\s*:\s*http:\/\/127\.0\.0\.1:\d+/);
  assert.match(stdout, /MCP Streamable HTTP\s*:\s*http:\/\/.+\/mcp/);
  assert.match(stdout, /Default Project\s*:\s*ctf-e2e/);
  assert.match(stdout, /Admin Token\s*:\s*asw_/);
  assert.match(stdout, /agentswarm join --url/);
  assert.match(stdout, /\$env:NO_PROXY=/);

  const exitPromise = new Promise<number | null>((resolve) => {
    proc.once('exit', (code) => resolve(code));
  });
  proc.kill('SIGTERM');
  const code = await exitPromise;
  assert.equal(code, 0, `Expected clean SIGTERM exit 0, got ${code}. stderr:\n${stderr}`);
});

test('e2e with real @agentswarm/server: join -> token/project/status/kb -> live run hard-stop -> ALREADY_SOLVED skip', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentswarm-real-e2e-'));
  const tmpHome = path.join(tmpDir, 'home');
  const dataDir = path.join(tmpDir, 'data');
  const kbOut = path.join(tmpDir, 'kb-skills');
  const pidFile = path.join(tmpDir, 'pids.json');
  const markerFile = path.join(tmpDir, 'should-not-run.txt');
  fs.mkdirSync(tmpHome, { recursive: true });

  const server = await startSwarmServer({
    host: '127.0.0.1',
    port: 0,
    dataDir,
    defaultProject: 'ctf2026',
    defaultPack: 'ctf',
  });

  t.after(async () => {
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1) join saves ~/.agentswarm/config.json
  assert.equal(
    await runCli([
      'join',
      '--url',
      server.url,
      '--token',
      server.adminToken,
      '--member',
      'captain',
      '--harnesses',
      'pi,codex',
      '--home',
      tmpHome,
    ]),
    0,
  );

  // 2) token / project / status / kb commands using saved profile (zero --url/--token flags!)
  assert.equal(await runCli(['token', 'create', '--name', 'teammate1', '--role', 'member', '--home', tmpHome]), 0);
  assert.equal(await runCli(['token', 'list', '--home', tmpHome]), 0);

  assert.equal(
    await runCli([
      'project',
      'create',
      '--slug',
      'finals',
      '--name',
      'CTF Finals',
      '--pack',
      'ctf',
      '--home',
      tmpHome,
    ]),
    0,
  );
  assert.equal(await runCli(['project', 'use', 'finals', '--home', tmpHome]), 0);
  assert.equal(await runCli(['status', '--home', tmpHome]), 0);

  // Add an active KB entry and export via CLI
  server.engine.kb.propose({
    action: 'PROPOSE',
    scope: 'team',
    kind: 'TRICK',
    category: 'pwn',
    title: 'Heap House of Apple Check',
    summary: 'Verify glibc version and _IO_list_all alignment before crafting fake FILE.',
    detailDoc: 'Run ldd and checksec first.',
    authorName: 'captain',
    forceActivate: true,
  });
  assert.equal(await runCli(['kb', 'export-skills', '--out', kbOut, '--home', tmpHome]), 0);
  const exportedSkill = fs.readFileSync(path.join(kbOut, 'agentswarm-team-skills', 'SKILL.md'), 'utf8');
  assert.match(exportedSkill, /Heap House of Apple Check/);

  // 3) Live hard-stop against REAL server SSE: start `agentswarm run --title ...` -> mark terminal via REST -> hard-kill parent & grandchild!
  const childScript = `
    const fs = require('node:fs');
    const { spawn } = require('node:child_process');
    const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    fs.writeFileSync(process.env.PID_FILE, JSON.stringify({
      parentPid: process.pid,
      grandchildPid: gc.pid,
      itemId: process.env.AGENTSWARM_ITEM_ID,
      sessionId: process.env.AGENTSWARM_SESSION_ID,
    }));
    setInterval(() => {}, 1000);
  `;

  const runner = spawn(
    process.execPath,
    [
      cliBinPath,
      'run',
      '--home',
      tmpHome,
      '--title',
      'Real E2E Pwn',
      '--category',
      'pwn',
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
    itemId: string;
    sessionId: string;
  }>(pidFile);

  assert.equal(isPidAlive(info.parentPid), true);
  assert.equal(isPidAlive(info.grandchildPid), true);

  // Trigger SOLVED on the REAL server via REST API -> broadcasts item_solved + directive_issued over real SseBroker
  await new Promise((r) => setTimeout(r, 200));
  const stopStartedAt = Date.now();
  const solveRes = await fetch(`${server.url}/api/v1/items/${encodeURIComponent(info.itemId)}/terminal`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${server.adminToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      status: 'SOLVED',
      verifiedFlag: 'flag{real_e2e_hardstop_works}',
      summary: 'Solved via E2E test',
    }),
  });
  assert.equal(solveRes.status, 200);

  const exitCode = await exitPromise;
  const elapsedMs = Date.now() - stopStartedAt;
  assert.equal(exitCode, 0, `Expected clean exit 0, stderr:\n${stderrBuf}`);
  assert.ok(elapsedMs < 2000, `Expected <2s hard-stop, got ${elapsedMs}ms`);
  assert.equal(isPidAlive(info.parentPid), false);
  assert.equal(isPidAlive(info.grandchildPid), false);

  // 4) Running again with the same --title must short-circuit on ALREADY_SOLVED without spawning child!
  const skipCode = await runCli([
    'run',
    '--home',
    tmpHome,
    '--title',
    'Real E2E Pwn',
    '--',
    process.execPath,
    '-e',
    `require('node:fs').writeFileSync(${JSON.stringify(markerFile)}, 'BAD')`,
  ]);
  assert.equal(skipCode, 0);
  assert.equal(fs.existsSync(markerFile), false);
});
