import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  ALL_HARNESSES,
  PI_MCP_DESCRIPTION,
  detectProxyEnv,
  loadCliConfig,
  patchCodexToml,
  patchDshCordisYaml,
  patchHarnesses,
  runCli,
} from '../src/index.js';

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function listBackups(filePath: string): string[] {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.startsWith(`${base}.`) && f.endsWith('.bak'))
    .sort();
}

test('join: hermetically patches all 6 harnesses (incl. dshu + Cordis - insert: + X-Swarm-* headers + unconditional skills)', async (t) => {
  const tmpHome = makeTmpDir('agentswarm-join-home-');
  const prevPiDir = process.env['PI_CODING_AGENT_DIR'];
  const prevDshHome = process.env['DSH_HOME'];
  delete process.env['PI_CODING_AGENT_DIR'];
  delete process.env['DSH_HOME'];
  t.after(() => {
    if (prevPiDir !== undefined) process.env['PI_CODING_AGENT_DIR'] = prevPiDir;
    else delete process.env['PI_CODING_AGENT_DIR'];
    if (prevDshHome !== undefined) process.env['DSH_HOME'] = prevDshHome;
    else delete process.env['DSH_HOME'];
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  // Seed realistic pre-existing configs for all 6 harnesses
  const agyPath = path.join(tmpHome, '.gemini', 'config', 'mcp_config.json');
  fs.mkdirSync(path.dirname(agyPath), { recursive: true });
  fs.writeFileSync(
    agyPath,
    JSON.stringify(
      {
        mcpServers: {
          ida: { command: '/usr/local/bin/uvx', args: ['ida-mcp', 'stdio'], disabled: false },
        },
      },
      null,
      2,
    ) + '\n',
  );

  const piPath = path.join(tmpHome, '.pi', 'agent', 'mcp.json');
  fs.mkdirSync(path.dirname(piPath), { recursive: true });
  fs.writeFileSync(
    piPath,
    JSON.stringify(
      {
        $schema: 'https://pi.dev/schemas/mcp.schema.json',
        mcpServers: {
          seep: { type: 'stdio', command: 'python3', args: ['seep.py'], exposure: 'codemode' },
        },
      },
      null,
      2,
    ) + '\n',
  );

  const codexPath = path.join(tmpHome, '.codex', 'config.toml');
  fs.mkdirSync(path.dirname(codexPath), { recursive: true });
  const initialCodexToml = [
    'model = "gpt-5.6"',
    'approval_policy = "never"',
    '',
    '[model_providers.custom]',
    'name = "OpenAI"',
    'base_url = "https://example.invalid/v1"',
    '',
    '[features]',
    'hooks = true',
    '',
    '[mcp_servers.other]',
    'url = "https://other.invalid/mcp"',
    'tool_timeout_sec = 45',
    '',
    '[projects."/workspace/ctf"]',
    'trust_level = "trusted"',
    '',
  ].join('\n');
  fs.writeFileSync(codexPath, initialCodexToml);

  const claudePath = path.join(tmpHome, '.claude.json');
  fs.writeFileSync(
    claudePath,
    JSON.stringify(
      {
        numStartups: 42,
        mcpServers: {
          existingTool: { type: 'stdio', command: 'echo', args: ['ok'] },
        },
      },
      null,
      2,
    ) + '\n',
  );

  // DSH: only profiles/web exists, NO ~/.dsh/skills directory pre-created! (tests unconditional mkdirSync!)
  const dshWebPatch = path.join(tmpHome, '.dsh', 'profiles', 'web', 'cordis.patch.yml');
  fs.mkdirSync(path.dirname(dshWebPatch), { recursive: true });
  fs.writeFileSync(dshWebPatch, '# dsh patch layer\n# top-level array\n[]\n');
  fs.mkdirSync(path.join(tmpHome, '.dsh', 'profiles', 'node_modules', '@deepseek-ai'), {
    recursive: true,
  });

  // DSHU: ~/.dsh-uncensored exists with NO profiles and NO skills yet -> must provision BOTH desktop & web + skills!
  fs.mkdirSync(path.join(tmpHome, '.dsh-uncensored'), { recursive: true });

  // Use localhost closed port so probe fails immediately (no network stall)
  const serverUrl = 'http://127.0.0.1:1';
  const token1 = 'asw_alice_secret_token_v1';

  // Dry-run first: must NOT modify any file or create ~/.agentswarm/config.json
  const dryCode = await runCli([
    'join',
    '--url',
    serverUrl,
    '--token',
    token1,
    '--member',
    'alice',
    '--home',
    tmpHome,
    '--dry-run',
  ]);
  assert.equal(dryCode, 0);
  assert.equal(fs.existsSync(path.join(tmpHome, '.agentswarm', 'config.json')), false);
  assert.equal(listBackups(codexPath).length, 0);
  assert.equal(fs.existsSync(path.join(tmpHome, '.dsh', 'skills')), false);
  assert.equal(fs.existsSync(path.join(tmpHome, '.dsh-uncensored', 'skills')), false);

  // Real join #1 (auto-detects all 6 harnesses in tmpHome)
  const code1 = await runCli([
    'join',
    '--url',
    `${serverUrl}/mcp/`, // also verifies trailing /mcp normalization!
    '--token',
    token1,
    '--member',
    'alice',
    '--project',
    'ctf2026',
    '--edge-secret',
    'gate_secret_xyz',
    '--home',
    tmpHome,
  ]);
  assert.equal(code1, 0);

  // Verify local CLI profile saved + 0600 permissions on Unix
  const cfgPath = path.join(tmpHome, '.agentswarm', 'config.json');
  assert.equal(fs.existsSync(cfgPath), true);
  if (process.platform !== 'win32') {
    const mode = fs.statSync(cfgPath).mode & 0o777;
    assert.equal(mode, 0o600);
  }
  const savedCfg = loadCliConfig(tmpHome);
  assert.equal(savedCfg.url, serverUrl);
  assert.equal(savedCfg.token, token1);
  assert.equal(savedCfg.member, 'alice');
  assert.equal(savedCfg.defaultProject, 'ctf2026');
  assert.equal(savedCfg.edgeSecret, 'gate_secret_xyz');
  assert.deepEqual(savedCfg.harnesses, [...ALL_HARNESSES]);

  const expectedHost = os.hostname();
  const expectedOs = process.platform;

  // 1) AGY check (+ static X-Swarm-* + X-Swarm-Gate headers)
  const agyJson = JSON.parse(fs.readFileSync(agyPath, 'utf8'));
  assert.ok(agyJson.mcpServers.ida, 'AGY existing server preserved');
  assert.deepEqual(agyJson.mcpServers.agentswarm, {
    url: `${serverUrl}/mcp`,
    headers: {
      Authorization: `Bearer ${token1}`,
      'X-Swarm-Harness': 'agy',
      'X-Swarm-Host': expectedHost,
      'X-Swarm-OS': expectedOs,
      'X-Swarm-Gate': 'gate_secret_xyz',
    },
  });
  assert.equal(listBackups(agyPath).length, 1);
  assert.equal(
    fs.existsSync(path.join(tmpHome, '.gemini', 'config', 'skills', 'agentswarm-solver', 'SKILL.md')),
    true,
  );

  // 2) Pi check (type:"http", enabled:true, exposure:"direct", timeout:90, description, X-Swarm-* headers)
  const piJson = JSON.parse(fs.readFileSync(piPath, 'utf8'));
  assert.ok(piJson.mcpServers.seep, 'Pi existing server preserved');
  assert.equal(piJson.mcpServers.agentswarm.type, 'http');
  assert.equal(piJson.mcpServers.agentswarm.enabled, true);
  assert.equal(piJson.mcpServers.agentswarm.exposure, 'direct');
  assert.equal(piJson.mcpServers.agentswarm.timeout, 90);
  assert.equal(piJson.mcpServers.agentswarm.description, PI_MCP_DESCRIPTION);
  assert.equal(piJson.mcpServers.agentswarm.url, `${serverUrl}/mcp`);
  assert.equal(piJson.mcpServers.agentswarm.headers.Authorization, `Bearer ${token1}`);
  assert.equal(piJson.mcpServers.agentswarm.headers['X-Swarm-Harness'], 'pi');
  assert.equal(piJson.mcpServers.agentswarm.headers['X-Swarm-Host'], expectedHost);
  assert.equal(piJson.mcpServers.agentswarm.headers['X-Swarm-OS'], expectedOs);
  assert.equal(piJson.mcpServers.agentswarm.headers['X-Swarm-Gate'], 'gate_secret_xyz');
  assert.equal(listBackups(piPath).length, 1);

  // 3) Codex TOML check (preserves all existing keys/sections + injects X-Swarm-* headers)
  const codexAfter1 = fs.readFileSync(codexPath, 'utf8');
  assert.match(codexAfter1, /model = "gpt-5\.6"/);
  assert.match(codexAfter1, /\[model_providers\.custom\]/);
  assert.match(codexAfter1, /\[mcp_servers\.other\]/);
  assert.match(codexAfter1, /\[projects\."\/workspace\/ctf"\]/);
  assert.match(codexAfter1, /\[mcp_servers\.agentswarm\]/);
  assert.match(codexAfter1, /url = "http:\/\/127\.0\.0\.1:1\/mcp"/);
  assert.match(codexAfter1, /tool_timeout_sec = 90/);
  assert.match(codexAfter1, /Authorization = "Bearer asw_alice_secret_token_v1"/);
  assert.match(codexAfter1, /"X-Swarm-Harness" = "codex"/);
  assert.match(codexAfter1, /"X-Swarm-OS" = /);
  assert.match(codexAfter1, /"X-Swarm-Gate" = "gate_secret_xyz"/);
  assert.equal(listBackups(codexPath).length, 1);

  // 4) Claude check (+ X-Swarm-* headers)
  const claudeJson = JSON.parse(fs.readFileSync(claudePath, 'utf8'));
  assert.equal(claudeJson.numStartups, 42);
  assert.ok(claudeJson.mcpServers.existingTool);
  assert.deepEqual(claudeJson.mcpServers.agentswarm, {
    type: 'http',
    url: `${serverUrl}/mcp`,
    headers: {
      Authorization: `Bearer ${token1}`,
      'X-Swarm-Harness': 'claude',
      'X-Swarm-Host': expectedHost,
      'X-Swarm-OS': expectedOs,
      'X-Swarm-Gate': 'gate_secret_xyz',
    },
  });
  assert.equal(listBackups(claudePath).length, 1);

  // 5) DSH check: CRITICAL Cordis `- insert:` + `serverName: agentswarm` + unconditional ~/.dsh/skills!
  const dshAfter1 = fs.readFileSync(dshWebPatch, 'utf8');
  assert.match(dshAfter1, /^- insert:\s*$/m, 'DSH must use Cordis - insert: wrapper');
  assert.match(dshAfter1, /^    - id: agentswarm-mcp\s*$/m, 'agentswarm-mcp nested under - insert:');
  assert.doesNotMatch(dshAfter1, /^- id: agentswarm-mcp/m, 'Must NOT emit bare top-level - id:');
  assert.match(dshAfter1, /serverName: agentswarm/, 'Must use config.serverName: agentswarm');
  assert.doesNotMatch(dshAfter1, /^\s+name: agentswarm\s*$/m, 'Must NOT use config.name: agentswarm');
  assert.match(dshAfter1, /@deepseek-ai\/dsh-mcp-client/);
  assert.match(dshAfter1, /transport: streamable-http/);
  assert.match(dshAfter1, /toolCallTimeoutMs: 90000/);
  assert.match(dshAfter1, /Authorization: "Bearer asw_alice_secret_token_v1"/);
  assert.match(dshAfter1, /X-Swarm-Harness: "dsh"/);
  assert.match(dshAfter1, /X-Swarm-Tier: "lottery"/);
  assert.match(dshAfter1, /X-Swarm-Gate: "gate_secret_xyz"/);
  assert.doesNotMatch(dshAfter1, /^\[\]\s*$/m, 'Empty [] array placeholder replaced');
  assert.equal(
    fs.existsSync(path.join(tmpHome, '.dsh', 'profiles', 'node_modules', 'cordis.patch.yml')),
    false,
  );
  // Unconditional skill creation on clean ~/.dsh (skills dir did NOT exist before join!)
  assert.equal(
    fs.existsSync(path.join(tmpHome, '.dsh', 'skills', 'agentswarm-solver', 'SKILL.md')),
    true,
    '~/.dsh/skills must be unconditionally created and populated',
  );

  // 6) DSHU check: `~/.dsh-uncensored` provisions BOTH desktop and web profiles + uncensored capability + skills!
  const dshuDesktopPatch = path.join(
    tmpHome,
    '.dsh-uncensored',
    'profiles',
    'desktop',
    'cordis.patch.yml',
  );
  const dshuWebPatch = path.join(
    tmpHome,
    '.dsh-uncensored',
    'profiles',
    'web',
    'cordis.patch.yml',
  );
  assert.equal(fs.existsSync(dshuDesktopPatch), true, 'dshu desktop profile patched');
  assert.equal(fs.existsSync(dshuWebPatch), true, 'dshu web profile patched');
  const dshuContent = fs.readFileSync(dshuDesktopPatch, 'utf8');
  assert.match(dshuContent, /^- insert:\s*$/m);
  assert.match(dshuContent, /serverName: agentswarm/);
  assert.match(dshuContent, /X-Swarm-Harness: "dshu"/);
  assert.match(dshuContent, /X-Swarm-Tier: "lottery"/);
  assert.match(dshuContent, /X-Swarm-Capabilities: "uncensored"/);
  assert.match(dshuContent, /X-Swarm-Gate: "gate_secret_xyz"/);
  assert.equal(
    fs.existsSync(path.join(tmpHome, '.dsh-uncensored', 'skills', 'agentswarm-solver', 'SKILL.md')),
    true,
    '~/.dsh-uncensored/skills must be unconditionally created and populated',
  );

  // Real join #2 with identical inputs -> 100% idempotent, NO duplicate sections, NO new .bak files
  const code2 = await runCli([
    'join',
    '--url',
    serverUrl,
    '--token',
    token1,
    '--member',
    'alice',
    '--edge-secret',
    'gate_secret_xyz',
    '--home',
    tmpHome,
  ]);
  assert.equal(code2, 0);
  assert.equal(fs.readFileSync(codexPath, 'utf8'), codexAfter1);
  assert.equal(fs.readFileSync(dshWebPatch, 'utf8'), dshAfter1);
  assert.equal(fs.readFileSync(dshuDesktopPatch, 'utf8'), dshuContent);
  assert.equal(listBackups(agyPath).length, 1);
  assert.equal(listBackups(piPath).length, 1);
  assert.equal(listBackups(codexPath).length, 1);
  assert.equal(listBackups(claudePath).length, 1);
  assert.equal(listBackups(dshWebPatch).length, 1);
  assert.equal(listBackups(dshuDesktopPatch).length, 0);

  // Real join #3 with rotated token + --pi-exposure deferred -> updates in-place cleanly
  const token2 = 'asw_alice_rotated_v2';
  const code3 = await runCli([
    'join',
    '--url',
    serverUrl,
    '--token',
    token2,
    '--member',
    'alice',
    '--pi-exposure',
    'deferred',
    '--home',
    tmpHome,
  ]);
  assert.equal(code3, 0);

  const piAfter3 = JSON.parse(fs.readFileSync(piPath, 'utf8'));
  assert.equal(piAfter3.mcpServers.agentswarm.exposure, 'deferred');

  const dshAfter3 = fs.readFileSync(dshWebPatch, 'utf8');
  assert.equal((dshAfter3.match(/id: agentswarm-mcp/g) ?? []).length, 1);
  assert.match(dshAfter3, /Bearer asw_alice_rotated_v2/);
  assert.equal(listBackups(dshWebPatch).length, 2);
});

test('join: respects PI_CODING_AGENT_DIR and DSH_HOME env overrides', (t) => {
  const tmpDir = makeTmpDir('agentswarm-env-override-');
  const tmpHome = path.join(tmpDir, 'home');
  const customPiDir = path.join(tmpDir, 'custom-pi-agent');
  const customDshuDir = path.join(tmpDir, 'custom-dsh-uncensored');
  fs.mkdirSync(tmpHome, { recursive: true });
  fs.mkdirSync(customPiDir, { recursive: true });
  fs.mkdirSync(path.join(customDshuDir, 'profiles', 'desktop'), { recursive: true });
  fs.mkdirSync(path.join(customDshuDir, 'profiles', 'web'), { recursive: true });

  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const env: NodeJS.ProcessEnv = {
    PI_CODING_AGENT_DIR: customPiDir,
    DSH_HOME: customDshuDir,
  };

  const { selected } = patchHarnesses({
    url: 'http://127.0.0.1:8765',
    token: 'asw_env_tok',
    homeDir: tmpHome,
    harnesses: 'auto',
    env,
  });

  assert.deepEqual(selected.sort(), ['dshu', 'pi']);
  assert.equal(fs.existsSync(path.join(customPiDir, 'mcp.json')), true);
  assert.equal(
    fs.existsSync(path.join(customPiDir, 'skills', 'agentswarm-solver', 'SKILL.md')),
    true,
  );
  assert.equal(
    fs.existsSync(path.join(customDshuDir, 'profiles', 'desktop', 'cordis.patch.yml')),
    true,
  );
  assert.equal(
    fs.existsSync(path.join(customDshuDir, 'profiles', 'web', 'cordis.patch.yml')),
    true,
  );
  assert.equal(
    fs.existsSync(path.join(customDshuDir, 'skills', 'agentswarm-solver', 'SKILL.md')),
    true,
  );
});

test('join + httpClient: TOFU X-Swarm-Server-FP pinning, mismatch abort, and --trust-new-server', async (t) => {
  const tmpHome = makeTmpDir('agentswarm-tofu-home-');
  let activeFp = '11112222333344445555666677778888';

  const server = http.createServer((req, res) => {
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    res.setHeader('X-Swarm-Server-FP', activeFp);

    if (parsedUrl.pathname === '/api/v1/auth/me') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ member: { id: 'mem_1', name: 'alice' }, serverFingerprint: activeFp }));
      return;
    }
    if (parsedUrl.pathname === '/api/v1/projects') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          projects: [{ id: 'prj_1', slug: 'default', name: 'Default', packId: 'ctf', isDefault: true }],
        }),
      );
      return;
    }
    if (parsedUrl.pathname === '/api/v1/projects/prj_1/warboard') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ rendered: '=== WAR BOARD ===' }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const url = `http://127.0.0.1:${addr.port}`;

  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  // 1) First join pins X-Swarm-Server-FP automatically
  const joinCode = await runCli([
    'join',
    '--url',
    url,
    '--token',
    'asw_tofu_tok',
    '--member',
    'alice',
    '--harnesses',
    'agy',
    '--home',
    tmpHome,
  ]);
  assert.equal(joinCode, 0);
  assert.equal(loadCliConfig(tmpHome).serverFingerprint, activeFp);

  // 2) Normal status works while fingerprint matches
  assert.equal(await runCli(['status', '--home', tmpHome]), 0);

  // 3) Simulate MITM / server identity change -> status & join MUST abort with non-zero exit code!
  activeFp = 'deadbeefcafebabe0000111122223333';
  assert.equal(await runCli(['status', '--home', tmpHome]), 1);
  assert.equal(
    await runCli([
      'join',
      '--url',
      url,
      '--token',
      'asw_tofu_tok',
      '--member',
      'alice',
      '--harnesses',
      'agy',
      '--home',
      tmpHome,
    ]),
    1,
  );
  // Original pin remains intact until explicitly overridden
  assert.equal(loadCliConfig(tmpHome).serverFingerprint, '11112222333344445555666677778888');

  // 4) Escape hatch: --trust-new-server allows status AND re-pins on join
  assert.equal(await runCli(['status', '--trust-new-server', '--home', tmpHome]), 0);
  assert.equal(
    await runCli([
      'join',
      '--url',
      url,
      '--token',
      'asw_tofu_tok',
      '--member',
      'alice',
      '--harnesses',
      'agy',
      '--trust-new-server',
      '--home',
      tmpHome,
    ]),
    0,
  );
  assert.equal(loadCliConfig(tmpHome).serverFingerprint, activeFp);
  assert.equal(await runCli(['status', '--home', tmpHome]), 0);
});

