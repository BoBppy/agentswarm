import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_SERVER_DATA_DIR,
  DEFAULT_SERVER_HOST,
  DEFAULT_SERVER_MAX_UPLOAD_MB,
  DEFAULT_SERVER_PACK,
  DEFAULT_SERVER_PORT,
  DEFAULT_SERVER_PROJECT,
} from '../src/commands/serve.js';
import {
  getServerConfigPath,
  loadServerConfig,
  resolveServeConfig,
  runCli,
  saveServerConfig,
} from '../src/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const cliBinPath = path.resolve(here, '../../dist/bin.js');

function captureConsoleLog(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  };
  return {
    lines,
    restore: () => {
      console.log = orig;
    },
  };
}

function cleanAgentswarmEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith('AGENTSWARM_')) {
      out[k] = v;
    }
  }
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete out[k];
    else out[k] = v;
  }
  return out;
}

test('serve config precedence: CLI flags > AGENTSWARM_* env > saved server.json > built-in defaults', (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentswarm-serve-prec-'));
  const customCfg = path.join(tmpDir, 'custom-server.json');
  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Built-in defaults when nothing is saved and env is empty
  const def = resolveServeConfig(['--config', customCfg], {});
  assert.equal(def.loadedFromFile, false);
  assert.equal(def.profile.host, DEFAULT_SERVER_HOST);
  assert.equal(def.profile.port, DEFAULT_SERVER_PORT);
  assert.equal(def.profile.dataDir, DEFAULT_SERVER_DATA_DIR);
  assert.equal(def.profile.defaultProject, DEFAULT_SERVER_PROJECT);
  assert.equal(def.profile.defaultPack, DEFAULT_SERVER_PACK);
  assert.equal(def.profile.publicUrl, undefined);
  assert.equal(def.profile.trustProxy, false);
  assert.deepEqual(def.profile.allowIps, []);
  assert.equal(def.profile.edgeSecret, undefined);
  assert.equal(def.profile.maxUploadMb, DEFAULT_SERVER_MAX_UPLOAD_MB);

  // 2. Saved server.json overrides built-in defaults (mode 0600 on Unix)
  saveServerConfig(
    {
      host: '127.0.0.1',
      port: 9001,
      dataDir: '/srv/swarm/data',
      defaultProject: 'saved-proj',
      defaultPack: 'dev',
      publicUrl: 'https://saved.example.com',
      trustProxy: true,
      allowIps: ['198.51.100.0/24'],
      edgeSecret: 'saved-secret-123',
      maxUploadMb: 48,
    },
    { configPath: customCfg },
  );
  if (process.platform !== 'win32') {
    const mode = fs.statSync(customCfg).mode & 0o777;
    assert.equal(mode, 0o600, `Expected server.json mode 0600, got ${mode.toString(8)}`);
  }

  const fromSaved = resolveServeConfig(['--config', customCfg], {});
  assert.equal(fromSaved.loadedFromFile, true);
  assert.equal(fromSaved.profile.host, '127.0.0.1');
  assert.equal(fromSaved.profile.port, 9001);
  assert.equal(fromSaved.profile.dataDir, '/srv/swarm/data');
  assert.equal(fromSaved.profile.defaultProject, 'saved-proj');
  assert.equal(fromSaved.profile.defaultPack, 'dev');
  assert.equal(fromSaved.profile.publicUrl, 'https://saved.example.com');
  assert.equal(fromSaved.profile.trustProxy, true);
  assert.deepEqual(fromSaved.profile.allowIps, ['198.51.100.0/24']);
  assert.equal(fromSaved.profile.edgeSecret, 'saved-secret-123');
  assert.equal(fromSaved.profile.maxUploadMb, 48);

  // 3. AGENTSWARM_* env vars override saved server.json
  const envOverride: NodeJS.ProcessEnv = {
    AGENTSWARM_HOST: '10.0.0.2',
    AGENTSWARM_PORT: '9002',
    AGENTSWARM_DATA_DIR: '/env/data',
    AGENTSWARM_DEFAULT_PROJECT: 'env-proj',
    AGENTSWARM_DEFAULT_PACK: 'ctf',
    AGENTSWARM_PUBLIC_URL: 'https://env.example.com/',
    AGENTSWARM_TRUST_PROXY: 'false',
    AGENTSWARM_ALLOW_IPS: '198.51.100.1, 10.0.0.0/8',
    AGENTSWARM_EDGE_SECRET: 'env-secret-456',
    AGENTSWARM_MAX_UPLOAD_MB: '64',
  };
  const fromEnv = resolveServeConfig(['--config', customCfg], envOverride);
  assert.equal(fromEnv.profile.host, '10.0.0.2');
  assert.equal(fromEnv.profile.port, 9002);
  assert.equal(fromEnv.profile.dataDir, '/env/data');
  assert.equal(fromEnv.profile.defaultProject, 'env-proj');
  assert.equal(fromEnv.profile.defaultPack, 'ctf');
  assert.equal(fromEnv.profile.publicUrl, 'https://env.example.com');
  assert.equal(fromEnv.profile.trustProxy, false);
  assert.deepEqual(fromEnv.profile.allowIps, ['198.51.100.1/32', '10.0.0.0/8']);
  assert.equal(fromEnv.profile.edgeSecret, 'env-secret-456');
  assert.equal(fromEnv.profile.maxUploadMb, 64);

  // 4. Explicit CLI flags override BOTH env vars and saved server.json
  const fromFlags = resolveServeConfig(
    [
      '--config',
      customCfg,
      '--host',
      '0.0.0.0',
      '--port',
      '9003',
      '--data-dir',
      '/flag/data',
      '--default-project',
      'flag-proj',
      '--default-pack',
      'dev',
      '--public-url',
      'https://flag.example.com',
      '--trust-proxy',
      '--allow-ips',
      '203.0.113.7/32',
      '--edge-secret',
      'flag-secret-789',
      '--max-upload-mb',
      '128',
    ],
    envOverride,
  );
  assert.equal(fromFlags.profile.host, '0.0.0.0');
  assert.equal(fromFlags.profile.port, 9003);
  assert.equal(fromFlags.profile.dataDir, '/flag/data');
  assert.equal(fromFlags.profile.defaultProject, 'flag-proj');
  assert.equal(fromFlags.profile.defaultPack, 'dev');
  assert.equal(fromFlags.profile.publicUrl, 'https://flag.example.com');
  assert.equal(fromFlags.profile.trustProxy, true);
  assert.deepEqual(fromFlags.profile.allowIps, ['203.0.113.7/32']);
  assert.equal(fromFlags.profile.edgeSecret, 'flag-secret-789');
  assert.equal(fromFlags.profile.maxUploadMb, 128);

  // Explicit --no-trust-proxy overrides saved trustProxy=true
  const noProxy = resolveServeConfig(['--config', customCfg, '--no-trust-proxy'], {});
  assert.equal(noProxy.profile.trustProxy, false);
});

