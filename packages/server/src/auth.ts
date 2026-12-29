import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { IncomingMessage } from 'node:http';
import {
  ForbiddenError,
  UnauthorizedError,
  type Member,
  type MemberRole,
  type SwarmEngine,
} from '@agentswarm/core';
import { isHttpsRequest, RateLimitError } from './httpUtils.js';
import { resolveClientIp } from './ipAllowlist.js';

export const SESSION_COOKIE_NAME = 'agentswarm_session';
export const DEFAULT_AUTH_RATE_LIMIT_MAX = 20;
export const DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS = 60_000;
export const DEFAULT_SESSION_TTL_HOURS = 168; // 7 days

export interface AuthContext {
  member: Member;
  via: 'bearer' | 'cookie' | 'query_token';
}

export interface AuthRateLimitOptions {
  disabled?: boolean;
  maxFailures?: number;
  windowMs?: number;
  trustProxy?: boolean;
}

export interface AuthServiceOptions extends AuthRateLimitOptions {
  edgeSecret?: string;
  sessionTtlHours?: number;
}

/**
 * Derives a compact non-secret binding hash for an edge gate secret embedded in signed cookies.
 * Rotating `edgeSecret` immediately changes this hash and invalidates previously issued cookies.
 */
export function computeEdgeGateHash(edgeSecret: string): string {
  return createHash('sha256').update(edgeSecret, 'utf8').digest('hex').slice(0, 16);
}

/**
 * Derives a non-secret public TOFU server fingerprint from `serverSecret`.
 * Never exposes or reverses the raw HMAC secret.
 */
export function deriveServerFingerprint(serverSecret: string): string {
  return createHash('sha256')
    .update(`agentswarm-fp:${serverSecret}`)
    .digest('hex')
    .slice(0, 32);
}

/**
 * Constant-time UTF-8 string comparison via SHA-256 digests so secret length never leaks.
 */
