import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { BlockList, isIP } from 'node:net';
import { dirname, join } from 'node:path';
import type { IncomingMessage } from 'node:http';
import { ValidationError } from '@agentswarm/core';

export interface ParsedCidr {
  canonical: string;
  address: string;
  prefix: number;
  family: 'ipv4' | 'ipv6';
}

export interface AllowlistState {
  enabled: boolean;
  staticCidrs: string[];
  dynamicCidrs: string[];
  effectiveCidrs: string[];
}

const TRUSTED_PROXY_NETS = (() => {
  const bl = new BlockList();
  bl.addSubnet('127.0.0.0', 8, 'ipv4');
  bl.addSubnet('10.0.0.0', 8, 'ipv4');
  bl.addSubnet('172.16.0.0', 12, 'ipv4');
  bl.addSubnet('192.168.0.0', 16, 'ipv4');
  bl.addSubnet('169.254.0.0', 16, 'ipv4');
  bl.addAddress('::1', 'ipv6');
  bl.addSubnet('fc00::', 7, 'ipv6');
  bl.addSubnet('fe80::', 10, 'ipv6');
  return bl;
})();

/**
 * Normalizes IPv4, IPv6, bracketed IPv6 (`[::1]`), and IPv4-mapped IPv6 (`::ffff:127.0.0.1`).
 */
export function normalizeIp(raw: string): string {
  let s = raw.trim().toLowerCase();
  if (!s) return '';
  if (s.startsWith('[') && s.endsWith(']')) {
    s = s.slice(1, -1);
  }
  const zoneIdx = s.indexOf('%');
  if (zoneIdx !== -1) {
    s = s.slice(0, zoneIdx);
  }
  if (s.startsWith('::ffff:')) {
    const v4Candidate = s.slice(7);
    if (isIP(v4Candidate) === 4) {
      return v4Candidate;
    }
  }
  return s;
}

/**
 * Validates and canonicalizes an IPv4/IPv6 address or CIDR entry.
 * Bare IPs are canonicalized to `/32` (IPv4) or `/128` (IPv6).
 */
export function parseCidr(raw: string): ParsedCidr {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new ValidationError('CIDR / IP entry cannot be empty');
  }
  const slashIdx = trimmed.indexOf('/');
  const rawAddr = slashIdx === -1 ? trimmed : trimmed.slice(0, slashIdx);
  const rawPrefix = slashIdx === -1 ? null : trimmed.slice(slashIdx + 1).trim();

  const addr = normalizeIp(rawAddr);
  const ipVer = isIP(addr);
  if (ipVer !== 4 && ipVer !== 6) {
    throw new ValidationError(`Invalid IP address in CIDR "${raw}"`);
  }
  const family: 'ipv4' | 'ipv6' = ipVer === 4 ? 'ipv4' : 'ipv6';
  const maxPrefix = family === 'ipv4' ? 32 : 128;

  let prefix = maxPrefix;
  if (rawPrefix !== null) {
    if (!/^\d{1,3}$/.test(rawPrefix)) {
      throw new ValidationError(`Invalid CIDR prefix "${rawPrefix}" in "${raw}"`);
    }
    prefix = Number.parseInt(rawPrefix, 10);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > maxPrefix) {
      throw new ValidationError(
        `CIDR prefix /${prefix} out of range [0..${maxPrefix}] in "${raw}"`,
      );
    }
  }

  return {
    canonical: `${addr}/${prefix}`,
    address: addr,
    prefix,
    family,
  };
}

export function isTrustedProxyAddress(rawIp: string): boolean {
  const ip = normalizeIp(rawIp);
  const ver = isIP(ip);
  if (ver === 4) return TRUSTED_PROXY_NETS.check(ip, 'ipv4');
  if (ver === 6) return TRUSTED_PROXY_NETS.check(ip, 'ipv6');
  return false;
}

/**
 * Anti-spoofing client IP resolver:
 * - ONLY inspects `X-Forwarded-For` when `trustProxy === true` AND `socket.remoteAddress`
 *   is a trusted loopback/private reverse-proxy address.
 * - Walks `X-Forwarded-For` right-to-left to pick the rightmost untrusted hop so an
 *   attacker cannot forge a leading `X-Forwarded-For: 127.0.0.1` to bypass allowlists/rate-limits.
 * - When `trustProxy === false`, ALWAYS ignores `X-Forwarded-For` and uses `socket.remoteAddress`.
 */