test('init-server / --hardened / --show-config / --reset-config lifecycle', async (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agentswarm-init-srv-'));
  t.after(() => {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  // init-server --hardened saves server.json (mode 0600), generates 32-byte hex edgeSecret, sets trustProxy=true for HTTPS
  const cap1 = captureConsoleLog();
  let code: number;
  try {
    code = await runCli([
      'init-server',
      '--home',
      tmpHome,
      '--host',
      '127.0.0.1',
      '--port',
      '8899',
      '--data-dir',
      path.join(tmpHome, 'data'),
      '--default-project',
      'ctf-finals',
      '--public-url',
      'https://swarm.example.com',
      '--allow-ips',
      '127.0.0.1,198.51.100.0/24',
      '--max-upload-mb',
      '50',
      '--hardened',
    ]);
  } finally {
    cap1.restore();
  }
  assert.equal(code, 0);
  const out1 = cap1.lines.join('\n');
  assert.match(out1, /Saved server config to .*server\.json — next time simply run: agentswarm serve/);

  const cfgPath = getServerConfigPath({ home: tmpHome });
  assert.equal(fs.existsSync(cfgPath), true);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600);
  }
  const saved = loadServerConfig({ home: tmpHome });
  assert.equal(saved.host, '127.0.0.1');
  assert.equal(saved.port, 8899);
  assert.equal(saved.defaultProject, 'ctf-finals');
  assert.equal(saved.publicUrl, 'https://swarm.example.com');
  assert.equal(saved.trustProxy, true, '--hardened must enable trustProxy when publicUrl is HTTPS');
  assert.deepEqual(saved.allowIps, ['127.0.0.1/32', '198.51.100.0/24']);
  assert.equal(saved.maxUploadMb, 50);
  assert.ok(saved.edgeSecret && /^[0-9a-f]{64}$/.test(saved.edgeSecret), 'Expected 32-byte hex edgeSecret');
  assert.ok(out1.includes(saved.edgeSecret), 'Generated Gate Secret should be printed once');

  // Re-running init-server --hardened preserves existing edgeSecret (does not rotate/overwrite)
  const cap2 = captureConsoleLog();
  try {
    assert.equal(await runCli(['init-server', '--home', tmpHome, '--hardened']), 0);
  } finally {
    cap2.restore();
  }
  assert.equal(loadServerConfig({ home: tmpHome }).edgeSecret, saved.edgeSecret);

  // --show-config --json masks raw edgeSecret while reporting all recalled fields
  const cap3 = captureConsoleLog();
  try {
    assert.equal(await runCli(['serve', '--home', tmpHome, '--show-config', '--json']), 0);
  } finally {
    cap3.restore();
  }
  const shown = JSON.parse(cap3.lines.join('\n')) as Record<string, unknown>;
  assert.equal(shown['loadedFromFile'], true);
  assert.equal(shown['defaultProject'], 'ctf-finals');
  assert.equal(shown['trustProxy'], true);
  assert.equal(shown['edgeGateEnabled'], true);
  assert.notEqual(shown['edgeSecret'], saved.edgeSecret, '--show-config should mask raw edgeSecret');

  // --reset-config removes server.json cleanly
  const cap4 = captureConsoleLog();
  try {
    assert.equal(await runCli(['serve', '--home', tmpHome, '--reset-config']), 0);
  } finally {
    cap4.restore();
  }
  assert.equal(fs.existsSync(cfgPath), false);
  assert.match(cap4.lines.join('\n'), /Removed saved server config/);
  const afterReset = resolveServeConfig(['--home', tmpHome], {});
  assert.equal(afterReset.loadedFromFile, false);
  assert.equal(afterReset.profile.edgeSecret, undefined);
});

