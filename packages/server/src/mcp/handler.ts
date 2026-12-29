import type { IncomingMessage, ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  parseCsvOrArray,
  type ReliabilityTier,
  type SessionRole,
  type SwarmEngine,
} from '@agentswarm/core';
import type { AuthService } from '../auth.js';
import {
  DEFAULT_JSON_BODY_MAX_BYTES,
  readJsonBody,
  resolveExternalBaseUrl,
  sendJson,
  sendNoContent,
} from '../httpUtils.js';
import { shouldStreamMcpResponse } from './compat.js';
import {
  createSwarmMcpServer,
  type McpClientIdentity,
  type McpProfile,
} from './tools.js';

export interface McpHandlerDeps {
  engine: SwarmEngine;
  auth: AuthService;
  publicUrl: string;
  getServerBaseUrl: () => string;
  shutdownSignal: AbortSignal;
}

function headerStr(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name.toLowerCase()];
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  if (Array.isArray(raw) && raw[0]?.trim()) return raw[0].trim();
  return undefined;
}

function extractClientIdentity(req: IncomingMessage): McpClientIdentity {
  const tierRaw = headerStr(req, 'x-swarm-tier')?.toLowerCase();
  const tier: ReliabilityTier | undefined =
    tierRaw === 'high' || tierRaw === 'standard' || tierRaw === 'lottery'
      ? tierRaw
      : undefined;

  const roleRaw = headerStr(req, 'x-swarm-role')?.toLowerCase();
  const role: SessionRole | undefined =
    roleRaw === 'solver' ||
    roleRaw === 'verifier' ||
    roleRaw === 'distiller' ||
    roleRaw === 'advisor'
      ? roleRaw
      : undefined;

  const capsRaw = headerStr(req, 'x-swarm-capabilities');
  const capabilities = capsRaw
    ? parseCsvOrArray(capsRaw).map((c) => c.toLowerCase())
    : undefined;

  return {
    harness: headerStr(req, 'x-swarm-harness'),
    model: headerStr(req, 'x-swarm-model'),
    tier,
    role,
    host: headerStr(req, 'x-swarm-host'),
    os: headerStr(req, 'x-swarm-os'),
    capabilities,
  };
}

function resolveProfile(url: URL): McpProfile {
  const raw = url.searchParams.get('profile')?.trim().toLowerCase();
  if (raw === 'full') return 'full';
  return 'lean';
}

/**
 * Handles Streamable HTTP MCP requests on `/mcp`.
 *
 * Cross-harness compatibility invariants:
 * - Unprompted `GET /mcp` IMMEDIATELY returns `405 Method Not Allowed` with `Allow: POST`
 *   so Antigravity (AGY) never stalls in "still connecting" holding an idle GET SSE stream.
 * - `DELETE /mcp` returns `204 No Content` (stateless mode; server restarts never break agents).
 * - `POST /mcp` defaults to `?profile=lean` (5 ultra-lean pack-scoped tools + `swarm_call`
 *   lazy loader; `?profile=full` retains all 13 legacy tools) with `enableJsonResponse: true`
 *   for normal calls and SSE streaming ONLY when a polling call supplies `progressToken`.
 */
export async function handleMcpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: McpHandlerDeps,
): Promise<void> {
  const method = (req.method || 'GET').toUpperCase();

  // CRITICAL AGY COMPATIBILITY: immediately reject unprompted GET /mcp with 405 + Allow: POST
  if (method === 'GET') {
    sendJson(
      res,
      405,
      {
        error: 'METHOD_NOT_ALLOWED',
        message:
          'GET /mcp SSE stream is disabled for cross-harness compatibility. Use POST /mcp for MCP requests and GET /events for live SSE.',
      },
      { Allow: 'POST' },
    );
    return;
  }

  if (method === 'DELETE') {
    deps.auth.requireAuth(req, url);
    sendNoContent(res, 204);
    return;
  }

  if (method !== 'POST') {
    sendJson(
      res,
      405,
      {
        error: 'METHOD_NOT_ALLOWED',
        message: `Method ${method} is not allowed on /mcp. Use POST.`,
      },
      { Allow: 'POST' },
    );
    return;
  }

  const authCtx = deps.auth.requireAuth(req, url);
  const parsedBody = await readJsonBody<unknown>(req, DEFAULT_JSON_BODY_MAX_BYTES);
  const useStreaming = shouldStreamMcpResponse(parsedBody, req.headers.accept);

  // When returning direct JSON responses (`enableJsonResponse: true`), normalize lenient
  // Accept headers (e.g. `application/json` or `*/*`) so lightweight clients never hit 406.
  if (!useStreaming) {
    const accept = req.headers.accept ?? '';
    if (!accept.includes('application/json') || !accept.includes('text/event-stream')) {
      req.headers.accept = 'application/json, text/event-stream';
    }
  }

  const baseUrl = resolveExternalBaseUrl(req, deps.publicUrl, deps.getServerBaseUrl());
  const profile = resolveProfile(url);
  const projectHint =
    url.searchParams.get('project')?.trim() || headerStr(req, 'x-swarm-project');
  const clientIdentity = extractClientIdentity(req);

  const mcpServer = createSwarmMcpServer({
    engine: deps.engine,
    auth: deps.auth,
    member: authCtx.member,
    baseUrl,
    shutdownSignal: deps.shutdownSignal,
    profile,
    projectHint,
    clientIdentity,
  });

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: !useStreaming,
  });

  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    void transport.close().catch(() => {});
    void mcpServer.close().catch(() => {});
  };

  res.once('close', cleanup);
  res.once('finish', cleanup);

  try {
    await mcpServer.connect(transport);
    await transport.handleRequest(req, res, parsedBody);
  } finally {
    if (res.writableEnded) {
      cleanup();
    }
  }
}
