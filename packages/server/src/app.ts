import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { SwarmEngine } from '@agentswarm/core';
import { BUILTIN_PACKS } from '@agentswarm/packs';
import {
  AuthService,
  DEFAULT_SESSION_TTL_HOURS,
  loadOrCreateServerSecret,
  timingSafeSecretEqual,
} from './auth.js';
import {
  DEFAULT_UPLOAD_MAX_MB,
  isHttpsRequest,
  parseBoolParam,
  parseRequestUrl,
  resolveExternalBaseUrl,
  sendError,
  sendJson,
} from './httpUtils.js';
import {
  IpAllowlistManager,
  parseAllowIpsList,
  resolveClientIp,
} from './ipAllowlist.js';
import { handleMcpRequest } from './mcp/handler.js';
import { handleApiRequest } from './routes/api.js';
import { SseBroker } from './sse.js';
import { resolveDefaultWebDistDir, serveStaticSpa } from './staticSpa.js';

export interface ServerOptions {
  host?: string;
  port?: number;
  dataDir?: string;
  dbPath?: string;
  adminToken?: string;
  defaultProject?: string;
  defaultPack?: string;
  publicUrl?: string;
  webDistDir?: string;
  edgeSecret?: string;
  allowIps?: string[];
  trustProxy?: boolean;
  disableRateLimit?: boolean;
  authRateLimitMax?: number;
  maxUploadMb?: number;
  sessionTtlHours?: number;
}

export interface RunningSwarmServer {
  server: Server;
  engine: SwarmEngine;
  host: string;
  port: number;
  url: string;
  adminToken: string;
  defaultProjectSlug: string;
  serverFingerprint: string;
  close: () => Promise<void>;
}

function parsePort(explicitPort: number | undefined, envPort: string | undefined): number {
  if (explicitPort !== undefined) return explicitPort;
  if (envPort !== undefined && envPort.trim() !== '') {
    const parsed = Number.parseInt(envPort.trim(), 10);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 65535) {
      return parsed;
    }
  }
  return 8765;
}

