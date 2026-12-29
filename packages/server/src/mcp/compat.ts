import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import {
  ClaimConflictError,
  FailClosedError,
  ForbiddenError,
  NotFoundError,
  ResourceLeaseConflictError,
  SanitizerViolationError,
  SwarmError,
  UnauthorizedError,
  ValidationError,
  type EnvelopeHeader,
} from '@agentswarm/core';

export const SWARM_POLL_DEFAULT_WAIT_SEC = 20;
export const SWARM_POLL_MAX_WAIT_SEC = 25;
export const SWARM_POLL_PROGRESS_INTERVAL_MS = 5_000;
export const SWARM_POLL_MAX_TOKENS = 600;
export const WORK_ARTIFACT_LIST_MAX_ITEMS = 15;

/**
 * Strictly caps `swarm_poll` wait window to [0, 25] seconds (default 20s)
 * to prevent 60s harness tool timeouts and reverse-proxy disconnects.
 */
export function clampPollWaitSec(raw: unknown): number {
  if (raw === undefined || raw === null) return SWARM_POLL_DEFAULT_WAIT_SEC;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) return SWARM_POLL_DEFAULT_WAIT_SEC;
  return Math.max(0, Math.min(SWARM_POLL_MAX_WAIT_SEC, Math.floor(n)));
}

/**
 * Inspects a parsed JSON-RPC body on `POST /mcp` to decide whether to stream SSE
 * (only when `swarm_poll` is called with a client `progressToken` and client accepts `text/event-stream`)
 * or return a fast direct `application/json` response (`enableJsonResponse: true`).
 */
export function shouldStreamMcpResponse(
  parsedBody: unknown,
  acceptHeader: string | undefined,
): boolean {
  if (!acceptHeader || !acceptHeader.includes('text/event-stream')) {
    return false;
  }
  const messages = Array.isArray(parsedBody) ? parsedBody : [parsedBody];
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const rec = msg as Record<string, unknown>;
    if (rec.method !== 'tools/call') continue;
    const params = rec.params as Record<string, unknown> | undefined;
    if (!params) continue;
    const toolName = params.name;
    const toolArgs = (params.arguments ?? {}) as Record<string, unknown>;
    const isPollingCall =
      toolName === 'swarm_poll' ||
      (toolName === 'work_sync' && Number(toolArgs.wait_sec ?? 0) > 0) ||
      (toolName === 'swarm_call' && toolArgs.op === 'swarm_poll');
    if (!isPollingCall) continue;
    const meta = params._meta as Record<string, unknown> | undefined;
    if (meta && meta.progressToken !== undefined && meta.progressToken !== null) {
      return true;
    }
  }
  return false;
}

export function textToolResult(text: string, isError = false): CallToolResult {
  return isError
    ? { isError: true, content: [{ type: 'text', text }] }
    : { content: [{ type: 'text', text }] };
}

/**
 * Maps all core/pack errors cleanly into structured MCP tool text responses with
 * the mandatory envelope header prepended (never crashing HTTP or omitting `STOP_IMMEDIATELY`).
 */
export function formatMcpToolError(
  err: unknown,
  fallbackEnvelope: EnvelopeHeader,
): CallToolResult {
  if (err instanceof FailClosedError) {
    const text = [
      err.envelope.formatted,
      '',
      `[FAIL_CLOSED: ${err.code}] ${err.message}`,
      err.code === 'ITEM_TERMINAL'
        ? 'Action blocked because this WorkItem is already terminal. Stop immediately and do NOT run further commands.'
        : 'Action blocked because this WorkItem is PAUSED by an operator. Wait or check work_brief before continuing.',
    ].join('\n');
    return textToolResult(text, true);
  }

  if (err instanceof ClaimConflictError) {
    const header = err.envelope?.formatted ?? fallbackEnvelope.formatted;
    const holders = err.holders
      .map(
        (h) =>
          `- scope="${h.scopeKey}" mode=${h.mode} holder=${h.memberName} (session=${h.sessionId}) expires=${h.expiresAt}`,
      )
      .join('\n');
    const text = [
      header,
      '',
      `[CLAIM_CONFLICT] ${err.message}`,
      holders ? `Current holders:\n${holders}` : '',
      'Pick a different unclaimed scope_key or call work_brief to review active claims and dead-ends.',
    ]
      .filter(Boolean)
      .join('\n');
    return textToolResult(text, true);
  }

  if (err instanceof ResourceLeaseConflictError) {
    const header = err.envelope?.formatted ?? fallbackEnvelope.formatted;
    const h = err.holder;
    const text = [
      header,
      '',
      `[RESOURCE_LEASE_CONFLICT] ${err.message}`,
      `Current lease holder: ${h.memberName} (session=${h.sessionId}, resource=${h.resourceKey}, expires=${h.expiresAt})`,
      'Do NOT hit this exclusive target concurrently. Wait for lease release or work on offline/local analysis.',
    ].join('\n');
    return textToolResult(text, true);
  }

  if (err instanceof SanitizerViolationError) {
    const details = err.findings
      .map((f) => `- [${f.category}] ${f.description} (preview: ${f.matchedPreview})`)
      .join('\n');
    const text = [
      fallbackEnvelope.formatted,
      '',
      `[SANITIZER_VIOLATION] ${err.message}`,
      details ? `Detected sensitive items:\n${details}` : '',
      'Remove all real flags, private IPs, tokens, local OS paths, and teammate names, then retry.',
    ]
      .filter(Boolean)
      .join('\n');
    return textToolResult(text, true);
  }

  if (
    err instanceof ValidationError ||
    err instanceof NotFoundError ||
    err instanceof ForbiddenError ||
    err instanceof UnauthorizedError ||
    err instanceof SwarmError
  ) {
    const text = [
      fallbackEnvelope.formatted,
      '',
      `[${err.code}] ${err.message}`,
    ].join('\n');
    return textToolResult(text, true);
  }

  const msg = err instanceof Error ? err.message : String(err);
  return textToolResult(`${fallbackEnvelope.formatted}\n\n[INTERNAL_ERROR] ${msg}`, true);
}
