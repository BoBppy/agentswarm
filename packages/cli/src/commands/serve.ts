import crypto from 'node:crypto';
import fs from 'node:fs';
import { parseAllowIpsList, type ServerOptions } from '@agentswarm/server';
import { CliUsageError, getBoolFlag, getNumberFlag, getStringFlag, parseArgs } from '../args.js';
import {
  getServerConfigPath,
  loadServerConfig,
  NO_PROXY_RECOMMENDED,
  normalizeBaseUrl,
  resetServerConfig,
  saveServerConfig,
  type ServerProfileConfig,
} from '../config.js';
import { getLanIpv4Addresses } from '../harnesses.js';

export const DEFAULT_SERVER_HOST = '0.0.0.0';
export const DEFAULT_SERVER_PORT = 8765;
export const DEFAULT_SERVER_DATA_DIR = './data';
export const DEFAULT_SERVER_PROJECT = 'default';
export const DEFAULT_SERVER_PACK = 'ctf';
export const DEFAULT_SERVER_MAX_UPLOAD_MB = 32;

export interface ResolvedServeConfig {
  configPath: string;
  usedCustomConfigPath: boolean;
  loadedFromFile: boolean;
  profile: {
    host: string;
    port: number;
    dataDir: string;
    defaultProject: string;
    defaultPack: string;
    publicUrl?: string;
    trustProxy: boolean;
    allowIps: string[];
    edgeSecret?: string;
    maxUploadMb: number;
  };
  runtime: {
    dbPath?: string;
    adminToken?: string;
    webDistDir?: string;
    sessionTtlHours?: number;
  };
  flags: {
    save: boolean;
    hardened: boolean;
    showConfig: boolean;
    resetConfig: boolean;
    noStart: boolean;
    json: boolean;
    help: boolean;
  };
  generatedEdgeSecret: boolean;
}

export interface RunServeOptions {
  defaultSave?: boolean;
  defaultNoStart?: boolean;
  commandName?: 'serve' | 'init-server';
}

export function printServeHelp(commandName: 'serve' | 'init-server' = 'serve'): void {
  const isInit = commandName === 'init-server';
  console.log(`Usage: agentswarm ${commandName} [options]

${
  isInit
    ? 'Initialize & save the persistent AgentSwarm server profile (~/.agentswarm/server.json) without starting the server.'
    : 'Start the AgentSwarm central server (Web War-Room + MCP Streamable HTTP + REST + SSE).'
}

Precedence: Explicit CLI flags > AGENTSWARM_* env vars > saved server.json > built-in defaults.

Options:
  --host <addr>               Bind host (env: AGENTSWARM_HOST, default: ${DEFAULT_SERVER_HOST})
  --port <num>                Bind port (env: AGENTSWARM_PORT, default: ${DEFAULT_SERVER_PORT})
  --data-dir <dir>            Data directory for SQLite WAL & blobs (env: AGENTSWARM_DATA_DIR, default: ${DEFAULT_SERVER_DATA_DIR})
  --db-path <path>            Explicit SQLite DB path (env: AGENTSWARM_DB_PATH)
  --admin-token <token>       Bootstrap admin token (env: AGENTSWARM_ADMIN_TOKEN; auto-generated if empty)
  --default-project <slug>    Default project slug (env: AGENTSWARM_DEFAULT_PROJECT, default: ${DEFAULT_SERVER_PROJECT})
  --default-pack <pack>       Default domain pack: ctf | dev (env: AGENTSWARM_DEFAULT_PACK, default: ${DEFAULT_SERVER_PACK})
  --public-url <url>          Public URL if behind Caddy/Nginx/Tunnel (env: AGENTSWARM_PUBLIC_URL)
  --web-dist-dir <dir>        Override static Web SPA dist directory (env: AGENTSWARM_WEB_DIST_DIR)
  --allow-ips <csv>           Comma-separated static IP/CIDR allowlist (env: AGENTSWARM_ALLOW_IPS)
  --edge-secret <secret>      X-Swarm-Gate edge secret (env: AGENTSWARM_EDGE_SECRET)
  --trust-proxy               Trust X-Forwarded-For from loopback/private reverse proxy (env: AGENTSWARM_TRUST_PROXY)
  --no-trust-proxy            Explicitly disable trustProxy (overrides saved config / env)
  --max-upload-mb <mb>        Max artifact upload size in MiB (env: AGENTSWARM_MAX_UPLOAD_MB, default: ${DEFAULT_SERVER_MAX_UPLOAD_MB})
  --session-ttl-hours <hrs>   Absolute browser session cookie TTL in hours (env: AGENTSWARM_SESSION_TTL_HOURS, default: 168)

Profile & Hardening Presets:
  --hardened                  Public-VPS hardening preset: auto-generates 32-byte hex edgeSecret if unset,
                              enables trustProxy when publicUrl is HTTPS, and prints the Gate Secret once
  --save                      Persist resolved server settings to server.json (mode 0600) so next time
                              you can simply run "agentswarm serve" (or "pnpm serve")
  --config <path>             Custom server.json profile path (default: ~/.agentswarm/server.json)
  --home <dir>                Override home directory for ~/.agentswarm/server.json
  --show-config               Print resolved effective server configuration and exit
  --reset-config              Delete saved server.json profile and exit
  --no-start                  Save/validate configuration and exit without launching the server
  --json                      Output JSON (with --show-config)
  -h, --help                  Show this help
`);
}