export async function startSwarmServer(
  options: ServerOptions = {},
): Promise<RunningSwarmServer> {
  const host = options.host ?? process.env.AGENTSWARM_HOST ?? '0.0.0.0';
  const requestedPort = parsePort(options.port, process.env.AGENTSWARM_PORT);
  const dataDir = resolve(options.dataDir ?? process.env.AGENTSWARM_DATA_DIR ?? './data');
  const dbPath = options.dbPath ? resolve(options.dbPath) : undefined;
  const configuredAdminToken =
    options.adminToken?.trim() || process.env.AGENTSWARM_ADMIN_TOKEN?.trim() || undefined;
  const defaultProjectName =
    options.defaultProject?.trim() || process.env.AGENTSWARM_DEFAULT_PROJECT?.trim() || 'default';
  const defaultPackId =
    (options.defaultPack?.trim() || process.env.AGENTSWARM_DEFAULT_PACK?.trim() || 'ctf').toLowerCase();
  const publicUrl = (options.publicUrl ?? process.env.AGENTSWARM_PUBLIC_URL ?? '').trim().replace(/\/+$/, '');
  const webDistDir = resolveDefaultWebDistDir(options.webDistDir);

  const engine = new SwarmEngine({
    dataDir,
    dbPath,
    packs: BUILTIN_PACKS,
    defaultProject: {
      slug: defaultProjectName,
      name: defaultProjectName,
      packId: defaultPackId,
    },
  });

  // Bootstrap admin member/token cleanly (preserving configured token on restart if provided)
  let adminToken = '';
  const boot = engine.bootstrapAdmin('admin', configuredAdminToken);
  if (boot.token) {
    adminToken = boot.token;
  } else if (configuredAdminToken) {
    // Ensure configured admin token is active even against a pre-existing DB
    if (!engine.authenticateToken(configuredAdminToken)) {
      const rotated = engine.issueMemberToken({
        name: boot.member.name,
        displayName: boot.member.displayName,
        role: 'admin',
        fixedToken: configuredAdminToken,
      });
      adminToken = rotated.token;
    } else {
      adminToken = configuredAdminToken;
    }
  }

  const defaultProject = engine.getOrBootstrapDefaultProject();
  const serverSecret = loadOrCreateServerSecret(dataDir);
  const edgeSecret =
    options.edgeSecret !== undefined
      ? options.edgeSecret.trim()
      : process.env.AGENTSWARM_EDGE_SECRET?.trim() || '';
  const trustProxy =
    options.trustProxy !== undefined
      ? Boolean(options.trustProxy)
      : parseBoolParam(process.env.AGENTSWARM_TRUST_PROXY);
  const staticAllowIps =
    options.allowIps !== undefined
      ? parseAllowIpsList(options.allowIps)
      : parseAllowIpsList(process.env.AGENTSWARM_ALLOW_IPS);
  const allowlist = new IpAllowlistManager(dataDir, staticAllowIps);

  const rawMaxUploadMb =
    options.maxUploadMb ??
    (process.env.AGENTSWARM_MAX_UPLOAD_MB
      ? Number.parseFloat(process.env.AGENTSWARM_MAX_UPLOAD_MB)
      : DEFAULT_UPLOAD_MAX_MB);
  const maxUploadMb =
    Number.isFinite(rawMaxUploadMb) && rawMaxUploadMb > 0
      ? rawMaxUploadMb
      : DEFAULT_UPLOAD_MAX_MB;
  const maxUploadBytes = Math.floor(maxUploadMb * 1024 * 1024);

  const rawSessionTtlHours =
    options.sessionTtlHours ??
    (process.env.AGENTSWARM_SESSION_TTL_HOURS
      ? Number.parseFloat(process.env.AGENTSWARM_SESSION_TTL_HOURS)
      : DEFAULT_SESSION_TTL_HOURS);
  const sessionTtlHours =
    Number.isFinite(rawSessionTtlHours) && rawSessionTtlHours > 0
      ? rawSessionTtlHours
      : DEFAULT_SESSION_TTL_HOURS;

  const auth = new AuthService(engine, serverSecret, publicUrl, {
    disabled: options.disableRateLimit,
    maxFailures: options.authRateLimitMax,
    trustProxy,
    edgeSecret,
    sessionTtlHours,
  });
  const sse = new SseBroker(engine, auth);
  const shutdownController = new AbortController();

  let boundPort = requestedPort;
  let internalUrl = `http://${host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host}:${boundPort}`;

  const getServerBaseUrl = (): string => publicUrl || internalUrl;

  const checkEdgeGate = (req: IncomingMessage, pathname: string): boolean => {
    if (!edgeSecret) return true;
    const method = (req.method || 'GET').toUpperCase();
    const isEdgeExemptApi =
      (pathname === '/api/v1/health' && method === 'GET') ||
      (pathname === '/api/v1/auth/config' && method === 'GET') ||
      (pathname === '/api/v1/auth/login' && method === 'POST') ||
      (pathname === '/api/v1/auth/logout' && method === 'POST');
    const protectedPath =
      pathname === '/mcp' ||
      pathname === '/mcp/' ||
      pathname === '/events' ||
      (pathname.startsWith('/api/v1/') && !isEdgeExemptApi);
    if (!protectedPath) return true;

    const rawGate = req.headers['x-swarm-gate'];
    const provided = typeof rawGate === 'string' ? rawGate.trim() : '';
    if (provided && timingSafeSecretEqual(provided, edgeSecret)) {
      return true;
    }
    if (auth.hasValidEdgeGateCookie(req)) {
      return true;
    }
    return false;
  };

  const requestHandler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      // Standard security headers + non-secret TOFU server fingerprint on all responses
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('X-Swarm-Server-FP', auth.serverFingerprint);
      if (isHttpsRequest(req, publicUrl)) {
        res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
      }

      const url = parseRequestUrl(req, getServerBaseUrl());
      const pathname = url.pathname;

      // Built-in IP/CIDR allowlist enforcement on all routes except `/api/v1/health`
      if (pathname !== '/api/v1/health' && allowlist.isEnabled()) {
        const clientIp = resolveClientIp(req, trustProxy);
        if (!allowlist.isAllowed(clientIp)) {
          sendJson(res, 403, {
            error: 'IP_NOT_ALLOWED',
            message: 'Client IP is not permitted by server allowlist',
          });
          return;
        }
      }

      if (!checkEdgeGate(req, pathname)) {
        sendJson(res, 403, {
          error: 'EDGE_GATE_FORBIDDEN',
          message: 'Missing or invalid X-Swarm-Gate header',
        });
        return;
      }

      // 1. Streamable HTTP MCP endpoint (`/mcp`)
      if (pathname === '/mcp' || pathname === '/mcp/') {
        await handleMcpRequest(req, res, url, {
          engine,
          auth,
          publicUrl,
          getServerBaseUrl,
          shutdownSignal: shutdownController.signal,
        });
        return;
      }

      // 2. Realtime SSE stream (`GET /events`)
      if (pathname === '/events') {
        if ((req.method || 'GET').toUpperCase() !== 'GET') {
          sendJson(
            res,
            405,
            { error: 'METHOD_NOT_ALLOWED', message: 'Use GET /events for SSE' },
            { Allow: 'GET' },
          );
          return;
        }
        sse.handleRequest(req, res, url);
        return;
      }

      // 3. REST API (`/api/v1/*`)
      if (pathname.startsWith('/api/v1/')) {
        await handleApiRequest(req, res, url, {
          engine,
          auth,
          publicUrl,
          getServerBaseUrl,
          maxUploadBytes,
          allowlist,
          trustProxy,
        });
        return;
      }

      // 4. Static Web War-Room SPA + fallback onboarding HTML
      const reqBaseUrl = resolveExternalBaseUrl(req, publicUrl, getServerBaseUrl());
      const served = serveStaticSpa(
        req,
        res,
        url,
        webDistDir,
        reqBaseUrl,
        defaultProject.slug,
      );
      if (!served) {
        sendJson(res, 405, {
          error: 'METHOD_NOT_ALLOWED',
          message: `Method ${req.method} not allowed on ${pathname}`,
        });
      }
    } catch (err) {
      sendError(res, err);
    }
  };

  const server = createServer((req, res) => {
    void requestHandler(req, res);
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (err: Error) => {
      server.off('listening', onListening);
      rejectListen(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolveListen();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(requestedPort, host);
  });

  const addr = server.address() as AddressInfo | null;
  boundPort = addr?.port ?? requestedPort;
  const displayHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  internalUrl = `http://${displayHost}:${boundPort}`;
  const finalUrl = publicUrl || internalUrl;

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    shutdownController.abort();
    sse.closeAll();
    await new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
      // Proactively terminate idle keep-alive sockets so shutdown never stalls
      server.closeIdleConnections?.();
    });
    engine.close();
  };

  return {
    server,
    engine,
    host,
    port: boundPort,
    url: finalUrl,
    adminToken,
    defaultProjectSlug: defaultProject.slug,
    serverFingerprint: auth.serverFingerprint,
    close,
  };
}
