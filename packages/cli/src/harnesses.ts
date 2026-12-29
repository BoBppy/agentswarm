import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type HarnessName = 'agy' | 'dsh' | 'dshu' | 'pi' | 'codex' | 'claude';
export type PiExposure = 'direct' | 'deferred';

export const ALL_HARNESSES: readonly HarnessName[] = [
  'agy',
  'dsh',
  'dshu',
  'pi',
  'codex',
  'claude',
];

export const PI_MCP_DESCRIPTION =
  'AgentSwarm team sync (call work_sync first on any challenge)';

export interface PatchFileResult {
  filePath: string;
  action: 'created' | 'patched' | 'unchanged' | 'would-create' | 'would-patch';
  backupPath?: string;
}

export interface HarnessPatchResult {
  harness: HarnessName;
  files: PatchFileResult[];
  skillsTargetDirs: string[];
  skillsInstalled: string[];
  notes: string[];
}

export interface SwarmHeaderOptions {
  host?: string;
  osPlatform?: string;
  tier?: string;
  capabilities?: readonly string[];
  edgeSecret?: string;
}

export interface JoinHarnessOptions {
  url: string;
  token: string;
  homeDir: string;
  harnesses?: HarnessName[] | 'auto' | 'all';
  dryRun?: boolean;
  noSkills?: boolean;
  skillsSourceDir?: string;
  piExposure?: PiExposure;
  tier?: string;
  capabilities?: readonly string[];
  edgeSecret?: string;
  host?: string;
  osPlatform?: string;
  env?: NodeJS.ProcessEnv;
}

export function isHarnessName(value: string): value is HarnessName {
  return (ALL_HARNESSES as readonly string[]).includes(value);
}

export function parseHarnessesOption(raw?: string): HarnessName[] | 'auto' | 'all' {
  if (!raw || raw.trim() === '' || raw.trim().toLowerCase() === 'auto') {
    return 'auto';
  }
  const lowered = raw.trim().toLowerCase();
  if (lowered === 'all') {
    return 'all';
  }
  const parts = lowered
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const unique: HarnessName[] = [];
  for (const p of parts) {
    if (!isHarnessName(p)) {
      throw new Error(
        `Unknown harness "${p}". Supported harnesses: ${ALL_HARNESSES.join(', ')}, all`,
      );
    }
    if (!unique.includes(p)) unique.push(p);
  }
  return unique;
}

export function parsePiExposureOption(raw?: string): PiExposure {
  if (!raw || raw.trim() === '') return 'direct';
  const lowered = raw.trim().toLowerCase();
  if (lowered === 'direct' || lowered === 'deferred') {
    return lowered;
  }
  throw new Error(`Invalid --pi-exposure "${raw}". Must be "direct" or "deferred".`);
}

function expandHomePath(rawPath: string, homeDir: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return homeDir;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

function looksLikeDshuPath(rawPath: string): boolean {
  return /(?:^|[\\/._-])(dshu|uncensored)(?:$|[\\/._-])/i.test(rawPath);
}

export function resolvePiAgentDir(
  homeDir: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = env['PI_CODING_AGENT_DIR']?.trim();
  if (override) {
    return expandHomePath(override, homeDir);
  }
  return path.join(homeDir, '.pi', 'agent');
}

export function resolveDshBaseDir(
  harness: 'dsh' | 'dshu',
  homeDir: string,
  env: NodeJS.ProcessEnv = process.env,
  opts?: { bothSelected?: boolean },
): string {
  const dshHomeEnv = env['DSH_HOME']?.trim();
  const dshuHomeEnv = env['DSHU_HOME']?.trim();

  if (harness === 'dshu') {
    if (dshuHomeEnv) {
      return expandHomePath(dshuHomeEnv, homeDir);
    }
    if (dshHomeEnv && (looksLikeDshuPath(dshHomeEnv) || !opts?.bothSelected)) {
      return expandHomePath(dshHomeEnv, homeDir);
    }
    return path.join(homeDir, '.dsh-uncensored');
  }

  if (dshHomeEnv && !looksLikeDshuPath(dshHomeEnv)) {
    return expandHomePath(dshHomeEnv, homeDir);
  }
  return path.join(homeDir, '.dsh');
}

/**
 * Builds static HTTP headers injected once at join time so agents never burn
 * per-turn MCP tool schema tokens passing static harness/host/OS/capability identity.
 */
export function buildSwarmHeaders(
  harness: HarnessName,
  token: string,
  opts: SwarmHeaderOptions = {},
): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    'X-Swarm-Harness': harness,
    'X-Swarm-Host': opts.host?.trim() || os.hostname(),
    'X-Swarm-OS': opts.osPlatform?.trim() || process.platform,
  };

  const tier =
    opts.tier?.trim() || (harness === 'dsh' || harness === 'dshu' ? 'lottery' : undefined);
  if (tier) {
    headers['X-Swarm-Tier'] = tier;
  }

  const caps: string[] = [];
  const addCap = (raw: string) => {
    const cleaned = raw.trim().toLowerCase();
    if (cleaned && !caps.includes(cleaned)) {
      caps.push(cleaned);
    }
  };
  for (const c of opts.capabilities ?? []) {
    addCap(c);
  }
  if (harness === 'dshu') {
    addCap('uncensored');
  }
  if (caps.length > 0) {
    headers['X-Swarm-Capabilities'] = caps.join(',');
  }
  if (opts.edgeSecret?.trim()) {
    headers['X-Swarm-Gate'] = opts.edgeSecret.trim();
  }

  return headers;
}