function parseEnvBool(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase();
  if (!v) return undefined;
  if (v === '1' || v === 'true' || v === 'yes') return true;
  if (v === '0' || v === 'false' || v === 'no') return false;
  return undefined;
}

function parseNonEmptyEnv(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const val = env[key];
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseAllowIpsChecked(raw: string | readonly string[] | undefined, sourceLabel: string): string[] {
  if (!raw) return [];
  try {
    return parseAllowIpsList(raw);
  } catch (err) {
    throw new CliUsageError(
      `Invalid CIDR/IP in ${sourceLabel}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function maskSecret(secret: string | undefined): string | null {
  if (!secret) return null;
  if (secret.length <= 8) return '********';
  return `${secret.slice(0, 6)}...${secret.slice(-4)} (${secret.length} chars)`;
}

export function resolveServeConfig(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  runOpts: RunServeOptions = {},
): ResolvedServeConfig {
  const parsed = parseArgs(argv, {
    booleanFlags: [
      'save',
      'hardened',
      'trust-proxy',
      'no-trust-proxy',
      'show-config',
      'reset-config',
      'no-start',
      'json',
    ],
    valueFlags: [
      'host',
      'port',
      'data-dir',
      'db-path',
      'admin-token',
      'default-project',
      'default-pack',
      'public-url',
      'web-dist-dir',
      'allow-ips',
      'edge-secret',
      'max-upload-mb',
      'session-ttl-hours',
      'config',
      'home',
    ],
  });

  const help = getBoolFlag(parsed.flags, 'help');
  const save = getBoolFlag(parsed.flags, 'save') || Boolean(runOpts.defaultSave);
  const hardened = getBoolFlag(parsed.flags, 'hardened');
  const showConfig = getBoolFlag(parsed.flags, 'show-config');
  const resetConfig = getBoolFlag(parsed.flags, 'reset-config');
  const noStart = getBoolFlag(parsed.flags, 'no-start') || Boolean(runOpts.defaultNoStart);
  const json = getBoolFlag(parsed.flags, 'json');

  const explicitConfigPath = getStringFlag(parsed.flags, 'config');
  const homeOverride = getStringFlag(parsed.flags, 'home');
  const configPath = getServerConfigPath({ configPath: explicitConfigPath, home: homeOverride });
  const loadedFromFile = fs.existsSync(configPath);
  const saved: ServerProfileConfig = loadedFromFile
    ? loadServerConfig({ configPath: explicitConfigPath, home: homeOverride })
    : {};

  // Strict precedence: Explicit CLI flags > AGENTSWARM_* env vars > saved server.json > defaults
  const host =
    getStringFlag(parsed.flags, 'host') ??
    parseNonEmptyEnv(env, 'AGENTSWARM_HOST') ??
    (typeof saved.host === 'string' && saved.host.trim() ? saved.host.trim() : undefined) ??
    DEFAULT_SERVER_HOST;

  const portFlag = getNumberFlag(parsed.flags, 'port');
  let portEnv: number | undefined;
  const rawPortEnv = parseNonEmptyEnv(env, 'AGENTSWARM_PORT');
  if (rawPortEnv !== undefined) {
    const n = Number(rawPortEnv);
    if (!Number.isInteger(n) || n < 0 || n > 65535) {
      throw new CliUsageError(`Invalid AGENTSWARM_PORT: "${rawPortEnv}" (must be 0..65535)`);
    }
    portEnv = n;
  }
  const portSaved =
    typeof saved.port === 'number' && Number.isInteger(saved.port) && saved.port >= 0 && saved.port <= 65535
      ? saved.port
      : undefined;
  const port = portFlag ?? portEnv ?? portSaved ?? DEFAULT_SERVER_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new CliUsageError(`Invalid --port: "${port}" (must be an integer 0..65535)`);
  }

  const dataDir =
    getStringFlag(parsed.flags, 'data-dir') ??
    parseNonEmptyEnv(env, 'AGENTSWARM_DATA_DIR') ??
    (typeof saved.dataDir === 'string' && saved.dataDir.trim() ? saved.dataDir.trim() : undefined) ??
    DEFAULT_SERVER_DATA_DIR;

  const defaultProject =
    getStringFlag(parsed.flags, 'default-project') ??
    parseNonEmptyEnv(env, 'AGENTSWARM_DEFAULT_PROJECT') ??
    (typeof saved.defaultProject === 'string' && saved.defaultProject.trim()
      ? saved.defaultProject.trim()
      : undefined) ??
    DEFAULT_SERVER_PROJECT;

  const defaultPack = (
    getStringFlag(parsed.flags, 'default-pack') ??
    parseNonEmptyEnv(env, 'AGENTSWARM_DEFAULT_PACK') ??
    (typeof saved.defaultPack === 'string' && saved.defaultPack.trim()
      ? saved.defaultPack.trim()
      : undefined) ??
    DEFAULT_SERVER_PACK
  ).toLowerCase();

  // publicUrl (explicit empty --public-url "" clears saved value)
  let rawPublicUrl: string | undefined;
  if ('public-url' in parsed.flags && typeof parsed.flags['public-url'] === 'string') {
    rawPublicUrl = parsed.flags['public-url'].trim() || undefined;
  } else {
    rawPublicUrl =
      parseNonEmptyEnv(env, 'AGENTSWARM_PUBLIC_URL') ??
      (typeof saved.publicUrl === 'string' && saved.publicUrl.trim() ? saved.publicUrl.trim() : undefined);
  }
  const publicUrl = rawPublicUrl ? normalizeBaseUrl(rawPublicUrl) : undefined;

  // trustProxy (explicit CLI flag > env > saved > default; --hardened enables when publicUrl is HTTPS unless explicitly false)
  let explicitTrustProxy: boolean | undefined;
  if ('trust-proxy' in parsed.flags) {
    explicitTrustProxy = getBoolFlag(parsed.flags, 'trust-proxy');
  } else if ('no-trust-proxy' in parsed.flags) {
    explicitTrustProxy = false;
  }
  const envTrustProxy = parseEnvBool(env['AGENTSWARM_TRUST_PROXY']);
  const savedTrustProxy = typeof saved.trustProxy === 'boolean' ? saved.trustProxy : undefined;
  let trustProxy = explicitTrustProxy ?? envTrustProxy ?? savedTrustProxy ?? false;
  if (
    hardened &&
    publicUrl?.toLowerCase().startsWith('https://') &&
    explicitTrustProxy !== false &&
    envTrustProxy !== false
  ) {
    trustProxy = true;
  }

  // allowIps (explicit --allow-ips "" clears saved value)
  let allowIps: string[];
  if ('allow-ips' in parsed.flags && typeof parsed.flags['allow-ips'] === 'string') {
    allowIps = parseAllowIpsChecked(parsed.flags['allow-ips'], '--allow-ips');
  } else if (parseNonEmptyEnv(env, 'AGENTSWARM_ALLOW_IPS') !== undefined) {
    allowIps = parseAllowIpsChecked(env['AGENTSWARM_ALLOW_IPS'], 'AGENTSWARM_ALLOW_IPS');
  } else if (Array.isArray(saved.allowIps)) {
    allowIps = parseAllowIpsChecked(
      saved.allowIps.filter((v): v is string => typeof v === 'string'),
      'server.json allowIps',
    );
  } else {
    allowIps = [];
  }

  // edgeSecret (explicit --edge-secret "" clears saved value; --hardened auto-generates 32-byte hex if unset)
  let edgeSecret: string | undefined;
  if ('edge-secret' in parsed.flags && typeof parsed.flags['edge-secret'] === 'string') {
    edgeSecret = parsed.flags['edge-secret'].trim() || undefined;
  } else {
    edgeSecret =
      parseNonEmptyEnv(env, 'AGENTSWARM_EDGE_SECRET') ??
      (typeof saved.edgeSecret === 'string' && saved.edgeSecret.trim() ? saved.edgeSecret.trim() : undefined);
  }
  let generatedEdgeSecret = false;
  if (hardened && !edgeSecret) {
    edgeSecret = crypto.randomBytes(32).toString('hex');
    generatedEdgeSecret = true;
  }

  // maxUploadMb
  const maxUploadFlag = getNumberFlag(parsed.flags, 'max-upload-mb');
  let maxUploadEnv: number | undefined;
  const rawMaxUploadEnv = parseNonEmptyEnv(env, 'AGENTSWARM_MAX_UPLOAD_MB');
  if (rawMaxUploadEnv !== undefined) {
    const n = Number.parseFloat(rawMaxUploadEnv);
    if (!Number.isFinite(n) || n <= 0) {
      throw new CliUsageError(`Invalid AGENTSWARM_MAX_UPLOAD_MB: "${rawMaxUploadEnv}"`);
    }
    maxUploadEnv = n;
  }
  const maxUploadSaved =
    typeof saved.maxUploadMb === 'number' && Number.isFinite(saved.maxUploadMb) && saved.maxUploadMb > 0
      ? saved.maxUploadMb
      : undefined;
  const maxUploadMb = maxUploadFlag ?? maxUploadEnv ?? maxUploadSaved ?? DEFAULT_SERVER_MAX_UPLOAD_MB;
  if (!Number.isFinite(maxUploadMb) || maxUploadMb <= 0) {
    throw new CliUsageError(`Invalid --max-upload-mb: "${maxUploadMb}" (must be > 0)`);
  }

  // Non-persisted runtime overrides
  const dbPath = getStringFlag(parsed.flags, 'db-path') ?? parseNonEmptyEnv(env, 'AGENTSWARM_DB_PATH');
  const adminToken =
    getStringFlag(parsed.flags, 'admin-token') ?? parseNonEmptyEnv(env, 'AGENTSWARM_ADMIN_TOKEN');
  const webDistDir =
    getStringFlag(parsed.flags, 'web-dist-dir') ?? parseNonEmptyEnv(env, 'AGENTSWARM_WEB_DIST_DIR');
  const sessionTtlFlag = getNumberFlag(parsed.flags, 'session-ttl-hours');
  const rawSessionTtlEnv = parseNonEmptyEnv(env, 'AGENTSWARM_SESSION_TTL_HOURS');
  const sessionTtlEnv =
    rawSessionTtlEnv !== undefined && Number.isFinite(Number.parseFloat(rawSessionTtlEnv))
      ? Number.parseFloat(rawSessionTtlEnv)
      : undefined;
  const sessionTtlHours = sessionTtlFlag ?? sessionTtlEnv;
  if (sessionTtlHours !== undefined && (!Number.isFinite(sessionTtlHours) || sessionTtlHours <= 0)) {
    throw new CliUsageError(`Invalid --session-ttl-hours: "${sessionTtlHours}" (must be > 0)`);
  }

  return {
    configPath,
    usedCustomConfigPath: Boolean(explicitConfigPath),
    loadedFromFile,
    profile: {
      host,
      port,
      dataDir,
      defaultProject,
      defaultPack,
      ...(publicUrl ? { publicUrl } : {}),
      trustProxy,
      allowIps,
      ...(edgeSecret ? { edgeSecret } : {}),
      maxUploadMb,
    },
    runtime: {
      ...(dbPath ? { dbPath } : {}),
      ...(adminToken ? { adminToken } : {}),
      ...(webDistDir ? { webDistDir } : {}),
      ...(sessionTtlHours !== undefined ? { sessionTtlHours } : {}),
    },
    flags: {
      save,
      hardened,
      showConfig,
      resetConfig,
      noStart,
      json,
      help,
    },
    generatedEdgeSecret,
  };
}

function formatSavedNotice(resolved: ResolvedServeConfig, savedPath: string, hasHomeOverride: boolean): string {
  if (resolved.usedCustomConfigPath) {
    return `Saved server config to ${savedPath} — next time simply run: agentswarm serve --config "${savedPath}"`;
  }
  const displayPath = hasHomeOverride ? savedPath : '~/.agentswarm/server.json';
  return `Saved server config to ${displayPath} — next time simply run: agentswarm serve`;
}

export async function runServeCommand(
  argv: readonly string[],
  runOpts: RunServeOptions = {},
): Promise<number> {
  const commandName = runOpts.commandName ?? 'serve';
  // Check --help early before strict CIDR/port validation so `serve --help` always succeeds
  const preParsed = parseArgs(argv, {
    booleanFlags: ['save', 'hardened', 'trust-proxy', 'no-trust-proxy', 'show-config', 'reset-config', 'no-start', 'json'],
    valueFlags: [
      'host',
      'port',
      'data-dir',
      'db-path',
      'admin-token',
      'default-project',
      'default-pack',
      'public-url',
      'web-dist-dir',
      'allow-ips',
      'edge-secret',
      'max-upload-mb',
      'session-ttl-hours',
      'config',
      'home',
    ],
  });
  if (getBoolFlag(preParsed.flags, 'help')) {
    printServeHelp(commandName);
    return 0;
  }

  const explicitConfigPath = getStringFlag(preParsed.flags, 'config');
  const homeOverride = getStringFlag(preParsed.flags, 'home');

  if (getBoolFlag(preParsed.flags, 'reset-config')) {
    const res = resetServerConfig({ configPath: explicitConfigPath, home: homeOverride });
    if (res.removed) {
      console.log(`Removed saved server config: ${res.path}`);
    } else {
      console.log(`No saved server config found at: ${res.path}`);
    }
    return 0;
  }

  const resolved = resolveServeConfig(argv, process.env, runOpts);
  const { profile, runtime, flags } = resolved;

  let savedNotice: string | null = null;
  if (flags.save) {
    const savedPath = saveServerConfig(profile, {
      configPath: explicitConfigPath,
      home: homeOverride,
    });
    savedNotice = formatSavedNotice(resolved, savedPath, Boolean(homeOverride));
  }

  if (flags.showConfig) {
    if (flags.json) {
      console.log(
        JSON.stringify(
          {
            configPath: resolved.configPath,
            loadedFromFile: resolved.loadedFromFile || flags.save,
            ...profile,
            edgeSecret: maskSecret(profile.edgeSecret),
            edgeGateEnabled: Boolean(profile.edgeSecret),
          },
          null,
          2,
        ),
      );
      return 0;
    }
    const lines = [
      `Server Config (${resolved.configPath})${resolved.loadedFromFile || flags.save ? ' [saved]' : ' [defaults/env]'}`,
      `  host           : ${profile.host}`,
      `  port           : ${profile.port}`,
      `  dataDir        : ${profile.dataDir}`,
      `  defaultProject : ${profile.defaultProject}`,
      `  defaultPack    : ${profile.defaultPack}`,
      `  publicUrl      : ${profile.publicUrl ?? '(none)'}`,
      `  trustProxy     : ${profile.trustProxy}`,
      `  allowIps       : ${profile.allowIps.length > 0 ? profile.allowIps.join(', ') : '(open)'}`,
      `  edgeSecret     : ${profile.edgeSecret ? maskSecret(profile.edgeSecret) : '(disabled)'}`,
      `  maxUploadMb    : ${profile.maxUploadMb}`,
    ];
    if (savedNotice) lines.push('', savedNotice);
    console.log(lines.join('\n'));
    return 0;
  }

  if (flags.noStart) {
    if (resolved.generatedEdgeSecret && profile.edgeSecret) {
      console.log(`Generated Edge Gate Secret (X-Swarm-Gate) — save this once:\n  ${profile.edgeSecret}`);
    } else if (flags.hardened && profile.edgeSecret) {
      console.log(`Edge Gate Secret (X-Swarm-Gate):\n  ${profile.edgeSecret}`);
    }
    if (savedNotice) {
      console.log(savedNotice);
    }
    return 0;
  }

  const options: ServerOptions = {
    host: profile.host,
    port: profile.port,
    dataDir: profile.dataDir,
    ...(runtime.dbPath ? { dbPath: runtime.dbPath } : {}),
    ...(runtime.adminToken ? { adminToken: runtime.adminToken } : {}),
    defaultProject: profile.defaultProject,
    defaultPack: profile.defaultPack,
    ...(profile.publicUrl ? { publicUrl: profile.publicUrl } : {}),
    ...(runtime.webDistDir ? { webDistDir: runtime.webDistDir } : {}),
    trustProxy: profile.trustProxy,
    allowIps: profile.allowIps,
    edgeSecret: profile.edgeSecret ?? '',
    maxUploadMb: profile.maxUploadMb,
    ...(runtime.sessionTtlHours !== undefined ? { sessionTtlHours: runtime.sessionTtlHours } : {}),
  };

  const { startSwarmServer } = await import('@agentswarm/server');
  const running = await startSwarmServer(options);

  const lanIps = getLanIpv4Addresses();
  const localUrl = `http://127.0.0.1:${running.port}`;
  const lanUrls = lanIps.map((ip) => `http://${ip}:${running.port}`);
  const preferredUrl = profile.publicUrl ?? lanUrls[0] ?? localUrl;
  const mcpEndpoint = `${preferredUrl}/mcp`;

  const joinEdgeFlag = profile.edgeSecret
    ? resolved.generatedEdgeSecret || flags.hardened
      ? ` --edge-secret "${profile.edgeSecret}"`
      : ' --edge-secret "<your-edge-secret>"'
    : '';

  const bannerLines = [
    '',
    '========================================================================',
    '  AgentSwarm Server Running',
    '========================================================================',
    `  Web War-Room (Local) : ${localUrl}`,
    ...lanUrls.map((u) => `  Web War-Room (LAN)   : ${u}`),
    ...(profile.publicUrl ? [`  Web War-Room (Public): ${profile.publicUrl}`] : []),
    `  MCP Streamable HTTP  : ${mcpEndpoint}`,
    `  Default Project      : ${running.defaultProjectSlug}`,
    `  Admin Token          : ${running.adminToken}`,
    ...(resolved.generatedEdgeSecret && profile.edgeSecret
      ? [`  Edge Gate Secret     : ${profile.edgeSecret}  (generated once — save for browser & CLI join)`]
      : flags.hardened && profile.edgeSecret
        ? [`  Edge Gate Secret     : ${profile.edgeSecret}`]
        : profile.edgeSecret
          ? [`  Edge Gate            : enabled (X-Swarm-Gate / browser gateSecret required)`]
          : []),
    ...(profile.allowIps.length > 0
      ? [`  IP Allowlist         : ${profile.allowIps.join(', ')} (trustProxy=${profile.trustProxy})`]
      : profile.trustProxy
        ? [`  Trust Proxy          : enabled`]
        : []),
    ...(savedNotice ? ['', `  ${savedNotice}`] : []),
    '',
    '  Quick Join (Bash / macOS / Linux):',
    `    agentswarm join --url "${preferredUrl}" --token "${running.adminToken}"${joinEdgeFlag} --member "<your-name>"`,
    '',
    '  Quick Join (PowerShell / Windows):',
    `    agentswarm join --url "${preferredUrl}" --token "${running.adminToken}"${joinEdgeFlag} --member "<your-name>"`,
    '',
    '  Clash / Surge / Local Proxy Users — set NO_PROXY so LAN/Tailscale bypasses proxy:',
    `    Bash      : export NO_PROXY="${NO_PROXY_RECOMMENDED}"`,
    `    PowerShell: $env:NO_PROXY="${NO_PROXY_RECOMMENDED}"`,
    '========================================================================',
    '',
  ];
  console.log(bannerLines.join('\n'));

  await new Promise<void>((resolve) => {
    let shuttingDown = false;
    const shutdown = async (signal: string) => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.error(`\n[agentswarm] Received ${signal}, shutting down cleanly...`);
      try {
        await running.close();
      } catch (err) {
        console.error(
          `[agentswarm] Error during shutdown: ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        process.off('SIGINT', onSigint);
        process.off('SIGTERM', onSigterm);
        resolve();
      }
    };

    const onSigint = () => {
      void shutdown('SIGINT');
    };
    const onSigterm = () => {
      void shutdown('SIGTERM');
    };

    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);
  });

  return 0;
}

export async function runInitServerCommand(argv: readonly string[]): Promise<number> {
  return runServeCommand(argv, {
    defaultSave: true,
    defaultNoStart: true,
    commandName: 'init-server',
  });
}