test('live E2E: serve --save --hardened persists ~/.agentswarm/server.json and subsequent bare "agentswarm serve" recalls every setting', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agentswarm-bare-serve-'));
  const tmpHome = path.join(tmpRoot, 'home');
  const tmpData = path.join(tmpRoot, 'data');
  fs.mkdirSync(tmpHome, { recursive: true });
  t.after(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const subEnv = cleanAgentswarmEnv({ HOME: tmpHome, USERPROFILE: tmpHome });

  // Step 1: First run with --save --hardened ...
  const proc1 = spawn(
    process.execPath,
    [
      cliBinPath,
      'serve',
      '--save',
      '--hardened',
      '--host',
      '127.0.0.1',
      '--port',
      '0',
      '--data-dir',
      tmpData,
      '--default-project',
      'vps-hardened',
      '--default-pack',
      'ctf',
      '--public-url',
      'https://swarm.vps.example',
      '--allow-ips',
      '127.0.0.1/32,198.51.100.0/24',
      '--max-upload-mb',
      '64',
    ],
    { env: subEnv, stdio: ['ignore', 'pipe', 'pipe'] },
  );

  let out1 = '';
  let err1 = '';
  proc1.stdout.on('data', (d: Buffer) => {
    out1 += d.toString('utf8');
  });
  proc1.stderr.on('data', (d: Buffer) => {
    err1 += d.toString('utf8');
  });

  const deadline1 = Date.now() + 6000;
  while (Date.now() < deadline1 && !out1.includes('NO_PROXY=')) {
    await new Promise((r) => setTimeout(r, 40));
  }

  assert.match(
    out1,
    /Saved server config to ~\/\.agentswarm\/server\.json — next time simply run: agentswarm serve/,
  );
  assert.match(out1, /Edge Gate Secret\s*:\s*[0-9a-f]{64}/);
  const adminTokenMatch = /Admin Token\s*:\s*(asw_\S+)/.exec(out1);
  assert.ok(adminTokenMatch, `Expected Admin Token in banner:\n${out1}`);
  const adminToken = adminTokenMatch[1]!;

  const exit1 = new Promise<number | null>((resolve) => proc1.once('exit', (c) => resolve(c)));
  proc1.kill('SIGTERM');
  assert.equal(await exit1, 0, `First serve exit failed. stderr:\n${err1}`);

  // Verify saved server.json on disk (0600)
  const savedPath = path.join(tmpHome, '.agentswarm', 'server.json');
  assert.equal(fs.existsSync(savedPath), true);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(savedPath).mode & 0o777, 0o600);
  }
  const savedCfg = JSON.parse(fs.readFileSync(savedPath, 'utf8')) as {
    edgeSecret: string;
    trustProxy: boolean;
    allowIps: string[];
    defaultProject: string;
    publicUrl: string;
    maxUploadMb: number;
  };
  assert.match(savedCfg.edgeSecret, /^[0-9a-f]{64}$/);
  assert.equal(savedCfg.trustProxy, true);
  assert.deepEqual(savedCfg.allowIps, ['127.0.0.1/32', '198.51.100.0/24']);
  assert.equal(savedCfg.defaultProject, 'vps-hardened');
  assert.equal(savedCfg.publicUrl, 'https://swarm.vps.example');
  assert.equal(savedCfg.maxUploadMb, 64);

  // Step 2: Subsequent TRUE BARE `agentswarm serve` (ZERO flags, ZERO AGENTSWARM_* env vars!)
  const proc2 = spawn(process.execPath, [cliBinPath, 'serve'], {
    env: subEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let out2 = '';
  let err2 = '';
  proc2.stdout.on('data', (d: Buffer) => {
    out2 += d.toString('utf8');
  });
  proc2.stderr.on('data', (d: Buffer) => {
    err2 += d.toString('utf8');
  });

  const deadline2 = Date.now() + 6000;
  while (Date.now() < deadline2 && !out2.includes('NO_PROXY=')) {
    await new Promise((r) => setTimeout(r, 40));
  }

  const localUrlMatch = /Web War-Room \(Local\)\s*:\s*(http:\/\/127\.0\.0\.1:\d+)/.exec(out2);
  assert.ok(localUrlMatch, `Expected local URL in bare serve banner:\n${out2}\nstderr:\n${err2}`);
  const localUrl = localUrlMatch[1]!;

  try {
    // 2a. Recalled edgeSecret is enforced!
    const cfgRes = await fetch(`${localUrl}/api/v1/auth/config`);
    assert.equal(cfgRes.status, 200);
    assert.deepEqual(await cfgRes.json(), { edgeGateRequired: true });

    const noGate = await fetch(`${localUrl}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(noGate.status, 403);

    // 2b. Recalled trustProxy=true + allowIps + edgeSecret all enforced live!
    const allowedTeam = await fetch(`${localUrl}/api/v1/setup`, {
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'X-Swarm-Gate': savedCfg.edgeSecret,
        'X-Forwarded-For': '198.51.100.42',
      },
    });
    assert.equal(allowedTeam.status, 200);
    const setupJson = (await allowedTeam.json()) as { baseUrl: string; defaultProject: string };
    assert.equal(setupJson.baseUrl, 'https://swarm.vps.example');
    assert.equal(setupJson.defaultProject, 'vps-hardened');

    const blockedOutsider = await fetch(`${localUrl}/api/v1/auth/me`, {
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'X-Swarm-Gate': savedCfg.edgeSecret,
        'X-Forwarded-For': '203.0.113.88',
      },
    });
    assert.equal(blockedOutsider.status, 403);
  } finally {
    const exit2 = new Promise<number | null>((resolve) => proc2.once('exit', (c) => resolve(c)));
    proc2.kill('SIGTERM');
    assert.equal(await exit2, 0, `Bare serve exit failed. stderr:\n${err2}`);
  }
});
