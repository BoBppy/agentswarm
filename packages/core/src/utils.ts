import { createHash, randomBytes, randomUUID } from 'node:crypto';

export function newId(prefix?: string): string {
  const raw = randomUUID().replace(/-/g, '').slice(0, 16);
  return prefix ? `${prefix}_${raw}` : raw;
}

export function generateToken(prefix = 'asw'): string {
  return `${prefix}_${randomBytes(24).toString('hex')}`;
}

export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

export function nowIso(now?: Date | number): string {
  if (now instanceof Date) return now.toISOString();
  if (typeof now === 'number') return new Date(now).toISOString();
  return new Date().toISOString();
}

export function addSecondsIso(base: Date | string | number, seconds: number): string {
  const ms =
    base instanceof Date
      ? base.getTime()
      : typeof base === 'number'
        ? base
        : Date.parse(base);
  return new Date(ms + seconds * 1000).toISOString();
}

export function secondsRemaining(expiresAt: string, nowMs = Date.now()): number {
  const diff = Math.ceil((Date.parse(expiresAt) - nowMs) / 1000);
  return Math.max(0, diff);
}

export function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function parseCsvOrArray(input?: string | readonly string[] | null): string[] {
  if (!input) return [];
  const rawList: readonly string[] = typeof input === 'string' ? input.split(/[\n,;]+/) : input;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of rawList) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

/**
 * Normalizes a title or slug to a canonical hyphenated slug:
 * `kyber-drift`, `kyber_drift`, `Kyber Drift` -> `kyber-drift`.
 * Preserves Unicode letters/digits (e.g. CJK) so Chinese titles normalize deterministically.
 */
export function normalizeSlug(raw: string): string {
  const normalized = raw
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/[\s_./:]+/g, '-')
    .replace(/[^\p{L}\p{N}-]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return normalized || 'item';
}

/**
 * Normalizes endpoints such as:
 * - `http://10.0.0.5:8080/login` -> `10.0.0.5:8080`
 * - `https://chall.example.com/` -> `chall.example.com:443`
 * - `nc 10.0.0.5 1337` -> `10.0.0.5:1337`
 * - `tcp://10.0.0.5:1337` -> `10.0.0.5:1337`
 * - `10.0.0.5:1337` -> `10.0.0.5:1337`
 */
export function normalizeEndpoint(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';

  // Handle `nc host port`, `ncat host port`, `socat ...`
  const ncMatch = /^(?:nc|ncat|netcat|telnet)\s+(?:-[^\s]+\s+)*([^\s:]+)\s+(\d{1,5})\b/i.exec(
    trimmed,
  );
  if (ncMatch && ncMatch[1] && ncMatch[2]) {
    return `${ncMatch[1].toLowerCase()}:${ncMatch[2]}`;
  }

  // Handle full URL with scheme
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      const host = u.hostname.toLowerCase();
      const port =
        u.port ||
        (u.protocol === 'https:' || u.protocol === 'wss:'
          ? '443'
          : u.protocol === 'http:' || u.protocol === 'ws:'
            ? '80'
            : '');
      return port ? `${host}:${port}` : host;
    } catch {
      // Fallback below
    }
  }

  // Handle `host:port/optional/path` or `host port`
  const hostPortMatch = /^([a-zA-Z0-9._-]+|\[[0-9a-fA-F:]+\]):(\d{1,5})(?:\/.*)?$/.exec(
    trimmed,
  );
  if (hostPortMatch && hostPortMatch[1] && hostPortMatch[2]) {
    return `${hostPortMatch[1].toLowerCase()}:${hostPortMatch[2]}`;
  }

  const spacePair = /^([a-zA-Z0-9._-]+)\s+(\d{1,5})$/.exec(trimmed);
  if (spacePair && spacePair[1] && spacePair[2]) {
    return `${spacePair[1].toLowerCase()}:${spacePair[2]}`;
  }

  return trimmed.toLowerCase().replace(/\/+$/, '');
}

const GENERIC_ATTACHMENT_NAMES = new Set([
  'readme',
  'readme.md',
  'readme.txt',
  'dockerfile',
  'docker-compose.yml',
  'docker-compose.yaml',
  'compose.yml',
  'compose.yaml',
  'makefile',
  'requirements.txt',
  'package.json',
  'flag',
  'flag.txt',
  'start.sh',
  'run.sh',
  'entrypoint.sh',
  'attachment.zip',
  'chall.zip',
  'challenge.zip',
  'dist.zip',
  'source.zip',
]);

