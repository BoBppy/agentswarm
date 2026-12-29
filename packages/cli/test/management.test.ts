import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadCliConfig, runCli, saveCliConfig } from '../src/index.js';

test('management commands: token, project, status, and kb export-skills work via saved profile', async (t) => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agentswarm-mgmt-home-'));
  const kbOutDir = path.join(tmpHome, 'exported-skills');

  const members: Array<Record<string, unknown>> = [
    {
      id: 'mem_admin',
      name: 'captain',
      displayName: 'Captain',
      role: 'admin',
      tokenPrefix: 'asw_cap...',
      revokedAt: null,
      createdAt: '2026-12-29T00:00:00Z',
    },
  ];
  const projects: Array<Record<string, unknown>> = [
    {
      id: 'prj_default',
      slug: 'default',
      name: 'Default CTF',
      packId: 'pack-ctf',
      isDefault: true,
    },
  ];
  const dynamicAllowlist = new Set<string>(['127.0.0.1/32']);

  const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    assert.equal(req.headers.authorization, 'Bearer asw_saved_token');

    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};

    if (req.method === 'GET' && parsedUrl.pathname === '/api/v1/members') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ members }));
      return;
    }

    if (req.method === 'POST' && parsedUrl.pathname === '/api/v1/members') {
      const m = {
        id: 'mem_bob',
        name: body['name'],
        displayName: body['displayName'] ?? body['name'],
        role: body['role'] ?? 'member',
        tokenPrefix: 'asw_bob...',
        revokedAt: null,
        createdAt: '2026-12-29T01:00:00Z',
      };
      members.push(m);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ member: m, token: 'asw_bob_issued_secret' }));
      return;
    }

    const delMember = /^\/api\/v1\/members\/([^/]+)$/.exec(parsedUrl.pathname);
    if (req.method === 'DELETE' && delMember) {
      const target = members.find((m) => m['id'] === delMember[1]);
      if (target) target['revokedAt'] = '2026-12-29T02:00:00Z';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === 'GET' && parsedUrl.pathname === '/api/v1/projects') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ projects }));
      return;
    }

    if (req.method === 'POST' && parsedUrl.pathname === '/api/v1/projects') {
      const p = {
        id: `prj_${String(body['slug'])}`,
        slug: body['slug'],
        name: body['name'],
        packId: body['packId'],
        isDefault: Boolean(body['isDefault']),
      };
      projects.push(p);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ project: p }));
      return;
    }

    const warboardMatch = /^\/api\/v1\/projects\/([^/]+)\/warboard$/.exec(parsedUrl.pathname);
    if (req.method === 'GET' && warboardMatch) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          rendered: `=== WAR BOARD: CTF (${warboardMatch[1]}) [pack=pack-ctf] ===\nItems: 2 total`,
        }),
      );
      return;
    }

    if (req.method === 'GET' && parsedUrl.pathname === '/api/v1/kb/export-skills') {
      res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
      res.end('---\nname: agentswarm-team-skills\n---\n\n# Team Skills\n- Always verify repro!\n');
      return;
    }

    if (req.method === 'GET' && parsedUrl.pathname === '/api/v1/security/allowlist') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          enabled: true,
          staticCidrs: ['127.0.0.1/32'],
          dynamicCidrs: [...dynamicAllowlist].filter((c) => c !== '127.0.0.1/32'),
          effectiveCidrs: [...dynamicAllowlist],
        }),
      );
      return;
    }

    if (req.method === 'POST' && parsedUrl.pathname === '/api/v1/security/allowlist') {
      const cidr = String(body['cidr'] ?? '');
      if (body['action'] === 'ADD') dynamicAllowlist.add(cidr);
      if (body['action'] === 'REMOVE') dynamicAllowlist.delete(cidr);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          action: body['action'],
          cidr,
          enabled: true,
          staticCidrs: ['127.0.0.1/32'],
          dynamicCidrs: [...dynamicAllowlist].filter((c) => c !== '127.0.0.1/32'),
          effectiveCidrs: [...dynamicAllowlist],
        }),
      );
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  // Save profile once -> all subsequent management commands need ZERO --url / --token flags!
  saveCliConfig({ url: baseUrl, token: 'asw_saved_token', member: 'captain' }, tmpHome);

  assert.equal(await runCli(['token', 'create', '--name', 'bob', '--role', 'member', '--home', tmpHome]), 0);
  assert.equal(await runCli(['token', 'list', '--home', tmpHome]), 0);
  assert.equal(await runCli(['token', 'revoke', 'mem_bob', '--home', tmpHome]), 0);
  assert.equal(members.find((m) => m['id'] === 'mem_bob')?.['revokedAt'] !== null, true);

  assert.equal(
    await runCli([
      'project',
      'create',
      '--slug',
      'ctf2027',
      '--name',
      'CTF 2027',
      '--pack',
      'ctf',
      '--home',
      tmpHome,
    ]),
    0,
  );
  assert.equal(await runCli(['project', 'list', '--home', tmpHome]), 0);
  assert.equal(await runCli(['project', 'use', 'ctf2027', '--home', tmpHome]), 0);
  assert.equal(loadCliConfig(tmpHome).defaultProject, 'ctf2027');

  assert.equal(await runCli(['status', '--home', tmpHome]), 0);

  assert.equal(await runCli(['kb', 'export-skills', '--out', kbOutDir, '--home', tmpHome]), 0);
  const exportedSkillPath = path.join(kbOutDir, 'agentswarm-team-skills', 'SKILL.md');
  assert.equal(fs.existsSync(exportedSkillPath), true);
  assert.match(fs.readFileSync(exportedSkillPath, 'utf8'), /Always verify repro!/);

  // Runtime dynamic IP/CIDR allowlist commands (verify exact real server staticCidrs/dynamicCidrs/effectiveCidrs parsing)
  const logged: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => {
    logged.push(args.map(String).join(' '));
  };
  try {
    assert.equal(await runCli(['allowlist', 'add', '203.0.113.9/32', '--home', tmpHome]), 0);
    assert.equal(dynamicAllowlist.has('203.0.113.9/32'), true);
    assert.equal(await runCli(['allowlist', 'list', '--home', tmpHome]), 0);
    assert.equal(await runCli(['allowlist', 'remove', '203.0.113.9/32', '--home', tmpHome]), 0);
    assert.equal(dynamicAllowlist.has('203.0.113.9/32'), false);
  } finally {
    console.log = origLog;
  }
  const allowlistOut = logged.join('\n');
  assert.match(allowlistOut, /Added "203\.0\.113\.9\/32" in runtime allowlist \(2 total active\)/);
  assert.match(allowlistOut, /Active IP\/CIDR Allowlist \(2 entries\)/);
  assert.match(allowlistOut, /127\.0\.0\.1\/32 \[env\]/);
  assert.match(allowlistOut, /203\.0\.113\.9\/32 \[runtime\]/);
  assert.match(allowlistOut, /Removed "203\.0\.113\.9\/32" in runtime allowlist \(1 total active\)/);
});