test('pure patchers: legacy v1 DSH YAML upgrade, codex subtable replacement, and NO_PROXY detection', () => {
  const tomlWithSubtable = [
    '[features]',
    'hooks = true',
    '',
    '[mcp_servers.agentswarm]',
    'url = "http://old/mcp"',
    '',
    '[mcp_servers.agentswarm.http_headers]',
    'Authorization = "Bearer old"',
    '',
    '[tui]',
    'enabled = true',
    '',
  ].join('\n');

  const patchedToml = patchCodexToml(tomlWithSubtable, 'http://new:8765/mcp', 'tok_new');
  assert.equal((patchedToml.match(/\[mcp_servers\.agentswarm\]/g) ?? []).length, 1);
  assert.doesNotMatch(patchedToml, /\[mcp_servers\.agentswarm\.http_headers\]/);
  assert.match(patchedToml, /\[features\]\nhooks = true/);
  assert.match(patchedToml, /\[tui\]\nenabled = true/);
  assert.match(patchedToml, /Bearer tok_new/);
  assert.match(patchedToml, /"X-Swarm-Harness" = "codex"/);

  // Legacy unmarked bare `- id: agentswarm-mcp` must be cleanly upgraded to `- insert:` + `serverName: agentswarm`
  const legacyYaml = [
    '- id: custom-plugin',
    '  name: "@example/plugin"',
    '  config:',
    '    enabled: true',
    '- id: agentswarm-mcp',
    '  name: "@deepseek-ai/dsh-mcp-client"',
    '  config:',
    '    name: agentswarm',
    '    transport: streamable-http',
    '    url: "http://old/mcp"',
    '',
  ].join('\n');

  const upgraded = patchDshCordisYaml(legacyYaml, 'http://new:8765/mcp', 'tok_new');
  assert.match(upgraded, /- id: custom-plugin/);
  assert.match(upgraded, /^- insert:\s*$/m);
  assert.match(upgraded, /serverName: agentswarm/);
  assert.doesNotMatch(upgraded, /^- id: agentswarm-mcp/m);
  assert.equal((upgraded.match(/id: agentswarm-mcp/g) ?? []).length, 1);
  assert.equal(
    patchDshCordisYaml(upgraded, 'http://new:8765/mcp', 'tok_new'),
    upgraded,
    'patchDshCordisYaml must be idempotent',
  );

  const proxyWarn = detectProxyEnv({ HTTP_PROXY: 'http://127.0.0.1:7890', NO_PROXY: 'localhost' });
  assert.equal(proxyWarn.hasProxy, true);
  assert.equal(proxyWarn.missingNoProxy, true);
});
