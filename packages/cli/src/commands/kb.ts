import fs from 'node:fs';
import path from 'node:path';
import { CliUsageError, getBoolFlag, getStringFlag, parseArgs } from '../args.js';
import { resolveConnection } from '../config.js';
import { SwarmHttpClient } from '../httpClient.js';

export function printKbHelp(): void {
  console.log(`Usage:
  agentswarm kb export-skills [--out <dir>] [--scope team|project|all] [--project <slug>] [--category <cat>]

Fetch sanitized, auto-evolved team skill packs from /api/v1/kb/export-skills
and write portable SKILL.md pack files to disk.

Options:
  --out <DIR>       Output directory (default: ./agentswarm-skills)
  --scope <SCOPE>   team | project | all (default: team)
  --project <SLUG>  Optional project scope filter
  --category <CAT>  Optional category filter
  --url <URL>       Server URL (fallback: AGENTSWARM_URL / ~/.agentswarm/config.json)
  --token <TOKEN>   Bearer token (fallback: AGENTSWARM_TOKEN / ~/.agentswarm/config.json)
  --home <DIR>      Override config home directory
  --json            Output written files manifest as JSON
  -h, --help        Show this help
`);
}

function safeResolveUnder(rootDir: string, relativePath: string): string {
  const cleaned = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const resolved = path.resolve(rootDir, cleaned);
  const rootWithSep = rootDir.endsWith(path.sep) ? rootDir : `${rootDir}${path.sep}`;
  if (resolved !== rootDir && !resolved.startsWith(rootWithSep)) {
    throw new CliUsageError(`Refusing to write exported skill file outside output directory: "${relativePath}"`);
  }
  return resolved;
}

export async function runKbCommand(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs(argv, {
    booleanFlags: ['json', 'trust-new-server'],
    valueFlags: ['out', 'scope', 'project', 'category', 'url', 'token', 'edge-secret', 'home'],
  });

  if (getBoolFlag(parsed.flags, 'help') || parsed.positionals.length === 0) {
    printKbHelp();
    return 0;
  }

  const sub = parsed.positionals[0]!;
  if (sub !== 'export-skills') {
    throw new CliUsageError(`Unknown kb subcommand "${sub}". Use: export-skills`);
  }

  const asJson = getBoolFlag(parsed.flags, 'json');
  const outDir = path.resolve(getStringFlag(parsed.flags, 'out') ?? './agentswarm-skills');
  const scope = getStringFlag(parsed.flags, 'scope');
  const category = getStringFlag(parsed.flags, 'category');
  const trustNewServer = getBoolFlag(parsed.flags, 'trust-new-server');

  const conn = resolveConnection({
    url: getStringFlag(parsed.flags, 'url'),
    token: getStringFlag(parsed.flags, 'token'),
    project: getStringFlag(parsed.flags, 'project'),
    edgeSecret: getStringFlag(parsed.flags, 'edge-secret'),
    trustNewServer,
    home: getStringFlag(parsed.flags, 'home'),
  });
  const client = new SwarmHttpClient(conn.url, conn.token, {
    serverFingerprint: conn.serverFingerprint,
    edgeSecret: conn.edgeSecret,
    trustNewServer,
  });

  let projectId: string | undefined;
  const projectFlag = getStringFlag(parsed.flags, 'project');
  if (projectFlag) {
    projectId = projectFlag;
    try {
      const projects = await client.listProjects();
      const match = projects.find((p) => p.slug === projectFlag || p.id === projectFlag);
      if (match) projectId = match.id;
    } catch {
      // keep raw value
    }
  }

  const exported = await client.exportKbSkills({ scope, projectId, category });
  fs.mkdirSync(outDir, { recursive: true });

  const written: Array<{ path: string; bytes: number }> = [];

  if (Array.isArray(exported.files) && exported.files.length > 0) {
    for (const file of exported.files) {
      const dst = safeResolveUnder(outDir, file.path);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, file.content, 'utf8');
      written.push({ path: dst, bytes: Buffer.byteLength(file.content, 'utf8') });
    }
  } else {
    const markdown = exported.markdown ?? exported.content ?? '';
    const dst = path.join(outDir, 'agentswarm-team-skills', 'SKILL.md');
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, markdown, 'utf8');
    written.push({ path: dst, bytes: Buffer.byteLength(markdown, 'utf8') });
  }

  if (asJson) {
    console.log(JSON.stringify({ outDir, files: written }, null, 2));
    return 0;
  }

  console.log(`Exported ${written.length} SKILL.md pack file(s) to ${outDir}:`);
  for (const w of written) {
    console.log(`  - ${w.path} (${w.bytes} bytes)`);
  }
  return 0;
}