/**
 * Resolves the bundled AgentSwarm `skills/` directory containing `agentswarm-*` skill packs.
 */
export function resolveBundledSkillsDir(override?: string): string | null {
  if (override && override.trim().length > 0) {
    const abs = path.resolve(override.trim());
    return fs.existsSync(abs) ? abs : null;
  }

  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '../../../skills'),
    path.resolve(here, '../../../../skills'),
    path.resolve(here, '../../skills'),
    path.resolve(process.cwd(), 'skills'),
  ];

  for (const dir of candidates) {
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
      const entries = fs.readdirSync(dir);
      if (entries.some((e) => e.startsWith('agentswarm-'))) {
        return dir;
      }
    }
  }
  return null;
}

export function listBundledSkills(skillsSourceDir: string): string[] {
  if (!fs.existsSync(skillsSourceDir)) return [];
  const entries = fs.readdirSync(skillsSourceDir, { withFileTypes: true });
  return entries
    .filter(
      (e) =>
        e.isDirectory() &&
        e.name.startsWith('agentswarm-') &&
        fs.existsSync(path.join(skillsSourceDir, e.name, 'SKILL.md')),
    )
    .map((e) => e.name)
    .sort();
}

function copyDirRecursive(srcDir: string, dstDir: string): void {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, dstPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

export function installSkillsToDir(
  skillsSourceDir: string | null,
  targetSkillsDir: string,
  dryRun: boolean,
): string[] {
  if (!skillsSourceDir) return [];
  const names = listBundledSkills(skillsSourceDir);
  if (names.length === 0) return [];
  if (!dryRun) {
    fs.mkdirSync(targetSkillsDir, { recursive: true });
    for (const name of names) {
      copyDirRecursive(path.join(skillsSourceDir, name), path.join(targetSkillsDir, name));
    }
  }
  return names;
}

export function createTimestampedBackup(filePath: string): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  let candidate = `${filePath}.${stamp}.bak`;
  let counter = 1;
  while (fs.existsSync(candidate)) {
    candidate = `${filePath}.${stamp}.${counter}.bak`;
    counter++;
  }
  fs.copyFileSync(filePath, candidate);
  return candidate;
}

function writePatchedFile(
  filePath: string,
  nextContent: string,
  dryRun: boolean,
): PatchFileResult {
  const exists = fs.existsSync(filePath);
  if (exists) {
    const prevContent = fs.readFileSync(filePath, 'utf8');
    if (prevContent === nextContent) {
      return { filePath, action: 'unchanged' };
    }
    if (dryRun) {
      return { filePath, action: 'would-patch' };
    }
    const backupPath = createTimestampedBackup(filePath);
    fs.writeFileSync(filePath, nextContent, 'utf8');
    return { filePath, action: 'patched', backupPath };
  }

  if (dryRun) {
    return { filePath, action: 'would-create' };
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, nextContent, 'utf8');
  return { filePath, action: 'created' };
}

function escapeTomlString(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
}

function escapeYamlString(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
}

function formatTomlInlineKey(key: string): string {
  return /^[A-Za-z0-9_]+$/.test(key) ? key : `"${escapeTomlString(key)}"`;
}

/**
 * Pure, idempotent TOML section patcher for Codex `~/.codex/config.toml`.
 * Inserts or updates `[mcp_servers.agentswarm]` without clobbering any other TOML sections or keys.
 */
