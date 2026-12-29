import type {
  SanitizerContext,
  SanitizerInspectResult,
  SanitizerMatch,
  SanitizerRedactResult,
  SanitizerRule,
} from '../types.js';

function escapeRegex(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function previewMatch(value: string): string {
  if (value.length <= 24) return value;
  return `${value.slice(0, 12)}...${value.slice(-8)}`;
}

/**
 * Built-in deterministic regex rules covering:
 * - Common secret/flag tokens (`flag{...}`, `CTF{...}`, `DEMOCTF{...}`, etc.)
 * - Private RFC1918 & loopback & link-local IPs / localhost:port
 * - Bearer tokens, JWTs, API keys, AgentSwarm tokens, inline credentials
 * - Windows, macOS, and Linux local user/home paths
 */
export const DEFAULT_SANITIZER_RULES: readonly SanitizerRule[] = [
  {
    id: 'secret_flag_braced',
    category: 'secret_flag',
    description: 'Braced secret/flag token detected',
    pattern: /\b(?:flag|[a-z0-9_-]{0,12}ctf|htb|qwb|hgame)\{[^\r\n{}]{2,200}\}/gi,
    replacement: '[REDACTED_SECRET]',
  },
  {
    id: 'jwt_token',
    category: 'secret_token',
    description: 'JWT credential detected',
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replacement: '[REDACTED_JWT]',
  },
  {
    id: 'bearer_header',
    category: 'secret_token',
    description: 'Bearer authorization token detected',
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
    replacement: 'Bearer [REDACTED_TOKEN]',
  },
  {
    id: 'api_key_prefixed',
    category: 'secret_token',
    description: 'API or service secret key detected',
    pattern: /\b(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{16,}|asw_[a-f0-9]{16,}|AIza[0-9A-Za-z_-]{30,})\b/g,
    replacement: '[REDACTED_API_KEY]',
  },
  {
    id: 'inline_secret_assignment',
    category: 'secret_token',
    description: 'Inline token/secret assignment detected',
    pattern: /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret[_-]?key|client[_-]?secret)\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{16,}["']?/gi,
    replacement: '[REDACTED_CREDENTIAL]',
  },
  {
    id: 'rfc1918_10',
    category: 'private_ip',
    description: 'RFC1918 10.0.0.0/8 private IP detected',
    pattern: /(?<![\d.])10(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}(?::\d{1,5})?(?![\d.])/g,
    replacement: '[REDACTED_INTERNAL_IP]',
  },
  {
    id: 'rfc1918_172',
    category: 'private_ip',
    description: 'RFC1918 172.16.0.0/12 private IP detected',
    pattern: /(?<![\d.])172\.(?:1[6-9]|2\d|3[01])(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){2}(?::\d{1,5})?(?![\d.])/g,
    replacement: '[REDACTED_INTERNAL_IP]',
  },
  {
    id: 'rfc1918_192',
    category: 'private_ip',
    description: 'RFC1918 192.168.0.0/16 private IP detected',
    pattern: /(?<![\d.])192\.168(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){2}(?::\d{1,5})?(?![\d.])/g,
    replacement: '[REDACTED_INTERNAL_IP]',
  },
  {
    id: 'loopback_ip',
    category: 'private_ip',
    description: 'Loopback IPv4/IPv6 or link-local IP detected',
    pattern: /(?<![\d.])(?:127(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}|169\.254(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){2})(?::\d{1,5})?(?![\d.])|\[::1\](?::\d{1,5})?|\blocalhost:\d{1,5}\b/gi,
    replacement: '[REDACTED_LOCAL_ENDPOINT]',
  },
  {
    id: 'windows_local_path',
    category: 'local_path',
    description: 'Windows local drive path detected',
    pattern: /\b[A-Za-z]:\\(?:Users|Documents and Settings|Windows|Program Files|Temp|work|src|Desktop|Downloads)[^\s"'`<>|)\]]*/gi,
    replacement: '[REDACTED_LOCAL_PATH]',
  },
  {
    id: 'windows_any_drive_path',
    category: 'local_path',
    description: 'Windows drive-rooted path detected',
    pattern: /\b[A-Za-z]:\\[^\s"'`<>|)\]]{2,}/g,
    replacement: '[REDACTED_LOCAL_PATH]',
  },
  {
    id: 'macos_home_path',
    category: 'local_path',
    description: 'macOS /Users home path detected',
    pattern: /\/Users\/[A-Za-z0-9._-]+(?:\/[^\s"'`<>|)\]]*)?/g,
    replacement: '[REDACTED_HOME_PATH]',
  },
  {
    id: 'linux_home_path',
    category: 'local_path',
    description: 'Linux /home or /root path detected',
    pattern: /(?:\/home\/[A-Za-z0-9._-]+|\/root)(?:\/[^\s"'`<>|)\]]*)?/g,
    replacement: '[REDACTED_HOME_PATH]',
  },
];

export const FILTER_EVENT_REDACTED = '[FILTER_EVENT_REDACTED]';

/**
 * Raw upstream safety-filter refusal boilerplate patterns stripped before persisting to
 * board messages or work reports so pasting an error never triggers cascading secondary
 * refusals in other strict-filter agents.
 */
export const FILTER_REFUSAL_PATTERNS: readonly RegExp[] = [
  /This request was blocked by [^\r\n.]{0,100}filters?\.?/gi,
  /Your request (?:was|has been) blocked by [^\r\n.]{0,100}(?:filters?|safety|policy)\.?/gi,
  /A response attempt was blocked(?:\s+(?:by|due to)[^\r\n.]{0,120})?\.?/gi,
  /The model(?:'s)? response was blocked[^\r\n.]{0,120}\.?/gi,
  /Response (?:was )?blocked (?:due to|by) [^\r\n.]{0,100}(?:safety|policy|filter|content)[^\r\n.]{0,60}\.?/gi,
  /Content (?:was )?(?:blocked|filtered) by (?:upstream |safety |content )?[^\r\n.]{0,80}(?:filters?|policy)\.?/gi,
  /\bPROHIBITED_CONTENT\b(?:\s*[:—-][^\r\n]{0,120})?/gi,
  /\bfinishReason\s*[:=]\s*["']?(?:SAFETY|PROHIBITED_CONTENT|BLOCKLIST|RECITATION)["']?/gi,
  /I cannot (?:assist with|fulfill|help with|provide|complete) this request (?:because|as|since) [^\r\n.]{0,140}(?:safety|policy|harmful|malicious|unauthorized|guidelines)[^\r\n.]{0,60}\.?/gi,
];

/**
 * Deterministic regex sanitizer gate for both KB auto-promotion checks (`inspect`)
 * and export redaction (`redact`), plus anti-cascade filter-refusal hygiene.
 */
export class Sanitizer {
  private readonly baseRules: SanitizerRule[];

  constructor(extraBaseRules: readonly SanitizerRule[] = []) {
    this.baseRules = [...DEFAULT_SANITIZER_RULES, ...extraBaseRules];
  }

  private buildRules(ctx?: SanitizerContext): SanitizerRule[] {
    const rules: SanitizerRule[] = [...this.baseRules];

    if (ctx?.extraRules) {
      rules.push(...ctx.extraRules);
    }

    if (ctx?.extraLiteralSecrets) {
      for (let i = 0; i < ctx.extraLiteralSecrets.length; i++) {
        const secret = ctx.extraLiteralSecrets[i]?.trim();
        if (!secret || secret.length < 4) continue;
        rules.push({
          id: `literal_secret_${i}`,
          category: 'secret_flag',
          description: 'Registered secret literal detected',
          pattern: new RegExp(escapeRegex(secret), 'g'),
          replacement: '[REDACTED_SECRET]',
        });
      }
    }

    if (ctx?.teammateNames) {
      const uniqueNames = new Set<string>();
      for (const rawName of ctx.teammateNames) {
        const clean = rawName.trim();
        if (clean.length < 2) continue;
        // Avoid matching generic system labels
        if (/^(?:system|admin|member|solver|verifier|advisor|distiller|user|root)$/i.test(clean)) {
          continue;
        }
        uniqueNames.add(clean);
      }

      let idx = 0;
      for (const name of uniqueNames) {
        const escaped = escapeRegex(name);
        // Use ASCII word boundaries for ASCII names, direct match for non-ASCII (e.g. CJK names)
        const isAsciiWord = /^[A-Za-z0-9._-]+$/.test(name);
        const pattern = isAsciiWord
          ? new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, 'gi')
          : new RegExp(escaped, 'g');
        rules.push({
          id: `teammate_name_${idx++}`,
          category: 'teammate_name',
          description: `Teammate identifier detected`,
          pattern,
          replacement: '[REDACTED_MEMBER]',
        });
      }
    }

    return rules;
  }

  inspect(text: string, ctx?: SanitizerContext): SanitizerInspectResult {
    if (!text) return { clean: true, findings: [] };
    const rules = this.buildRules(ctx);
    const findings: SanitizerMatch[] = [];

    for (const rule of rules) {
      const flags = rule.pattern.flags.includes('g')
        ? rule.pattern.flags
        : `${rule.pattern.flags}g`;
      const re = new RegExp(rule.pattern.source, flags);
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        if (m[0].length === 0) {
          re.lastIndex++;
          continue;
        }
        findings.push({
          ruleId: rule.id,
          category: rule.category,
          description: rule.description,
          matchedPreview: previewMatch(m[0]),
          index: m.index,
        });
      }
    }

    return {
      clean: findings.length === 0,
      findings,
    };
  }

  inspectMany(texts: readonly (string | null | undefined)[], ctx?: SanitizerContext): SanitizerInspectResult {
    const allFindings: SanitizerMatch[] = [];
    for (const text of texts) {
      if (!text) continue;
      const res = this.inspect(text, ctx);
      allFindings.push(...res.findings);
    }
    return {
      clean: allFindings.length === 0,
      findings: allFindings,
    };
  }

  redact(text: string, ctx?: SanitizerContext): SanitizerRedactResult {
    if (!text) return { redacted: text, findings: [], changed: false };
    const rules = this.buildRules(ctx);
    const findings: SanitizerMatch[] = [];
    let current = text;

    for (const rule of rules) {
      const flags = rule.pattern.flags.includes('g')
        ? rule.pattern.flags
        : `${rule.pattern.flags}g`;
      const re = new RegExp(rule.pattern.source, flags);
      current = current.replace(re, (matched, ...args) => {
        const offset = typeof args[args.length - 2] === 'number' ? (args[args.length - 2] as number) : 0;
        findings.push({
          ruleId: rule.id,
          category: rule.category,
          description: rule.description,
          matchedPreview: previewMatch(matched),
          index: offset,
        });
        return rule.replacement;
      });
    }

    return {
      redacted: current,
      findings,
      changed: current !== text,
    };
  }

  /**
   * Detects and strips raw upstream safety-filter refusal boilerplate, replacing it with
   * `[FILTER_EVENT_REDACTED]` to prevent cascading secondary refusals across strict-filter agents.
   */
  stripFilterRefusalBoilerplate(text: string): {
    text: string;
    stripped: boolean;
    count: number;
  } {
    if (!text) return { text, stripped: false, count: 0 };
    let current = text;
    let count = 0;

    for (const pattern of FILTER_REFUSAL_PATTERNS) {
      const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
      const re = new RegExp(pattern.source, flags);
      current = current.replace(re, () => {
        count++;
        return FILTER_EVENT_REDACTED;
      });
    }

    if (count > 0) {
      current = current.replace(/(?:\[FILTER_EVENT_REDACTED\]\s*){2,}/g, `${FILTER_EVENT_REDACTED} `).trim();
    }

    return {
      text: current,
      stripped: count > 0,
      count,
    };
  }
}
