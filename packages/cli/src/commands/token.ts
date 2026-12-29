import { CliUsageError, getBoolFlag, getStringFlag, parseArgs } from '../args.js';
import { resolveConnection } from '../config.js';
import { SwarmHttpClient } from '../httpClient.js';

const VALID_MEMBER_ROLES = new Set(['member', 'admin', 'readonly']);

export function printTokenHelp(): void {
  console.log(`Usage:
  agentswarm token create --name <name> [--display-name <label>] [--role member|admin|readonly]
  agentswarm token list
  agentswarm token revoke <id>

Options:
  --url <URL>       Server URL (fallback: AGENTSWARM_URL / ~/.agentswarm/config.json)
  --token <TOKEN>   Admin bearer token (fallback: AGENTSWARM_TOKEN / ~/.agentswarm/config.json)
  --home <DIR>      Override config home directory
  --json            Output raw JSON
  -h, --help        Show this help
`);
}

function pad(str: string, width: number): string {
  const s = str.replace(/\s+/g, ' ').trim();
  if (s.length > width) return `${s.slice(0, Math.max(1, width - 1))}~`;
  return s.padEnd(width, ' ');
}

export async function runTokenCommand(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs(argv, {
    booleanFlags: ['json', 'trust-new-server'],
    valueFlags: ['name', 'display-name', 'role', 'url', 'token', 'edge-secret', 'home'],
  });

  if (getBoolFlag(parsed.flags, 'help') || parsed.positionals.length === 0) {
    printTokenHelp();
    return 0;
  }

  const sub = parsed.positionals[0]!;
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

  switch (sub) {
    case 'create': {
      const name = getStringFlag(parsed.flags, 'name') ?? parsed.positionals[1];
      if (!name) {
        throw new CliUsageError('Usage: agentswarm token create --name <name> [--role member|admin|readonly]');
      }
      const role = getStringFlag(parsed.flags, 'role') ?? 'member';
      if (!VALID_MEMBER_ROLES.has(role)) {
        throw new CliUsageError(`Invalid --role "${role}". Expected: member | admin | readonly`);
      }
      const displayName = getStringFlag(parsed.flags, 'display-name');
      const result = await client.createMember({
        name,
        ...(displayName ? { displayName } : {}),
        role,
      });

      if (asJson) {
        console.log(JSON.stringify(result, null, 2));
        return 0;
      }

      console.log('');
      console.log(`Created member token for "${result.member.name}" (${result.member.role})`);
      console.log(`  Member ID : ${result.member.id}`);
      console.log(`  Token     : ${result.token}`);
      console.log('');
      console.log('  Teammate quick join:');
      console.log(
        `    agentswarm join --url "${conn.url}" --token "${result.token}" --member "${result.member.name}"`,
      );
      console.log('');
      return 0;
    }

    case 'list': {
      const members = await client.listMembers();
      if (asJson) {
        console.log(JSON.stringify({ members }, null, 2));
        return 0;
      }
      if (members.length === 0) {
        console.log('(no members found)');
        return 0;
      }
      console.log(
        `${pad('ID', 18)} | ${pad('NAME', 16)} | ${pad('ROLE', 9)} | ${pad('PREFIX', 14)} | ${pad('STATUS', 9)} | CREATED`,
      );
      console.log(`${'-'.repeat(18)}-+-${'-'.repeat(16)}-+-${'-'.repeat(9)}-+-${'-'.repeat(14)}-+-${'-'.repeat(9)}-+----------`);
      for (const m of members) {
        const status = m.revokedAt ? 'REVOKED' : 'ACTIVE';
        console.log(
          `${pad(m.id, 18)} | ${pad(m.name, 16)} | ${pad(m.role, 9)} | ${pad(m.tokenPrefix ?? '-', 14)} | ${pad(status, 9)} | ${m.createdAt ?? ''}`,
        );
      }
      return 0;
    }

    case 'revoke': {
      const id = parsed.positionals[1] ?? getStringFlag(parsed.flags, 'id');
      if (!id) {
        throw new CliUsageError('Usage: agentswarm token revoke <id>');
      }
      await client.revokeMember(id);
      if (asJson) {
        console.log(JSON.stringify({ revoked: true, id }, null, 2));
        return 0;
      }
      console.log(`Revoked member token: ${id}`);
      return 0;
    }

    default:
      throw new CliUsageError(`Unknown token subcommand "${sub}". Use: create, list, revoke`);
  }
}