export function patchCodexToml(
  existing: string,
  mcpUrl: string,
  token: string,
  headers?: Record<string, string>,
): string {
  const effectiveHeaders = headers ?? buildSwarmHeaders('codex', token);
  const inlineHeaders = Object.entries(effectiveHeaders)
    .map(([k, v]) => `${formatTomlInlineKey(k)} = "${escapeTomlString(v)}"`)
    .join(', ');

  const blockLines = [
    '[mcp_servers.agentswarm]',
    `url = "${escapeTomlString(mcpUrl)}"`,
    'tool_timeout_sec = 90',
    `http_headers = { ${inlineHeaders} }`,
  ];

  const normalized = existing.replace(/\r\n/g, '\n');
  if (normalized.trim().length === 0) {
    return `${blockLines.join('\n')}\n`;
  }

  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  const isTargetHeader = (headerRaw: string): boolean => {
    const cleaned = headerRaw.trim().replace(/^"(.*)"$/, '$1');
    return (
      cleaned === 'mcp_servers.agentswarm' ||
      cleaned === 'mcp_servers."agentswarm"' ||
      cleaned.startsWith('mcp_servers.agentswarm.') ||
      cleaned.startsWith('mcp_servers."agentswarm".')
    );
  };

  const out: string[] = [];
  let skipping = false;
  let inserted = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const arrayHeaderMatch = /^\s*\[\[([^\[\]]+)\]\]\s*(?:#.*)?$/.exec(line);
    const tableHeaderMatch = !arrayHeaderMatch
      ? /^\s*\[([^\[\]]+)\]\s*(?:#.*)?$/.exec(line)
      : null;

    if (tableHeaderMatch) {
      const headerName = tableHeaderMatch[1]!;
      if (isTargetHeader(headerName)) {
        if (!inserted) {
          if (out.length > 0 && out[out.length - 1]!.trim() !== '') {
            out.push('');
          }
          out.push(...blockLines);
          inserted = true;
        }
        skipping = true;
        continue;
      } else if (skipping) {
        if (out.length > 0 && out[out.length - 1]!.trim() !== '') {
          out.push('');
        }
        skipping = false;
      }
    } else if (arrayHeaderMatch && skipping) {
      if (out.length > 0 && out[out.length - 1]!.trim() !== '') {
        out.push('');
      }
      skipping = false;
    }

    if (!skipping) {
      out.push(line);
    }
  }

  if (!inserted) {
    while (out.length > 0 && out[out.length - 1]!.trim() === '') {
      out.pop();
    }
    if (out.length > 0) {
      out.push('');
    }
    out.push(...blockLines);
  }

  while (out.length > 0 && out[out.length - 1]!.trim() === '') {
    out.pop();
  }
  return `${out.join('\n')}\n`;
}

/**
 * Pure, idempotent YAML patcher for DeepSeek Harness (`dsh` / `dshu`) `cordis.patch.yml`.
 * Uses the real Cordis `- insert:` schema with `config.serverName: agentswarm`, handles
 * empty `[]` files, upgrades legacy bare `- id: agentswarm-mcp` blocks, and preserves
 * all other user YAML entries cleanly.
 */
export function patchDshCordisYaml(
  existing: string,
  mcpUrl: string,
  token: string,
  headers?: Record<string, string>,
): string {
  const effectiveHeaders = headers ?? buildSwarmHeaders('dsh', token);
  const beginMarker = '# agentswarm:begin';
  const endMarker = '# agentswarm:end';
  const headerLines = Object.entries(effectiveHeaders).map(
    ([k, v]) => `          ${k}: "${escapeYamlString(v)}"`,
  );

  const blockLines = [
    beginMarker,
    '- insert:',
    '    - id: agentswarm-mcp',
    '      name: "@deepseek-ai/dsh-mcp-client"',
    '      config:',
    '        serverName: agentswarm',
    '        transport: streamable-http',
    `        url: "${escapeYamlString(mcpUrl)}"`,
    '        toolCallTimeoutMs: 90000',
    '        headers:',
    ...headerLines,
    endMarker,
  ];
  const block = blockLines.join('\n');

  const normalized = existing.replace(/\r\n/g, '\n');
  if (normalized.trim().length === 0) {
    return `${block}\n`;
  }

  // Case 1: Managed marker block already exists -> replace in-place (also upgrades v1 blocks!)
  const markerRe = /# agentswarm:begin[\s\S]*?# agentswarm:end/;
  if (markerRe.test(normalized)) {
    const replaced = normalized.replace(markerRe, block);
    return replaced.endsWith('\n') ? replaced : `${replaced}\n`;
  }

  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  // Case 2: Unmarked top-level `- id: agentswarm-mcp` OR standalone `- insert:` for `agentswarm-mcp`
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^- id:\s*["']?agentswarm-mcp["']?\s*(?:#.*)?$/.test(line)) {
      let endIdx = i + 1;
      while (endIdx < lines.length && !/^-\s/.test(lines[endIdx]!)) {
        endIdx++;
      }
      const nextLines = [...lines.slice(0, i), ...blockLines, ...lines.slice(endIdx)];
      return `${nextLines.join('\n')}\n`;
    }

    if (/^- insert:\s*(?:#.*)?$/.test(line)) {
      let endIdx = i + 1;
      while (endIdx < lines.length && !/^-\s/.test(lines[endIdx]!)) {
        endIdx++;
      }
      const subItems: Array<{ start: number; id: string }> = [];
      for (let j = i + 1; j < endIdx; j++) {
        const m = /^\s+-\s+id:\s*["']?([^"'\s#]+)["']?\s*(?:#.*)?$/.exec(lines[j]!);
        if (m && m[1]) {
          subItems.push({ start: j, id: m[1] });
        }
      }
      if (subItems.length === 1 && subItems[0]!.id === 'agentswarm-mcp') {
        const nextLines = [...lines.slice(0, i), ...blockLines, ...lines.slice(endIdx)];
        return `${nextLines.join('\n')}\n`;
      }
    }
  }

  // Case 3: File is an empty YAML array `[]` (typically with leading header comments)
  const emptyArrayIdx = lines.findIndex((l) => /^\s*\[\s*\]\s*(?:#.*)?$/.test(l));
  if (emptyArrayIdx !== -1) {
    const nonCommentLines = lines.filter((l) => l.trim() !== '' && !l.trim().startsWith('#'));
    if (nonCommentLines.length === 1) {
      const nextLines = [
        ...lines.slice(0, emptyArrayIdx),
        ...blockLines,
        ...lines.slice(emptyArrayIdx + 1),
      ];
      return `${nextLines.join('\n')}\n`;
    }
  }

  // Case 4: Existing YAML entries -> append cleanly
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === '') {
    lines.pop();
  }
  lines.push(...blockLines);
  return `${lines.join('\n')}\n`;
}

function readJsonObject(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Cannot patch invalid JSON in ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Expected top-level JSON object in ${filePath}`);
  }
  return parsed as Record<string, unknown>;
}

function ensureMcpServersObject(root: Record<string, unknown>): Record<string, unknown> {
  const existing = root['mcpServers'];
  if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
    return { ...(existing as Record<string, unknown>) };
  }
  return {};
}

export function detectInstalledHarnesses(
  homeDir: string,
  env: NodeJS.ProcessEnv = process.env,
): HarnessName[] {
  const detected: HarnessName[] = [];

  if (fs.existsSync(path.join(homeDir, '.gemini'))) {
    detected.push('agy');
  }

  const dshDir = resolveDshBaseDir('dsh', homeDir, env, { bothSelected: true });
  if (fs.existsSync(dshDir)) {
    detected.push('dsh');
  }

  const dshuDir = resolveDshBaseDir('dshu', homeDir, env, { bothSelected: true });
  if (dshuDir !== dshDir && fs.existsSync(dshuDir)) {
    detected.push('dshu');
  }

  const piDir = resolvePiAgentDir(homeDir, env);
  if (fs.existsSync(path.join(homeDir, '.pi')) || fs.existsSync(piDir)) {
    detected.push('pi');
  }

  if (fs.existsSync(path.join(homeDir, '.codex'))) {
    detected.push('codex');
  }

  if (
    fs.existsSync(path.join(homeDir, '.claude')) ||
    fs.existsSync(path.join(homeDir, '.claude.json'))
  ) {
    detected.push('claude');
  }

  return detected;
}

function discoverDshProfiles(baseDir: string): string[] {
  const profilesRoot = path.join(baseDir, 'profiles');
  const found: string[] = [];
  if (fs.existsSync(profilesRoot) && fs.statSync(profilesRoot).isDirectory()) {
    for (const entry of fs.readdirSync(profilesRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const profileDir = path.join(profilesRoot, entry.name);
      if (
        entry.name === 'desktop' ||
        entry.name === 'web' ||
        fs.existsSync(path.join(profileDir, 'cordis.patch.yml')) ||
        fs.existsSync(path.join(profileDir, 'cordis.yml'))
      ) {
        found.push(entry.name);
      }
    }
  }
  if (found.length > 0) {
    return found.sort();
  }
  // Scan/provision both desktop (Electron app) and web (CLI/Web server) profiles by default
  return ['desktop', 'web'];
}

export function patchSingleHarness(
  harness: HarnessName,
  opts: {
    mcpUrl: string;
    token: string;
    homeDir: string;
    dryRun: boolean;
    noSkills: boolean;
    skillsSourceDir: string | null;
    piExposure?: PiExposure;
    tier?: string;
    capabilities?: readonly string[];
    edgeSecret?: string;
    host?: string;
    osPlatform?: string;
    env?: NodeJS.ProcessEnv;
    bothDshSelected?: boolean;
  },
): HarnessPatchResult {
  const { mcpUrl, token, homeDir, dryRun, noSkills, skillsSourceDir } = opts;
  const env = opts.env ?? process.env;
  const headers = buildSwarmHeaders(harness, token, {
    host: opts.host,
    osPlatform: opts.osPlatform,
    tier: opts.tier,
    capabilities: opts.capabilities,
    edgeSecret: opts.edgeSecret,
  });

  switch (harness) {
    case 'agy': {
      const configPath = path.join(homeDir, '.gemini', 'config', 'mcp_config.json');
      const root = readJsonObject(configPath);
      const mcpServers = ensureMcpServersObject(root);
      mcpServers['agentswarm'] = {
        url: mcpUrl,
        headers,
      };
      const next = `${JSON.stringify({ ...root, mcpServers }, null, 2)}\n`;
      const fileRes = writePatchedFile(configPath, next, dryRun);

      const skillsTarget = path.join(homeDir, '.gemini', 'config', 'skills');
      const installed = noSkills ? [] : installSkillsToDir(skillsSourceDir, skillsTarget, dryRun);
      return {
        harness,
        files: [fileRes],
        skillsTargetDirs: installed.length > 0 ? [skillsTarget] : [],
        skillsInstalled: installed,
        notes: [],
      };
    }

    case 'pi': {
      const piAgentDir = resolvePiAgentDir(homeDir, env);
      const configPath = path.join(piAgentDir, 'mcp.json');
      const existed = fs.existsSync(configPath);
      const root = readJsonObject(configPath);
      const mcpServers = ensureMcpServersObject(root);
      const exposure: PiExposure = opts.piExposure ?? 'direct';
      mcpServers['agentswarm'] = {
        type: 'http',
        url: mcpUrl,
        headers,
        enabled: true,
        exposure,
        timeout: 90,
        description: PI_MCP_DESCRIPTION,
      };
      const nextObj: Record<string, unknown> = existed
        ? { ...root, mcpServers }
        : {
            $schema: 'https://pi.dev/schemas/mcp.schema.json',
            ...root,
            mcpServers,
          };
      const next = `${JSON.stringify(nextObj, null, 2)}\n`;
      const fileRes = writePatchedFile(configPath, next, dryRun);

      const skillsTarget = path.join(piAgentDir, 'skills');
      const installed = noSkills ? [] : installSkillsToDir(skillsSourceDir, skillsTarget, dryRun);
      return {
        harness,
        files: [fileRes],
        skillsTargetDirs: installed.length > 0 ? [skillsTarget] : [],
        skillsInstalled: installed,
        notes: [
          `exposure="${exposure}" (5-tool lean MCP surface ~650 tok; override via --pi-exposure direct|deferred)`,
        ],
      };
    }

    case 'codex': {
      const configPath = path.join(homeDir, '.codex', 'config.toml');
      const prev = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
      const next = patchCodexToml(prev, mcpUrl, token, headers);
      const fileRes = writePatchedFile(configPath, next, dryRun);

      const skillsTarget = path.join(homeDir, '.codex', 'skills');
      const installed = noSkills ? [] : installSkillsToDir(skillsSourceDir, skillsTarget, dryRun);
      return {
        harness,
        files: [fileRes],
        skillsTargetDirs: installed.length > 0 ? [skillsTarget] : [],
        skillsInstalled: installed,
        notes: [],
      };
    }

    case 'claude': {
      const configPath = path.join(homeDir, '.claude.json');
      const root = readJsonObject(configPath);
      const mcpServers = ensureMcpServersObject(root);
      mcpServers['agentswarm'] = {
        type: 'http',
        url: mcpUrl,
        headers,
      };
      const next = `${JSON.stringify({ ...root, mcpServers }, null, 2)}\n`;
      const fileRes = writePatchedFile(configPath, next, dryRun);

      const skillsTarget = path.join(homeDir, '.claude', 'skills');
      const installed = noSkills ? [] : installSkillsToDir(skillsSourceDir, skillsTarget, dryRun);
      return {
        harness,
        files: [fileRes],
        skillsTargetDirs: installed.length > 0 ? [skillsTarget] : [],
        skillsInstalled: installed,
        notes: [],
      };
    }

    case 'dsh':
    case 'dshu': {
      const baseDir = resolveDshBaseDir(harness, homeDir, env, {
        bothSelected: opts.bothDshSelected,
      });
      const profiles = discoverDshProfiles(baseDir);
      const files: PatchFileResult[] = [];
      const skillsTargetDirs: string[] = [];
      let skillsInstalled: string[] = [];

      for (const profile of profiles) {
        const patchPath = path.join(baseDir, 'profiles', profile, 'cordis.patch.yml');
        const prev = fs.existsSync(patchPath) ? fs.readFileSync(patchPath, 'utf8') : '';
        const next = patchDshCordisYaml(prev, mcpUrl, token, headers);
        files.push(writePatchedFile(patchPath, next, dryRun));

        if (!noSkills) {
          const profileSkillDir = path.join(baseDir, 'profiles', profile, 'skills');
          if (fs.existsSync(profileSkillDir) && fs.statSync(profileSkillDir).isDirectory()) {
            const copied = installSkillsToDir(skillsSourceDir, profileSkillDir, dryRun);
            if (copied.length > 0) {
              skillsTargetDirs.push(profileSkillDir);
              skillsInstalled = copied;
            }
          }
        }
      }

      if (!noSkills) {
        // Unconditionally create & populate `<baseDir>/skills` even on clean installs
        const globalSkillDir = path.join(baseDir, 'skills');
        const copied = installSkillsToDir(skillsSourceDir, globalSkillDir, dryRun);
        if (copied.length > 0) {
          skillsTargetDirs.push(globalSkillDir);
          skillsInstalled = copied;
        }
      }

      const notes = [`home: ${baseDir}`, `patched profile(s): ${profiles.join(', ')}`];
      if (harness === 'dshu') {
        notes.push('capabilities="uncensored" header injected for filter-handoff routing');
      }

      return {
        harness,
        files,
        skillsTargetDirs,
        skillsInstalled,
        notes,
      };
    }
  }
}

export function patchHarnesses(opts: JoinHarnessOptions): {
  selected: HarnessName[];
  results: HarnessPatchResult[];
  skillsSourceDir: string | null;
} {
  const mcpUrl = `${opts.url.replace(/\/+$/, '')}/mcp`;
  const dryRun = Boolean(opts.dryRun);
  const noSkills = Boolean(opts.noSkills);
  const env = opts.env ?? process.env;
  const skillsSourceDir = noSkills ? null : resolveBundledSkillsDir(opts.skillsSourceDir);

  let selected: HarnessName[];
  if (opts.harnesses === 'all') {
    selected = [...ALL_HARNESSES];
  } else if (Array.isArray(opts.harnesses)) {
    selected = opts.harnesses;
  } else {
    selected = detectInstalledHarnesses(opts.homeDir, env);
  }

  const bothDshSelected = selected.includes('dsh') && selected.includes('dshu');

  const results = selected.map((harness) =>
    patchSingleHarness(harness, {
      mcpUrl,
      token: opts.token,
      homeDir: opts.homeDir,
      dryRun,
      noSkills,
      skillsSourceDir,
      piExposure: opts.piExposure,
      tier: opts.tier,
      capabilities: opts.capabilities,
      edgeSecret: opts.edgeSecret,
      host: opts.host,
      osPlatform: opts.osPlatform,
      env,
      bothDshSelected,
    }),
  );

  return { selected, results, skillsSourceDir };
}

export function getLanIpv4Addresses(): string[] {
  const nets = os.networkInterfaces();
  const addrs: string[] = [];
  for (const entries of Object.values(nets)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family === 'IPv4' && !info.internal && info.address) {
        if (!addrs.includes(info.address)) {
          addrs.push(info.address);
        }
      }
    }
  }
  // Prefer private LAN / Tailscale ranges first
  const score = (ip: string): number => {
    if (ip.startsWith('192.168.')) return 0;
    if (ip.startsWith('10.')) return 1;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return 2;
    if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) return 3;
    return 4;
  };
  return addrs.sort((a, b) => score(a) - score(b) || a.localeCompare(b));
}
