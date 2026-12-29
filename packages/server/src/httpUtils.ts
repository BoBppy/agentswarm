import type { IncomingMessage, ServerResponse } from 'node:http';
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
} from '@agentswarm/core';

export const DEFAULT_JSON_BODY_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB for JSON/MCP
export const MAX_JSON_BODY_BYTES = DEFAULT_JSON_BODY_MAX_BYTES;
export const DEFAULT_UPLOAD_MAX_MB = 32;

export class RateLimitError extends SwarmError {
  readonly retryAfterSec: number;

  constructor(message: string, retryAfterSec = 60) {
    super('RATE_LIMITED', message, 429, { retryAfterSec });
    this.name = 'RateLimitError';
    this.retryAfterSec = retryAfterSec;
  }
}

export async function readRawBody(
  req: IncomingMessage,
  maxBytes = DEFAULT_JSON_BODY_MAX_BYTES,
): Promise<Buffer> {
  const clHeader = req.headers['content-length'];
  if (typeof clHeader === 'string') {
    const declared = Number.parseInt(clHeader, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new SwarmError(
        'PAYLOAD_TOO_LARGE',
        `Request body exceeds ${maxBytes} bytes`,
        413,
      );
    }
  }

  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        cleanup();
        reject(new SwarmError('PAYLOAD_TOO_LARGE', `Request body exceeds ${maxBytes} bytes`, 413));
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks));
    };

    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

export async function readJsonBody<T = Record<string, unknown>>(
  req: IncomingMessage,
  maxBytes = MAX_JSON_BODY_BYTES,
): Promise<T> {
  const raw = await readRawBody(req, maxBytes);
  if (raw.length === 0) {
    return {} as T;
  }
  const text = raw.toString('utf8').trim();
  if (!text) {
    return {} as T;
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ValidationError('Invalid JSON request body');
  }
}

export function sendJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  extraHeaders?: Record<string, string | string[]>,
): void {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(body)),
    'Cache-Control': 'no-store',
    ...(extraHeaders ?? {}),
  });
  res.end(body);
}

export function sendText(
  res: ServerResponse,
  statusCode: number,
  body: string,
  contentType = 'text/plain; charset=utf-8',
  extraHeaders?: Record<string, string | string[]>,
): void {
  if (res.writableEnded) return;
  res.writeHead(statusCode, {
    'Content-Type': contentType,
    'Content-Length': String(Buffer.byteLength(body)),
    ...(extraHeaders ?? {}),
  });
  res.end(body);
}

export function sendNoContent(
  res: ServerResponse,
  statusCode = 204,
  extraHeaders?: Record<string, string | string[]>,
): void {
  if (res.writableEnded) return;
  res.writeHead(statusCode, extraHeaders ?? {});
  res.end();
}

export function sendError(res: ServerResponse, err: unknown): void {
  if (res.writableEnded) return;

  if (err instanceof FailClosedError) {
    sendJson(res, err.statusCode, {
      error: err.code,
      message: err.message,
      envelope: err.envelope,
    });
    return;
  }
  if (err instanceof ClaimConflictError) {
    sendJson(res, err.statusCode, {
      error: err.code,
      message: err.message,
      holders: err.holders,
      envelope: err.envelope,
    });
    return;
  }
  if (err instanceof ResourceLeaseConflictError) {
    sendJson(res, err.statusCode, {
      error: err.code,
      message: err.message,
      holder: err.holder,
      envelope: err.envelope,
    });
    return;
  }
  if (err instanceof SanitizerViolationError) {
    sendJson(res, err.statusCode, {
      error: err.code,
      message: err.message,
      findings: err.findings,
    });
    return;
  }
  if (err instanceof RateLimitError) {
    sendJson(
      res,
      429,
      {
        error: err.code,
        message: err.message,
        retryAfterSec: err.retryAfterSec,
      },
      { 'Retry-After': String(err.retryAfterSec) },
    );
    return;
  }
  if (
    err instanceof UnauthorizedError ||
    err instanceof ForbiddenError ||
    err instanceof NotFoundError ||
    err instanceof ValidationError ||
    err instanceof SwarmError
  ) {
    sendJson(res, err.statusCode, {
      error: err.code,
      message: err.message,
      details: err.details,
    });
    return;
  }

  const message = err instanceof Error ? err.message : 'Internal server error';
  sendJson(res, 500, {
    error: 'INTERNAL_ERROR',
    message,
  });
}

export function parseRequestUrl(req: IncomingMessage, fallbackBase: string): URL {
  const host = req.headers.host || '127.0.0.1';
  const protoHeader = req.headers['x-forwarded-proto'];
  const proto =
    typeof protoHeader === 'string' && protoHeader.split(',')[0]?.trim()
      ? protoHeader.split(',')[0]!.trim()
      : fallbackBase.startsWith('https://')
        ? 'https'
        : 'http';
  try {
    return new URL(req.url || '/', `${proto}://${host}`);
  } catch {
    return new URL('/', fallbackBase);
  }
}

export function resolveExternalBaseUrl(
  req: IncomingMessage,
  configuredPublicUrl: string,
  fallbackUrl: string,
): string {
  if (configuredPublicUrl) {
    return configuredPublicUrl.replace(/\/+$/, '');
  }
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const hostStr = Array.isArray(host) ? host[0] : host;
  if (!hostStr) return fallbackUrl.replace(/\/+$/, '');
  const protoRaw = req.headers['x-forwarded-proto'];
  const proto =
    typeof protoRaw === 'string' && protoRaw.split(',')[0]?.trim()
      ? protoRaw.split(',')[0]!.trim()
      : 'http';
  return `${proto}://${hostStr}`.replace(/\/+$/, '');
}

export function parseIntParam(raw: string | null | undefined): number | undefined {
  if (raw === null || raw === undefined || raw.trim() === '') return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : undefined;
}

export function parseBoolParam(raw: string | null | undefined): boolean {
  if (!raw) return false;
  const v = raw.trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

export function extractClientIp(req: IncomingMessage): string {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    const first = xff.split(',')[0]?.trim();
    if (first) return first;
  }
  return req.socket?.remoteAddress || 'unknown';
}

export function isHttpsRequest(req: IncomingMessage, publicUrl = ''): boolean {
  const xfProto = req.headers['x-forwarded-proto'];
  if (typeof xfProto === 'string' && xfProto.split(',')[0]?.trim().toLowerCase() === 'https') {
    return true;
  }
  const sock = req.socket as { encrypted?: boolean } | undefined;
  if (sock?.encrypted) {
    return true;
  }
  if (publicUrl.toLowerCase().startsWith('https://')) {
    const host = req.headers.host || '';
    if (!host.startsWith('127.0.0.1') && !host.startsWith('localhost')) {
      return true;
    }
  }
  return false;
}

export function asNonEmptyString(val: unknown): string | undefined {
  if (typeof val !== 'string') return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
