import { getBoolFlag, getStringFlag, parseArgs } from '../args.js';
import { resolveConnection } from '../config.js';
import { SwarmHttpClient } from '../httpClient.js';

export function printStatusHelp(): void {
  console.log(`Usage: agentswarm status [--project <slug>] [options]

Display the compact war-board table for the active or specified project.

Options:
  --project <SLUG>  Project slug or ID (defaults to local config or server default project)
  --url <URL>       Server URL (fallback: AGENTSWARM_URL / ~/.agentswarm/config.json)
  --token <TOKEN>   Bearer token (fallback: AGENTSWARM_TOKEN / ~/.agentswarm/config.json)
  --home <DIR>      Override config home directory
  --json            Output raw JSON payload from /warboard
  -h, --help        Show this help
`);
}

function pad(str: string, width: number): string {
  const s = str.replace(/\s+/g, ' ').trim();
  if (s.length > width) return `${s.slice(0, Math.max(1, width - 1))}~`;
  return s.padEnd(width, ' ');
}

function formatFallbackWarboard(payload: Record<string, unknown>): string {
  const project = payload['project'] as Record<string, unknown> | undefined;
  const items = Array.isArray(payload['items'])
    ? (payload['items'] as Array<Record<string, unknown>>)
    : [];
  const sessions = Array.isArray(payload['activeSessions'])
    ? (payload['activeSessions'] as Array<Record<string, unknown>>)
    : Array.isArray(payload['sessions'])
      ? (payload['sessions'] as Array<Record<string, unknown>>)
      : [];

  const lines: string[] = [];
  const pName = String(project?.['name'] ?? project?.['slug'] ?? 'default');
  const pSlug = String(project?.['slug'] ?? 'default');
  const pPack = String(project?.['packId'] ?? 'unknown');
  lines.push(`=== WAR BOARD: ${pName} (${pSlug}) [pack=${pPack}] ===`);
  lines.push(`Items: ${items.length} | Online Agents: ${sessions.length}`);
  lines.push(
    `${pad('SLUG', 18)} | ${pad('CATEGORY', 10)} | ${pad('STATUS', 10)} | ${pad('TITLE', 30)}`,
  );
  lines.push(`${'-'.repeat(18)}-+-${'-'.repeat(10)}-+-${'-'.repeat(10)}-+-${'-'.repeat(30)}`);
  for (const item of items) {
    lines.push(
      `${pad(String(item['slug'] ?? item['id'] ?? '-'), 18)} | ${pad(String(item['category'] ?? '-'), 10)} | ${pad(String(item['status'] ?? '-'), 10)} | ${pad(String(item['title'] ?? '-'), 30)}`,
    );
  }
  return lines.join('\n');
}

export async function runStatusCommand(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs(argv, {
    booleanFlags: ['json', 'trust-new-server'],
    valueFlags: ['project', 'url', 'token', 'edge-secret', 'home'],
  });

  if (getBoolFlag(parsed.flags, 'help')) {
    printStatusHelp();
    return 0;
  }

  const asJson = getBoolFlag(parsed.flags, 'json');
  const trustNewServer = getBoolFlag(parsed.flags, 'trust-new-server');
  const conn = resolveConnection({
    url: getStringFlag(parsed.flags, 'url'),
    token: getStringFlag(parsed.flags, 'token'),
    project: getStringFlag(parsed.flags, 'project') ?? parsed.positionals[0],
    edgeSecret: getStringFlag(parsed.flags, 'edge-secret'),
    trustNewServer,
    home: getStringFlag(parsed.flags, 'home'),
  });
  const client = new SwarmHttpClient(conn.url, conn.token, {
    serverFingerprint: conn.serverFingerprint,
    edgeSecret: conn.edgeSecret,
    trustNewServer,
  });

  let targetProjectId = conn.project;
  if (!targetProjectId) {
    const projects = await client.listProjects();
    const def = projects.find((p) => p.isDefault) ?? projects[0];
    targetProjectId = def?.id ?? def?.slug ?? 'default';
  } else {
    // Resolve slug to project ID when server expects ID (falls back cleanly to slug if list fails)
    try {
      const projects = await client.listProjects();
      const match = projects.find((p) => p.slug === targetProjectId || p.id === targetProjectId);
      if (match) targetProjectId = match.id;
    } catch {
      // keep raw slug
    }
  }

  const warboard = await client.getWarboard(targetProjectId);

  if (asJson) {
    console.log(JSON.stringify(warboard, null, 2));
    return 0;
  }

  if (typeof warboard === 'string') {
    console.log(warboard);
    return 0;
  }

  const rendered =
    typeof warboard['rendered'] === 'string'
      ? warboard['rendered']
      : typeof warboard['warboard'] === 'string'
        ? warboard['warboard']
        : typeof warboard['text'] === 'string'
          ? warboard['text']
          : null;

  if (rendered) {
    console.log(rendered);
    return 0;
  }

  console.log(formatFallbackWarboard(warboard));
  return 0;
}