export function isGenericAttachmentName(name: string): boolean {
  const base = name.replace(/\\/g, '/').split('/').pop()?.trim().toLowerCase() ?? '';
  return GENERIC_ATTACHMENT_NAMES.has(base);
}

export function normalizeAttachmentBaseName(name: string): string {
  return (name.replace(/\\/g, '/').split('/').pop() ?? name).trim().toLowerCase();
}

/**
 * Computes normalized Dice similarity over tokens and character bigrams [0, 1].
 */
export function titleSimilarity(a: string, b: string): number {
  const na = normalizeSlug(a).replace(/-/g, '');
  const nb = normalizeSlug(b).replace(/-/g, '');
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  if (na.length >= 4 && nb.length >= 4 && (na.includes(nb) || nb.includes(na))) {
    const ratio = Math.min(na.length, nb.length) / Math.max(na.length, nb.length);
    return Math.max(0.75, ratio);
  }
  const bigrams = (s: string): Set<string> => {
    const set = new Set<string>();
    if (s.length < 2) {
      set.add(s);
      return set;
    }
    for (let i = 0; i < s.length - 1; i++) {
      set.add(s.slice(i, i + 2));
    }
    return set;
  };
  const sa = bigrams(na);
  const sb = bigrams(nb);
  let overlap = 0;
  for (const bg of sa) {
    if (sb.has(bg)) overlap++;
  }
  return (2 * overlap) / (sa.size + sb.size);
}

const CJK_CHAR_RE = /[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/;

/**
 * Deterministic token estimator calibrated for mixed English + CJK text.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjkCount = 0;
  let otherCount = 0;
  for (const ch of text) {
    if (CJK_CHAR_RE.test(ch)) {
      cjkCount++;
    } else {
      otherCount++;
    }
  }
  return Math.ceil(cjkCount / 1.5 + otherCount / 4);
}

/**
 * Truncates text cleanly so estimated tokens stay within maxTokens.
 */
export function truncateToTokens(
  text: string,
  maxTokens: number,
  suffix = '\n...[truncated]',
): { text: string; truncated: boolean; estimatedTokens: number } {
  const current = estimateTokens(text);
  if (current <= maxTokens) {
    return { text, truncated: false, estimatedTokens: current };
  }
  const suffixTokens = estimateTokens(suffix);
  const targetTokens = Math.max(10, maxTokens - suffixTokens);

  let accTokens = 0;
  let cutIndex = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    accTokens += CJK_CHAR_RE.test(ch) ? 1 / 1.5 : 0.25;
    if (accTokens >= targetTokens) {
      cutIndex = i;
      break;
    }
    cutIndex = i + 1;
  }
  const sliced = text.slice(0, cutIndex).trimEnd() + suffix;
  return {
    text: sliced,
    truncated: true,
    estimatedTokens: estimateTokens(sliced),
  };
}

/**
 * Clamps a 3-layer Stele field (title <= 60c, summary <= 160c).
 */
export function clampSteleText(text: string, maxChars: number): {
  value: string;
  overflowed: boolean;
} {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= maxChars) {
    return { value: singleLine, overflowed: false };
  }
  return {
    value: `${singleLine.slice(0, Math.max(1, maxChars - 3)).trimEnd()}...`,
    overflowed: true,
  };
}

/**
 * Parses @mentions, @#channel mentions, and #seq references from board message body,
 * strictly ignoring fenced code blocks (```...```) and inline code spans (`...`).
 */