export function timingSafeSecretEqual(provided: string, expected: string): boolean {
  const a = createHash('sha256').update(provided, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}

/**
 * Lightweight per-IP sliding-window auth failure rate limiter (default 20 failures / 60s -> 429).
 */
export class AuthFailureRateLimiter {
  private readonly buckets = new Map<string, number[]>();
  private readonly maxFailures: number;
  private readonly windowMs: number;
  private readonly disabled: boolean;
  private readonly trustProxy: boolean;

  constructor(opts: AuthRateLimitOptions = {}) {
    this.disabled = Boolean(opts.disabled);
    this.maxFailures = Math.max(1, opts.maxFailures ?? DEFAULT_AUTH_RATE_LIMIT_MAX);
    this.windowMs = Math.max(1000, opts.windowMs ?? DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS);
    this.trustProxy = Boolean(opts.trustProxy);
  }

  private prune(ip: string, nowMs: number): number[] {
    const existing = this.buckets.get(ip);
    if (!existing) return [];
    const cutoff = nowMs - this.windowMs;
    const active = existing.filter((t) => t > cutoff);
    if (active.length === 0) {
      this.buckets.delete(ip);
    } else {
      this.buckets.set(ip, active);
    }
    return active;
  }

  assertAllowed(req: IncomingMessage, nowMs = Date.now()): void {
    if (this.disabled) return;
    const ip = resolveClientIp(req, this.trustProxy);
    const active = this.prune(ip, nowMs);
    if (active.length >= this.maxFailures) {
      const retryAfterSec = Math.max(1, Math.ceil(this.windowMs / 1000));
      throw new RateLimitError(
        `Too many authentication failures from ${ip}; retry after ${retryAfterSec}s`,
        retryAfterSec,
      );
    }
  }

  recordFailure(req: IncomingMessage, nowMs = Date.now()): void {
    if (this.disabled) return;
    const ip = resolveClientIp(req, this.trustProxy);
    // Bound map cardinality defensively
    if (this.buckets.size > 4096 && !this.buckets.has(ip)) {
      const firstKey = this.buckets.keys().next().value;
      if (firstKey !== undefined) this.buckets.delete(firstKey);
    }
    const active = this.prune(ip, nowMs);
    active.push(nowMs);
    this.buckets.set(ip, active);
  }
}

interface CookiePayload {
  memberId: string;
  tokenPrefix: string;
  iat: number;
  gateHash?: string;
}

/**
 * Loads or generates a persistent 32-byte HMAC secret inside `dataDir/.server_secret`
 * so HttpOnly Web cookies and signed artifact URLs remain deterministic across restarts.
 */
export function loadOrCreateServerSecret(dataDir: string): string {
  mkdirSync(dataDir, { recursive: true });
  const secretPath = join(dataDir, '.server_secret');
  if (existsSync(secretPath)) {
    const existing = readFileSync(secretPath, 'utf8').trim();
    if (existing.length >= 32) {
      return existing;
    }
  }
  const generated = randomBytes(32).toString('hex');
  try {
    writeFileSync(secretPath, `${generated}\n`, { mode: 0o600 });
  } catch {
    // Fallback if filesystem does not support POSIX mode bits
    writeFileSync(secretPath, `${generated}\n`);
  }
  return generated;
}

export class AuthService {
  readonly serverFingerprint: string;
  readonly rateLimiter: AuthFailureRateLimiter;
  readonly sessionTtlMs: number;
  readonly sessionMaxAgeSec: number;
  private readonly edgeSecret: string;

  constructor(
    private readonly engine: SwarmEngine,
    private readonly secret: string,
    private readonly publicUrl: string,
    opts: AuthServiceOptions = {},
  ) {
    this.serverFingerprint = deriveServerFingerprint(secret);
    this.rateLimiter = new AuthFailureRateLimiter(opts);
    this.edgeSecret = opts.edgeSecret?.trim() || '';
    const ttlHours =
      opts.sessionTtlHours !== undefined &&
      Number.isFinite(opts.sessionTtlHours) &&
      opts.sessionTtlHours > 0
        ? opts.sessionTtlHours
        : DEFAULT_SESSION_TTL_HOURS;
    this.sessionTtlMs = Math.max(1, Math.round(ttlHours * 3600 * 1000));
    this.sessionMaxAgeSec = Math.max(1, Math.floor(this.sessionTtlMs / 1000));
  }

  get edgeGateEnabled(): boolean {
    return this.edgeSecret.length > 0;
  }

  verifyEdgeGateSecret(candidate: string | undefined): boolean {
    if (!this.edgeSecret) return true;
    const provided = candidate?.trim() ?? '';
    if (!provided) return false;
    return timingSafeSecretEqual(provided, this.edgeSecret);
  }

  private sign(input: string): string {
    return createHmac('sha256', this.secret).update(input).digest('hex');
  }

  private safeEqualHex(a: string, b: string): boolean {
    if (a.length !== b.length) return false;
    try {
      const ba = Buffer.from(a, 'hex');
      const bb = Buffer.from(b, 'hex');
      if (ba.length !== bb.length || ba.length === 0) return false;
      return timingSafeEqual(ba, bb);
    } catch {
      return false;
    }
  }

  createSessionCookieValue(member: Member, nowMs = Date.now()): string {
    const payload: CookiePayload = {
      memberId: member.id,
      tokenPrefix: member.tokenPrefix,
      iat: nowMs,
      ...(this.edgeSecret ? { gateHash: computeEdgeGateHash(this.edgeSecret) } : {}),
    };
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = this.sign(`cookie:${encoded}`);
    return `${encoded}.${sig}`;
  }

  buildSetCookieHeader(member: Member, req: IncomingMessage): string {
    const value = this.createSessionCookieValue(member);
    const isSecure = this.isSecureRequest(req);
    const parts = [
      `${SESSION_COOKIE_NAME}=${value}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      `Max-Age=${this.sessionMaxAgeSec}`,
    ];
    if (isSecure) {
      parts.push('Secure');
    }
    return parts.join('; ');
  }

  buildClearCookieHeader(req: IncomingMessage): string {
    const isSecure = this.isSecureRequest(req);
    const parts = [
      `${SESSION_COOKIE_NAME}=`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      'Max-Age=0',
    ];
    if (isSecure) {
      parts.push('Secure');
    }
    return parts.join('; ');
  }

  private isSecureRequest(req: IncomingMessage): boolean {
    return isHttpsRequest(req, this.publicUrl);
  }

  private parseCookies(cookieHeader: string | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    if (!cookieHeader) return out;
    for (const part of cookieHeader.split(';')) {
      const idx = part.indexOf('=');
      if (idx <= 0) continue;
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      if (k) out[k] = v;
    }
    return out;
  }

  private authenticateCookieValue(rawCookie: string, nowMs = Date.now()): Member | null {
    const dotIdx = rawCookie.lastIndexOf('.');
    if (dotIdx <= 0) return null;
    const encoded = rawCookie.slice(0, dotIdx);
    const sig = rawCookie.slice(dotIdx + 1);
    const expected = this.sign(`cookie:${encoded}`);
    if (!this.safeEqualHex(sig, expected)) return null;

    let parsed: CookiePayload;
    try {
      parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as CookiePayload;
    } catch {
      return null;
    }
    if (!parsed.memberId || !parsed.tokenPrefix) return null;

    // Enforce server-side absolute cookie expiry based on signed iat
    if (
      typeof parsed.iat !== 'number' ||
      !Number.isFinite(parsed.iat) ||
      parsed.iat <= 0 ||
      nowMs - parsed.iat > this.sessionTtlMs
    ) {
      return null;
    }

    // When edgeSecret is active, require a matching gateHash claim inside the signed cookie
    if (this.edgeSecret) {
      if (
        typeof parsed.gateHash !== 'string' ||
        parsed.gateHash.length === 0 ||
        !timingSafeSecretEqual(parsed.gateHash, computeEdgeGateHash(this.edgeSecret))
      ) {
        return null;
      }
    }

    const member = this.engine.members.getById(parsed.memberId);
    if (!member || member.revokedAt !== null) return null;
    // Immediately invalidate session cookies if token was rotated
    if (member.tokenPrefix !== parsed.tokenPrefix) return null;
    return member;
  }

  /**
   * Checks whether an incoming request carries a valid signed HttpOnly session cookie
   * whose embedded `gateHash` matches the currently active `edgeSecret` (and is unexpired
   * and belongs to a non-revoked member).
   */
  hasValidEdgeGateCookie(req: IncomingMessage, nowMs = Date.now()): boolean {
    if (!this.edgeSecret) return true;
    const cookies = this.parseCookies(req.headers.cookie);
    const cookieVal = cookies[SESSION_COOKIE_NAME];
    if (!cookieVal) return false;
    return this.authenticateCookieValue(cookieVal, nowMs) !== null;
  }

  /**
   * Authenticates an incoming HTTP request using Bearer header, HttpOnly Cookie,
   * or (only when `allowQueryToken` is true, e.g., SSE EventSource) `?token=` query param.
   */
  authenticate(
    req: IncomingMessage,
    url: URL,
    opts: { allowQueryToken?: boolean; trackFailures?: boolean } = {},
  ): AuthContext | null {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.trim()) {
      const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
      if (match && match[1]) {
        const member = this.engine.authenticateToken(match[1].trim());
        if (member) {
          return { member, via: 'bearer' };
        }
        if (opts.trackFailures !== false) {
          this.rateLimiter.recordFailure(req);
        }
        return null;
      }
      if (opts.trackFailures !== false) {
        this.rateLimiter.recordFailure(req);
      }
      return null;
    }

    const cookies = this.parseCookies(req.headers.cookie);
    const cookieVal = cookies[SESSION_COOKIE_NAME];
    if (cookieVal) {
      const member = this.authenticateCookieValue(cookieVal);
      if (member) {
        return { member, via: 'cookie' };
      }
    }

    if (opts.allowQueryToken) {
      const qToken = url.searchParams.get('token');
      if (qToken && qToken.trim()) {
        const member = this.engine.authenticateToken(qToken.trim());
        if (member) {
          return { member, via: 'query_token' };
        }
        if (opts.trackFailures !== false) {
          this.rateLimiter.recordFailure(req);
        }
      }
    }

    return null;
  }

  requireAuth(
    req: IncomingMessage,
    url: URL,
    opts: { allowQueryToken?: boolean } = {},
  ): AuthContext {
    this.rateLimiter.assertAllowed(req);
    const auth = this.authenticate(req, url, { ...opts, trackFailures: true });
    if (!auth) {
      throw new UnauthorizedError('Authentication required (Bearer token or valid session cookie)');
    }
    this.enforceCsrfForCookieMutation(req, auth);
    return auth;
  }

  /**
   * Rejects cross-origin mutating cookie requests unless `X-Requested-With` is present
   * or the request Origin / Referer strictly matches same-origin.
   */
  enforceCsrfForCookieMutation(req: IncomingMessage, auth: AuthContext): void {
    if (auth.via !== 'cookie') return;
    const method = (req.method || 'GET').toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return;

    const xrw = req.headers['x-requested-with'];
    if (typeof xrw === 'string' && xrw.trim().length > 0) {
      return;
    }

    const allowedHosts = new Set<string>();
    const reqHost = req.headers.host?.trim().toLowerCase();
    if (reqHost) allowedHosts.add(reqHost);
    const xfHost = req.headers['x-forwarded-host'];
    if (typeof xfHost === 'string' && xfHost.trim()) {
      allowedHosts.add(xfHost.split(',')[0]!.trim().toLowerCase());
    }
    if (this.publicUrl) {
      try {
        allowedHosts.add(new URL(this.publicUrl).host.toLowerCase());
      } catch {
        // ignore invalid publicUrl
      }
    }

    const originHeader = req.headers.origin;
    if (typeof originHeader === 'string' && originHeader.trim()) {
      if (originHeader.trim().toLowerCase() === 'null') {
        throw new ForbiddenError('Cross-origin cookie mutation blocked (null Origin)');
      }
      try {
        const originHost = new URL(originHeader).host.toLowerCase();
        if (!allowedHosts.has(originHost)) {
          throw new ForbiddenError(
            `Cross-origin cookie mutation blocked (Origin "${originHost}" != Host)`,
          );
        }
        return;
      } catch (err) {
        if (err instanceof ForbiddenError) throw err;
        throw new ForbiddenError('Cross-origin cookie mutation blocked (invalid Origin)');
      }
    }

    const secFetchSite = req.headers['sec-fetch-site'];
    if (typeof secFetchSite === 'string' && secFetchSite.trim().toLowerCase() === 'cross-site') {
      throw new ForbiddenError('Cross-site cookie mutation blocked');
    }

    const refererHeader = req.headers.referer;
    if (typeof refererHeader === 'string' && refererHeader.trim()) {
      try {
        const refHost = new URL(refererHeader).host.toLowerCase();
        if (!allowedHosts.has(refHost)) {
          throw new ForbiddenError(
            `Cross-origin cookie mutation blocked (Referer "${refHost}" != Host)`,
          );
        }
      } catch (err) {
        if (err instanceof ForbiddenError) throw err;
        throw new ForbiddenError('Cross-origin cookie mutation blocked (invalid Referer)');
      }
    }
  }

  requireRole(auth: AuthContext, allowed: readonly MemberRole[]): void {
    if (!allowed.includes(auth.member.role)) {
      throw new ForbiddenError(
        `Role "${auth.member.role}" is not permitted for this operation (requires: ${allowed.join(' | ')})`,
      );
    }
  }

  requireWritable(auth: AuthContext): void {
    this.requireRole(auth, ['admin', 'member']);
  }

  requireAdmin(auth: AuthContext): void {
    this.requireRole(auth, ['admin']);
  }

  // ==========================================================================
  // Short-Lived HMAC Signed Artifact Download URLs
  // ==========================================================================

  signArtifactDownloadUrl(baseUrl: string, artifactId: string, ttlSec = 900): string {
    const exp = Date.now() + ttlSec * 1000;
    const sig = this.sign(`artifact:${artifactId}:${exp}`);
    const cleanBase = baseUrl.replace(/\/+$/, '');
    return `${cleanBase}/api/v1/artifacts/${encodeURIComponent(artifactId)}/download?exp=${exp}&sig=${sig}`;
  }

  verifyArtifactDownloadSignature(artifactId: string, url: URL): boolean {
    const expRaw = url.searchParams.get('exp');
    const sig = url.searchParams.get('sig');
    if (!expRaw || !sig) return false;
    const exp = Number.parseInt(expRaw, 10);
    if (!Number.isFinite(exp) || exp < Date.now()) {
      return false;
    }
    const expected = this.sign(`artifact:${artifactId}:${exp}`);
    return this.safeEqualHex(sig, expected);
  }
}