export function resolveClientIp(req: IncomingMessage, trustProxy: boolean): string {
  const remoteAddr = normalizeIp(req.socket?.remoteAddress || '');

  if (trustProxy && remoteAddr && isTrustedProxyAddress(remoteAddr)) {
    const xff = req.headers['x-forwarded-for'];
    const rawList = Array.isArray(xff) ? xff.join(',') : xff;
    if (typeof rawList === 'string' && rawList.trim()) {
      const hops = rawList
        .split(',')
        .map((h) => normalizeIp(h))
        .filter((h) => isIP(h) === 4 || isIP(h) === 6);

      if (hops.length > 0) {
        for (let i = hops.length - 1; i >= 0; i--) {
          const hop = hops[i]!;
          if (!isTrustedProxyAddress(hop)) {
            return hop;
          }
        }
        // All XFF hops are private/loopback (e.g. LAN behind reverse proxy) -> use leftmost client hop
        return hops[0]!;
      }
    }
  }

  return remoteAddr || 'unknown';
}

export function parseAllowIpsList(raw: string | readonly string[] | undefined): string[] {
  if (!raw) return [];
  const items = typeof raw === 'string' ? raw.split(/[\n,;]+/) : raw;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const parsed = parseCidr(trimmed);
    if (!seen.has(parsed.canonical)) {
      seen.add(parsed.canonical);
      out.push(parsed.canonical);
    }
  }
  return out;
}

export function cidrsAllowIp(cidrs: readonly string[], rawIp: string): boolean {
  if (cidrs.length === 0) return true;
  const ip = normalizeIp(rawIp);
  const ver = isIP(ip);
  if (ver !== 4 && ver !== 6) return false;
  const bl = new BlockList();
  for (const cidr of cidrs) {
    const parsed = parseCidr(cidr);
    bl.addSubnet(parsed.address, parsed.prefix, parsed.family);
  }
  return ver === 4 ? bl.check(ip, 'ipv4') : bl.check(ip, 'ipv6');
}

/**
 * Combines static `AGENTSWARM_ALLOW_IPS` / `ServerOptions.allowIps` with runtime dynamic
 * entries persisted in `dataDir/allowlist.json` for zero-restart teammate IP updates.
 */
export class IpAllowlistManager {
  private readonly filePath: string;
  private readonly staticCidrs: string[];
  private dynamicCidrs: string[] = [];
  private blockList: BlockList = new BlockList();

  constructor(dataDir: string, staticCidrs: readonly string[] = []) {
    this.filePath = join(dataDir, 'allowlist.json');
    this.staticCidrs = parseAllowIpsList(staticCidrs);
    this.loadDynamic();
    this.rebuildBlockList();
  }

  private loadDynamic(): void {
    if (!existsSync(this.filePath)) {
      this.dynamicCidrs = [];
      return;
    }
    try {
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as {
        cidrs?: unknown;
      };
      if (Array.isArray(raw.cidrs)) {
        this.dynamicCidrs = parseAllowIpsList(raw.cidrs.map((v) => String(v)));
      }
    } catch {
      this.dynamicCidrs = [];
    }
  }

