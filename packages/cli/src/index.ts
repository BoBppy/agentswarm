import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { CliUsageError } from './args.js';
import { CliHttpError } from './httpClient.js';
import { runAllowlistCommand } from './commands/allowlist.js';
import { runJoinCommand } from './commands/join.js';
import { runKbCommand } from './commands/kb.js';
import { runProjectCommand } from './commands/project.js';
import { runRunCommand } from './commands/run.js';
import { runInitServerCommand, runServeCommand } from './commands/serve.js';
import { runSnapshotCommand } from './commands/snapshot.js';
import { runStatusCommand } from './commands/status.js';
import { runTokenCommand } from './commands/token.js';

export * from './args.js';
export * from './config.js';
export * from './harnesses.js';
export * from './httpClient.js';
export * from './processTree.js';
export * from './sse.js';
export {
  runServeCommand,
  runInitServerCommand,
  resolveServeConfig,
  type ResolvedServeConfig,
  type RunServeOptions,
} from './commands/serve.js';
export {
  SNAPSHOT_DB_FILENAME,
  SNAPSHOT_MANIFEST_FILENAME,
  SERVER_SECRET_FILENAME,
  runSnapshotCommand,
  exportSnapshot,
  importSnapshot,
  type SnapshotManifest,
  type SnapshotExportOptions,
  type SnapshotExportResult,
  type SnapshotImportOptions,
  type SnapshotImportResult,
} from './commands/snapshot.js';
export { runJoinCommand, type JoinCommandResult } from './commands/join.js';
export { runRunCommand, evaluateSseStopEvent, type StopDecision } from './commands/run.js';
export { runAllowlistCommand } from './commands/allowlist.js';
export { runTokenCommand } from './commands/token.js';
export { runProjectCommand } from './commands/project.js';
export { runStatusCommand } from './commands/status.js';
export { runKbCommand } from './commands/kb.js';

export const CLI_VERSION = '0.1.0';

export function printRootHelp(): void {
  console.log(`agentswarm v${CLI_VERSION} — Cross-Device, Cross-Harness Multi-Agent Orchestration CLI

Usage:
  agentswarm <command> [options]

Commands:
  serve       Start the central AgentSwarm server (recalls saved ~/.agentswarm/server.json)
  init-server Initialize & save server profile (~/.agentswarm/server.json) for 2-word startup
  join        Save local CLI profile & idempotently configure agy/dsh/dshu/pi/codex/claude
  run         Sovereign process-tree hard-stop wrapper (--scout for 4-min recon preset)
  snapshot    Hot WAL-safe VPS -> offline LAN migration (export | import [--merge-kb-only])
  status      Print compact war-board table for the active or specified project
  project     Manage projects (list | create | use)
  token       Manage member bearer tokens (create | list | revoke)
  allowlist   Manage runtime IP/CIDR allowlist (list | add <cidr> | remove <cidr>)
  kb          Knowledge base operations (export-skills)

Run "agentswarm <command> --help" for detailed flags and examples.
`);
}

export async function runCli(argv: readonly string[]): Promise<number> {
  const first = argv[0];

  if (!first || first === '-h' || first === '--help' || first === 'help') {
    printRootHelp();
    return 0;
  }

  if (first === '-v' || first === '--version' || first === 'version') {
    console.log(CLI_VERSION);
    return 0;
  }

  const rest = argv.slice(1);

  try {
    switch (first) {
      case 'serve':
        return await runServeCommand(rest);
      case 'init-server':
        return await runInitServerCommand(rest);
      case 'join':
        return await runJoinCommand(rest);
      case 'run':
        return await runRunCommand(rest);
      case 'token':
        return await runTokenCommand(rest);
      case 'allowlist':
        return await runAllowlistCommand(rest);
      case 'project':
        return await runProjectCommand(rest);
      case 'status':
        return await runStatusCommand(rest);
      case 'kb':
        return await runKbCommand(rest);
      case 'snapshot':
        return await runSnapshotCommand(rest);
      default:
        throw new CliUsageError(
          `Unknown command "${first}". Run "agentswarm --help" to see available commands.`,
        );
    }
  } catch (err) {
    if (err instanceof CliUsageError) {
      console.error(`Error: ${err.message}`);
      return 2;
    }
    if (err instanceof CliHttpError) {
      console.error(`API Error (${err.code}): ${err.message}`);
      return 1;
    }
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

function isExecutedDirectly(metaUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const resolvedEntry = fs.realpathSync(entry);
    const resolvedSelf = fs.realpathSync(new URL(metaUrl));
    return pathToFileURL(resolvedEntry).href === pathToFileURL(resolvedSelf).href;
  } catch {
    return pathToFileURL(entry).href === metaUrl;
  }
}

// Support direct invocation via `node /app/packages/cli/dist/index.js <cmd>` (e.g. Docker runner)
if (isExecutedDirectly(import.meta.url)) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      console.error(`Fatal error: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    },
  );
}
