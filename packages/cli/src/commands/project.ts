import { CliUsageError, getBoolFlag, getStringFlag, parseArgs } from '../args.js';
import { loadCliConfig, resolveConnection, saveCliConfig } from '../config.js';
import { SwarmHttpClient } from '../httpClient.js';

export function printProjectHelp(): void {
  console.log(`Usage:
  agentswarm project list
  agentswarm project create --slug <slug> --name <name> [--pack ctf|dev] [--description <desc>] [--default]
  agentswarm project use <slug> [--server-default]

Options:
  --url <URL>       Server URL (fallback: AGENTSWARM_URL / ~/.agentswarm/config.json)
  --token <TOKEN>   Bearer token (fallback: AGENTSWARM_TOKEN / ~/.agentswarm/config.json)
  --home <DIR>      Override config home directory
  --json            Output raw JSON
  -h, --help        Show this help
`);
}

function normalizePackId(raw?: string): string {
  const val = (raw ?? 'ctf').trim().toLowerCase();
  if (val === 'ctf' || val === 'pack-ctf') return 'ctf';
  if (val === 'dev' || val === 'pack-dev') return 'dev';
  if (val === 'generic' || val === 'pack-generic') return 'generic';
  return val;
}

function pad(str: string, width: number): string {
  const s = str.replace(/\s+/g, ' ').trim();
  if (s.length > width) return `${s.slice(0, Math.max(1, width - 1))}~`;
  return s.padEnd(width, ' ');
}

export async function runProjectCommand(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs(argv, {
    booleanFlags: ['default', 'server-default', 'json', 'trust-new-server'],
    valueFlags: ['slug', 'name', 'pack', 'description', 'url', 'token', 'edge-secret', 'home'],
  });

  if (getBoolFlag(parsed.flags, 'help') || parsed.positionals.length === 0) {
    printProjectHelp();
    return 0;
  }

  const sub = parsed.positionals[0]!;
  const asJson = getBoolFlag(parsed.flags, 'json');
  const home = getStringFlag(parsed.flags, 'home');
  const trustNewServer = getBoolFlag(parsed.flags, 'trust-new-server');
  const conn = resolveConnection({
    url: getStringFlag(parsed.flags, 'url'),
    token: getStringFlag(parsed.flags, 'token'),
    edgeSecret: getStringFlag(parsed.flags, 'edge-secret'),
    trustNewServer,
    home,
  });
  const client = new SwarmHttpClient(conn.url, conn.token, {
    serverFingerprint: conn.serverFingerprint,
    edgeSecret: conn.edgeSecret,
    trustNewServer,
  });

  switch (sub) {
    case 'list': {
      const projects = await client.listProjects();
      const localCfg = loadCliConfig(home);
      if (asJson) {
        console.log(JSON.stringify({ projects, localDefaultProject: localCfg.defaultProject ?? null }, null, 2));
        return 0;
      }
      if (projects.length === 0) {
        console.log('(no projects found)');
        return 0;
      }
      console.log(
        `${pad('MARK', 4)} | ${pad('SLUG', 18)} | ${pad('NAME', 24)} | ${pad('PACK', 12)} | ID`,
      );
      console.log(`${'-'.repeat(4)}-+-${'-'.repeat(18)}-+-${'-'.repeat(24)}-+-${'-'.repeat(12)}-+----------`);
      for (const p of projects) {
        const marks = `${p.isDefault ? '*' : ' '}${localCfg.defaultProject === p.slug ? '>' : ' '}`;
        console.log(
          `${pad(marks, 4)} | ${pad(p.slug, 18)} | ${pad(p.name, 24)} | ${pad(p.packId, 12)} | ${p.id}`,
        );
      }
      console.log('Legend: * server default, > local CLI active');
      return 0;
    }

    case 'create': {
      const slug = getStringFlag(parsed.flags, 'slug');
      const name = getStringFlag(parsed.flags, 'name') ?? slug;
      if (!slug || !name) {
        throw new CliUsageError(
          'Usage: agentswarm project create --slug <slug> --name <name> [--pack ctf|dev] [--default]',
        );
      }
      const packId = normalizePackId(getStringFlag(parsed.flags, 'pack'));
      const description = getStringFlag(parsed.flags, 'description');
      const isDefault = getBoolFlag(parsed.flags, 'default');

      const project = await client.createProject({
        slug,
        name,
        packId,
        ...(description ? { description } : {}),
        isDefault,
      });

      if (isDefault) {
        saveCliConfig({ defaultProject: project.slug }, home);
      }

      if (asJson) {
        console.log(JSON.stringify({ project }, null, 2));
        return 0;
      }

      console.log(
        `Created project "${project.name}" (slug=${project.slug}, pack=${project.packId}, id=${project.id}${project.isDefault ? ', default' : ''})`,
      );
      return 0;
    }

    case 'use': {
      const slug = parsed.positionals[1] ?? getStringFlag(parsed.flags, 'slug');
      if (!slug) {
        throw new CliUsageError('Usage: agentswarm project use <slug> [--server-default]');
      }

      const projects = await client.listProjects();
      const match = projects.find((p) => p.slug === slug || p.id === slug);
      if (!match) {
        throw new CliUsageError(
          `Project "${slug}" not found on ${conn.url}. Available: ${projects.map((p) => p.slug).join(', ') || '(none)'}`,
        );
      }

      if (getBoolFlag(parsed.flags, 'server-default')) {
        await client.setDefaultProject(match.id);
      }

      const cfgPath = saveCliConfig({ defaultProject: match.slug }, home);

      if (asJson) {
        console.log(
          JSON.stringify(
            {
              project: match,
              configPath: cfgPath,
              serverDefaultUpdated: getBoolFlag(parsed.flags, 'server-default'),
            },
            null,
            2,
          ),
        );
        return 0;
      }

      console.log(
        `Active CLI project set to "${match.slug}" (${match.name}, pack=${match.packId}) in ${cfgPath}`,
      );
      return 0;
    }

    default:
      throw new CliUsageError(`Unknown project subcommand "${sub}". Use: list, create, use`);
  }
}