  private persistDynamic(): void {
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true });
    const payload =
      JSON.stringify(
        {
          version: 1,
          updatedAt: new Date().toISOString(),
          cidrs: this.dynamicCidrs,
        },
        null,
        2,
      ) + '\n';
    const tmpPath = `${this.filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
    } catch {
      writeFileSync(tmpPath, payload, 'utf8');
    }
    renameSync(tmpPath, this.filePath);
    if (process.platform !== 'win32') {
      try {
        chmodSync(this.filePath, 0o600);
      } catch {
        // ignore chmod errors on restricted filesystems
      }
    }
  }

  private rebuildBlockList(): void {
    const bl = new BlockList();
    for (const cidr of this.getEffectiveCidrs()) {
      const parsed = parseCidr(cidr);
      bl.addSubnet(parsed.address, parsed.prefix, parsed.family);
    }
    this.blockList = bl;
  }

  getEffectiveCidrs(): string[] {
    return [...new Set([...this.staticCidrs, ...this.dynamicCidrs])];
  }

  isEnabled(): boolean {
    return this.staticCidrs.length > 0 || this.dynamicCidrs.length > 0;
  }

  isAllowed(rawIp: string): boolean {
    if (!this.isEnabled()) return true;
    const ip = normalizeIp(rawIp);
    const ver = isIP(ip);
    if (ver === 4) return this.blockList.check(ip, 'ipv4');
    if (ver === 6) return this.blockList.check(ip, 'ipv6');
    return false;
  }

  add(
    rawCidr: string,
    opts?: { includeCurrentIp?: boolean; clientIp?: string },
  ): {
    cidr: string;
    added: boolean;
    autoAddedClientCidr: string | null;
    state: AllowlistState;
  } {
    const parsed = parseCidr(rawCidr);
    const wasEmpty = !this.isEnabled();
    const already = this.dynamicCidrs.includes(parsed.canonical);
    const toAppend: string[] = [];

    if (!already) {
      toAppend.push(parsed.canonical);
    }

    let autoAddedClientCidr: string | null = null;
    if (wasEmpty && opts?.includeCurrentIp === true && opts.clientIp) {
      const normClientIp = normalizeIp(opts.clientIp);
      const clientVer = isIP(normClientIp);
      if (
        (clientVer === 4 || clientVer === 6) &&
        !cidrsAllowIp([parsed.canonical], normClientIp)
      ) {
        const clientParsed = parseCidr(normClientIp);
        if (
          clientParsed.canonical !== parsed.canonical &&
          !this.dynamicCidrs.includes(clientParsed.canonical)
        ) {
          toAppend.push(clientParsed.canonical);
          autoAddedClientCidr = clientParsed.canonical;
        }
      }
    }

    if (toAppend.length > 0) {
      this.dynamicCidrs = [...this.dynamicCidrs, ...toAppend];
      this.persistDynamic();
      this.rebuildBlockList();
    }

    return {
      cidr: parsed.canonical,
      added: !already,
      autoAddedClientCidr,
      state: this.getState(),
    };
  }

  remove(
    rawCidr: string,
    opts?: { clientIp?: string; force?: boolean },
  ): {
    cidr: string;
    removed: boolean;
    inStatic: boolean;
    state: AllowlistState;
  } {
    const parsed = parseCidr(rawCidr);
    const nextDynamic = this.dynamicCidrs.filter((c) => c !== parsed.canonical);
    const removed = nextDynamic.length !== this.dynamicCidrs.length;

    if (removed && opts?.force !== true && opts?.clientIp) {
      const normClientIp = normalizeIp(opts.clientIp);
      const clientVer = isIP(normClientIp);
      const nextEffective = [...new Set([...this.staticCidrs, ...nextDynamic])];
      if (
        (clientVer === 4 || clientVer === 6) &&
        nextEffective.length > 0 &&
        !cidrsAllowIp(nextEffective, normClientIp)
      ) {
        throw new ValidationError(
          `Self-lockout prevented: removing "${parsed.canonical}" would leave the allowlist active without matching your current IP (${normClientIp}). Add your IP first, remove all remaining entries, or pass force: true to override.`,
          {
            code: 'SELF_LOCKOUT_PREVENTED',
            clientIp: normClientIp,
            remainingCidrs: nextEffective,
          },
        );
      }
    }

    if (removed) {
      this.dynamicCidrs = nextDynamic;
      this.persistDynamic();
      this.rebuildBlockList();
    }
    return {
      cidr: parsed.canonical,
      removed,
      inStatic: this.staticCidrs.includes(parsed.canonical),
      state: this.getState(),
    };
  }

  getState(): AllowlistState {
    return {
      enabled: this.isEnabled(),
      staticCidrs: [...this.staticCidrs],
      dynamicCidrs: [...this.dynamicCidrs],
      effectiveCidrs: this.getEffectiveCidrs(),
    };
  }
}