export function parseMentions(body: string): {
  mentions: string[];
  channelMentions: string[];
  replyToSeqs: number[];
} {
  // Strip fenced code blocks first, then inline code spans
  const stripped = body
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/`[^`\n]*`/g, ' ');

  const mentionsSet = new Set<string>();
  const channelSet = new Set<string>();
  const seqSet = new Set<number>();

  // @#channel
  for (const m of stripped.matchAll(/(?:^|[\s([{"'])@#([a-zA-Z0-9_-]{1,40})\b/g)) {
    if (m[1]) channelSet.add(m[1].toLowerCase());
  }

  // @name or @all (not preceded by word char so emails like foo@bar.com are ignored)
  for (const m of stripped.matchAll(/(?:^|[^a-zA-Z0-9._-])@([a-zA-Z0-9][a-zA-Z0-9._-]{0,39})\b/g)) {
    if (m[1]) mentionsSet.add(m[1].toLowerCase());
  }

  // #123 sequence references (not preceded by word char, @, or &)
  for (const m of stripped.matchAll(/(?:^|[^a-zA-Z0-9_@&#])#(\d{1,10})\b/g)) {
    const num = Number.parseInt(m[1] ?? '', 10);
    if (Number.isFinite(num) && num > 0) {
      seqSet.add(num);
    }
  }

  return {
    mentions: [...mentionsSet],
    channelMentions: [...channelSet],
    replyToSeqs: [...seqSet].sort((a, b) => a - b),
  };
}

const CJK_RUN_RE = /[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]+/g;
const ASCII_TOKEN_RE = /[a-z0-9]+(?:[_-][a-z0-9]+)*/g;

/**
 * Deterministic CJK + ASCII tokenizer for SQLite FTS5 indexing (zero native extensions).
 * - Lowercases NFKC text.
 * - Extracts ASCII alphanumeric tokens AND splits hyphen/underscore sub-tokens.
 * - Splits every CJK run into both individual unigrams AND overlapping bigrams.
 */
export function tokenizeForFts(text: string): string {
  if (!text) return '';
  const norm = text.normalize('NFKC').toLowerCase();
  const tokens: string[] = [];

  // Extract ASCII tokens & sub-tokens
  for (const m of norm.matchAll(ASCII_TOKEN_RE)) {
    const full = m[0];
    if (!full) continue;
    const normalizedCompound = full.replace(/-/g, '_');
    tokens.push(normalizedCompound);
    if (full.includes('-') || full.includes('_')) {
      for (const part of full.split(/[-_]+/)) {
        if (part.length > 0 && part !== normalizedCompound) {
          tokens.push(part);
        }
      }
    }
  }

  // Extract CJK unigrams + bigrams
  for (const m of norm.matchAll(CJK_RUN_RE)) {
    const run = m[0];
    const chars = Array.from(run);
    for (let i = 0; i < chars.length; i++) {
      tokens.push(chars[i]!);
      if (i + 1 < chars.length) {
        tokens.push(`${chars[i]!}${chars[i + 1]!}`);
      }
    }
  }

  return tokens.join(' ');
}

/**
 * Builds a safe FTS5 MATCH expression from raw user/agent search query (CJK + ASCII).
 * Never throws FTS5 syntax errors on punctuation or operators.
 * For CJK runs of length >= 2, uses bigrams to maximize BM25 precision without unigram noise.
 */
export function buildFtsQuery(rawQuery: string): string {
  const norm = rawQuery.normalize('NFKC').toLowerCase().trim();
  if (!norm) return '';

  const clauses: string[] = [];
  const seen = new Set<string>();

  const pushTerm = (term: string, prefix = false): void => {
    const safe = term.replace(/"/g, '');
    if (!safe) return;
    const expr = prefix ? `"${safe}"*` : `"${safe}"`;
    if (!seen.has(expr)) {
      seen.add(expr);
      clauses.push(expr);
    }
  };

  // ASCII terms
  for (const m of norm.matchAll(ASCII_TOKEN_RE)) {
    const full = m[0];
    if (!full) continue;
    const normalizedCompound = full.replace(/-/g, '_');
    pushTerm(normalizedCompound, normalizedCompound.length >= 3);
    if (full.includes('-') || full.includes('_')) {
      for (const part of full.split(/[-_]+/)) {
        if (part.length >= 2) {
          pushTerm(part, part.length >= 3);
        }
      }
    }
  }

  // CJK terms: bigrams for len >= 2, unigram for len === 1
  for (const m of norm.matchAll(CJK_RUN_RE)) {
    const chars = Array.from(m[0]);
    if (chars.length === 1) {
      pushTerm(chars[0]!);
    } else {
      for (let i = 0; i < chars.length - 1; i++) {
        pushTerm(`${chars[i]!}${chars[i + 1]!}`);
      }
    }
  }

  return clauses.join(' OR ');
}
