import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { CliUsageError } from './args.js';

export const NO_PROXY_RECOMMENDED =
  'localhost,127.0.0.1,192.168.0.0/16,10.0.0.0/8,100.64.0.0/10,.local,.ts.net';

export interface CliConfig {
  url?: string;
  token?: string;
  member?: string;
  defaultProject?: string;
  harnesses?: string[];
  serverFingerprint?: string;
  edgeSecret?: string;
  updatedAt?: string;
}

export interface ServerProfileConfig {
  host?: string;
  port?: number;
  dataDir?: string;
  defaultProject?: string;
  defaultPack?: string;
  publicUrl?: string;
  trustProxy?: boolean;
  allowIps?: string[];
  edgeSecret?: string;
  maxUploadMb?: number;
  updatedAt?: string;
}

export interface ServerConfigPathOptions {
  configPath?: string;
  home?: string;
}

export interface ResolvedConnection {
  url: string;
  token: string;
  member?: string;
  project?: string;
  serverFingerprint?: string;
  edgeSecret?: string;
  trustNewServer?: boolean;
  configPath: string;
}

export function resolveHomeDir(homeOverride?: string): string {
  if (homeOverride && homeOverride.trim().length > 0) {
    return path.resolve(homeOverride.trim());
  }
  return os.homedir();
}

export function getConfigPath(homeOverride?: string): string {
  return path.join(resolveHomeDir(homeOverride), '.agentswarm', 'config.json');
}

export function getServerConfigPath(opts: ServerConfigPathOptions = {}): string {
  if (opts.configPath && opts.configPath.trim().length > 0) {
    return path.resolve(opts.configPath.trim());
  }
  return path.join(resolveHomeDir(opts.home), '.agentswarm', 'server.json');
}

function writeJsonFileAtomic0600(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch {
      // ignore chmod errors on restricted filesystems
    }
  }
  fs.renameSync(tmpPath, filePath);
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // ignore chmod errors on restricted filesystems
    }
  }
}

export function loadServerConfig(opts: ServerConfigPathOptions = {}): ServerProfileConfig {
  const filePath = getServerConfigPath(opts);
  if (!fs.existsSync(filePath)) return {};
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    return parsed as ServerProfileConfig;
  } catch {
    return {};
  }
}

export function saveServerConfig(
  config: ServerProfileConfig,
  opts: ServerConfigPathOptions = {},
): string {
  const filePath = getServerConfigPath(opts);
  const toWrite: ServerProfileConfig = {
    ...(config.host !== undefined ? { host: config.host } : {}),
    ...(config.port !== undefined ? { port: config.port } : {}),
    ...(config.dataDir !== undefined ? { dataDir: config.dataDir } : {}),
    ...(config.defaultProject !== undefined ? { defaultProject: config.defaultProject } : {}),
    ...(config.defaultPack !== undefined ? { defaultPack: config.defaultPack } : {}),
    ...(config.publicUrl !== undefined ? { publicUrl: config.publicUrl } : {}),
    ...(config.trustProxy !== undefined ? { trustProxy: config.trustProxy } : {}),
    ...(config.allowIps !== undefined ? { allowIps: [...config.allowIps] } : {}),
    ...(config.edgeSecret !== undefined ? { edgeSecret: config.edgeSecret } : {}),
    ...(config.maxUploadMb !== undefined ? { maxUploadMb: config.maxUploadMb } : {}),
    updatedAt: new Date().toISOString(),
  };
  writeJsonFileAtomic0600(filePath, toWrite);
  return filePath;
}

export function resetServerConfig(opts: ServerConfigPathOptions = {}): {
  path: string;
  removed: boolean;
} {
  const filePath = getServerConfigPath(opts);
  const existed = fs.existsSync(filePath);
  if (existed) {
    fs.rmSync(filePath, { force: true });
  }
  return { path: filePath, removed: existed };
}

