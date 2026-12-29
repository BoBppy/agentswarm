import { CliUsageError, getBoolFlag, getStringFlag, parseArgs } from '../args.js';
import { resolveConnection } from '../config.js';
import { SwarmHttpClient } from '../httpClient.js';

export function printAllowlistHelp(): void {
  console.log(`Usage:
  agentswarm allowlist list
  agentswarm allowlist add <cidr>
  agentswarm allowlist remove <cidr>

Manage the server's runtime IP/CIDR allowlist (/api/v1/security/allowlist, admin-only)
without restarting Caddy or AgentSwarm (ideal for teammates on dynamic mobile/home IPs).

Options:
  --url <URL>           Server URL (fallback: AGENTSWARM_URL / ~/.agentswarm/config.json)
  --token <TOKEN>       Admin bearer token (fallback: AGENTSWARM_TOKEN / ~/.agentswarm/config.json)
  --edge-secret <SEC>   Optional X-Swarm-Gate edge secret (env: AGENTSWARM_EDGE_SECRET)
  --include-current-ip  On add from empty allowlist, also add your current IP to prevent self-lockout
  --force               Override self-lockout protection on remove
  --trust-new-server    Bypass pinned TOFU server fingerprint check
  --home <DIR>          Override config home directory
  --json                Output raw JSON response
  -h, --help            Show this help
`);
}

function extractEntries(payload: Record<string, unknown>): {
  effective: string[];
  staticList: string[];
  dynamicList: string[];
} {
  const src =
    payload['state'] && typeof payload['state'] === 'object' && !Array.isArray(payload['state'])
      ? (payload['state'] as Record<string, unknown>)
      : payload;
  const asStrings = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

  const staticList = asStrings(
    src['staticCidrs'] ?? src['staticAllowIps'] ?? src['envAllowIps'] ?? src['static'],
  );
  const dynamicList = asStrings(
    src['dynamicCidrs'] ??
      src['runtimeAllowIps'] ??
      src['dynamicAllowIps'] ??
      src['dynamic'] ??
      src['persisted'],
  );
  const direct = asStrings(
    src['effectiveCidrs'] ?? src['effective'] ?? src['allowIps'] ?? src['allowlist'] ?? src['cidrs'],
  );
  const effective = direct.length > 0 ? direct : [...new Set([...staticList, ...dynamicList])];
  return { effective, staticList, dynamicList };
}

export async function runAllowlistCommand(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs(argv, {
    booleanFlags: ['json', 'trust-new-server', 'include-current-ip', 'force'],
    valueFlags: ['url', 'token', 'edge-secret', 'home'],
  });

  if (getBoolFlag(parsed.flags, 'help') || parsed.positionals.length === 0) {
    printAllowlistHelp();
    return 0;
  }

  const sub = parsed.positionals[0]!.toLowerCase();
  const asJson = getBoolFlag(parsed.flags, 'json');
  const trustNewServer = getBoolFlag(parsed.flags, 'trust-new-server');

  const conn = resolveConnection({
    url: getStringFlag(parsed.flags, 'url'),
    token: getStringFlag(parsed.flags, 'token'),
    edgeSecret: getStringFlag(parsed.flags, 'edge-secret'),
    trustNewServer,
    home: getStringFlag(parsed.flags, 'home'),
  });
  const client = new SwarmHttpClient(conn.url, conn.token, {
    serverFingerprint: conn.serverFingerprint,
    edgeSecret: conn.edgeSecret,
    trustNewServer,
  });

  if (sub === 'list') {
    const res = await client.getAllowlist();
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return 0;
    }
    const { effective, staticList, dynamicList } = extractEntries(res);
    if (effective.length === 0) {
      console.log('IP/CIDR allowlist is currently empty (open to authenticated requests).');
      return 0;
    }
    console.log(`Active IP/CIDR Allowlist (${effective.length} entries):`);
    for (const cidr of effective) {
      const tag =
        staticList.includes(cidr) && dynamicList.includes(cidr)
          ? ' [env+runtime]'
          : staticList.includes(cidr)
            ? ' [env]'
            : dynamicList.includes(cidr)
              ? ' [runtime]'
              : '';
      console.log(`  - ${cidr}${tag}`);
    }
    return 0;
  }

  if (sub === 'add' || sub === 'remove') {
    const cidr = parsed.positionals[1]?.trim();
    if (!cidr) {
      throw new CliUsageError(`Usage: agentswarm allowlist ${sub} <cidr>`);
    }
    const action = sub === 'add' ? 'ADD' : 'REMOVE';
    const res = await client.updateAllowlist(action, cidr, {
      includeCurrentIp: getBoolFlag(parsed.flags, 'include-current-ip'),
      force: getBoolFlag(parsed.flags, 'force'),
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return 0;
    }
    const { effective } = extractEntries(res);
    console.log(
      `${action === 'ADD' ? 'Added' : 'Removed'} "${cidr}" in runtime allowlist (${effective.length} total active).`,
    );
    return 0;
  }

  throw new CliUsageError(`Unknown allowlist subcommand "${sub}". Use: list, add, remove`);
}
