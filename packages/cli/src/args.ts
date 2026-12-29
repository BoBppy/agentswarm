export interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean>;
  passthrough: string[];
  hasPassthroughSeparator: boolean;
}

export interface ParseOptions {
  booleanFlags?: readonly string[];
  valueFlags?: readonly string[];
}

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliUsageError';
  }
}

/**
 * Zero-dependency CLI argument parser supporting:
 * - `--flag value` and `--flag=value`
 * - boolean flags (`--dry-run`, `--no-skills`, `--help`, `-h`, etc.)
 * - `--` separator (everything after `--` is returned verbatim in `passthrough`)
 */
export function parseArgs(argv: readonly string[], options: ParseOptions = {}): ParsedArgs {
  const boolSet = new Set<string>([
    'help',
    'h',
    'version',
    'v',
    ...(options.booleanFlags ?? []),
  ]);
  const valueSet = new Set<string>(options.valueFlags ?? []);

  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const passthrough: string[] = [];
  let hasPassthroughSeparator = false;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;

    if (token === '--') {
      hasPassthroughSeparator = true;
      for (let j = i + 1; j < argv.length; j++) {
        passthrough.push(argv[j]!);
      }
      break;
    }

    if (token === '-h') {
      flags['help'] = true;
      continue;
    }
    if (token === '-v') {
      flags['version'] = true;
      continue;
    }

    if (token.startsWith('--') && token.length > 2) {
      const eqIdx = token.indexOf('=');
      if (eqIdx !== -1) {
        const key = token.slice(2, eqIdx);
        const val = token.slice(eqIdx + 1);
        if (boolSet.has(key)) {
          flags[key] = val !== 'false' && val !== '0';
        } else {
          flags[key] = val;
        }
        continue;
      }

      const key = token.slice(2);
      if (boolSet.has(key)) {
        flags[key] = true;
        continue;
      }

      const next = argv[i + 1];
      if (valueSet.has(key)) {
        if (next === undefined || next === '--') {
          throw new CliUsageError(`Missing value for --${key}`);
        }
        flags[key] = next;
        i++;
        continue;
      }

      // Generic fallback when flag type wasn't declared
      if (next !== undefined && !next.startsWith('-')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
      continue;
    }

    positionals.push(token);
  }

  return { positionals, flags, passthrough, hasPassthroughSeparator };
}

export function getStringFlag(
  flags: Record<string, string | boolean>,
  name: string,
): string | undefined {
  const v = flags[name];
  if (typeof v === 'string') {
    const trimmed = v.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return undefined;
}

export function getBoolFlag(
  flags: Record<string, string | boolean>,
  name: string,
): boolean {
  const v = flags[name];
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') return v !== 'false' && v !== '0' && v !== '';
  return false;
}

export function getNumberFlag(
  flags: Record<string, string | boolean>,
  name: string,
): number | undefined {
  const raw = getStringFlag(flags, name);
  if (raw === undefined) return undefined;
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    throw new CliUsageError(`Invalid numeric value for --${name}: "${raw}"`);
  }
  return num;
}