export function normalizeBaseUrl(rawUrl: string): string {
  let u = rawUrl.trim();
  while (u.endsWith('/')) {
    u = u.slice(0, -1);
  }
  if (u.endsWith('/mcp')) {
    u = u.slice(0, -4);
  }
  while (u.endsWith('/')) {
    u = u.slice(0, -1);
  }
  let parsed: URL;
  try {
    parsed = new URL(u);
  } catch {
    throw new CliUsageError(`Invalid server URL: "${rawUrl}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CliUsageError(`Server URL must use http:// or https:// (got "${parsed.protocol}")`);
  }
  return u;
}

export function loadCliConfig(homeOverride?: string): CliConfig {
  const filePath = getConfigPath(homeOverride);
  if (!fs.existsSync(filePath)) return {};
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    return parsed as CliConfig;
  } catch {
    return {};
  }
}

export function saveCliConfig(config: CliConfig, homeOverride?: string): string {
  const filePath = getConfigPath(homeOverride);
  const merged: CliConfig = {
    ...loadCliConfig(homeOverride),
    ...config,
    updatedAt: new Date().toISOString(),
  };
  writeJsonFileAtomic0600(filePath, merged);
  return filePath;
}

export function resolveConnection(opts: {
  url?: string;
  token?: string;
  project?: string;
  member?: string;
  edgeSecret?: string;
  trustNewServer?: boolean;
  home?: string;
  env?: NodeJS.ProcessEnv;
  requireToken?: boolean;
}): ResolvedConnection {
  const env = opts.env ?? process.env;
  const saved = loadCliConfig(opts.home);
  const configPath = getConfigPath(opts.home);

  const rawUrl = opts.url || env['AGENTSWARM_URL'] || saved.url;
  if (!rawUrl) {
    throw new CliUsageError(
      `No AgentSwarm server URL configured. Pass --url <URL>, set AGENTSWARM_URL, or run "agentswarm join" first.`,
    );
  }
  const url = normalizeBaseUrl(rawUrl);

  const token = opts.token || env['AGENTSWARM_TOKEN'] || saved.token || '';
  if (opts.requireToken !== false && !token) {
    throw new CliUsageError(
      `No AgentSwarm bearer token configured. Pass --token <TOKEN>, set AGENTSWARM_TOKEN, or run "agentswarm join" first.`,
    );
  }

  const project =
    opts.project || env['AGENTSWARM_PROJECT'] || env['AGENTSWARM_DEFAULT_PROJECT'] || saved.defaultProject;
  const member = opts.member || env['AGENTSWARM_MEMBER'] || saved.member;
  const edgeSecret = opts.edgeSecret || env['AGENTSWARM_EDGE_SECRET'] || saved.edgeSecret;
  const trustNewServer = Boolean(opts.trustNewServer);

  let savedNormalizedUrl: string | undefined;
  if (saved.url) {
    try {
      savedNormalizedUrl = normalizeBaseUrl(saved.url);
    } catch {
      savedNormalizedUrl = saved.url;
    }
  }
  const serverFingerprint =
    !trustNewServer && saved.serverFingerprint && (!savedNormalizedUrl || savedNormalizedUrl === url)
      ? saved.serverFingerprint
      : undefined;

  return {
    url,
    token,
    member,
    project,
    ...(serverFingerprint ? { serverFingerprint } : {}),
    ...(edgeSecret ? { edgeSecret } : {}),
    ...(trustNewServer ? { trustNewServer } : {}),
    configPath,
  };
}

export interface ProxyWarningInfo {
  hasProxy: boolean;
  proxyVars: string[];
  missingNoProxy: boolean;
  currentNoProxy: string;
}

export function detectProxyEnv(env: NodeJS.ProcessEnv = process.env): ProxyWarningInfo {
  const proxyKeys = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'];
  const proxyVars: string[] = [];
  for (const k of proxyKeys) {
    const val = env[k];
    if (val && val.trim().length > 0) {
      proxyVars.push(`${k}=${val.trim()}`);
    }
  }
  const currentNoProxy = (env['NO_PROXY'] || env['no_proxy'] || '').trim();
  const lowered = currentNoProxy.toLowerCase();
  const missingNoProxy =
    proxyVars.length > 0 &&
    (!lowered.includes('192.168.') || !lowered.includes('10.0.0.0') || !lowered.includes('100.64.'));

  return {
    hasProxy: proxyVars.length > 0,
    proxyVars,
    missingNoProxy,
    currentNoProxy,
  };
}
