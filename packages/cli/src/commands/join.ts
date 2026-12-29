import { CliUsageError, getBoolFlag, getStringFlag, parseArgs } from '../args.js';
import {
  NO_PROXY_RECOMMENDED,
  detectProxyEnv,
  getConfigPath,
  loadCliConfig,
  normalizeBaseUrl,
  resolveHomeDir,
  saveCliConfig,
} from '../config.js';
import {
  ALL_HARNESSES,
  parseHarnessesOption,
  parsePiExposureOption,
  patchHarnesses,
  type HarnessPatchResult,
} from '../harnesses.js';
import { CliHttpError, SwarmHttpClient } from '../httpClient.js';

export function printJoinHelp(): void {
  console.log(`Usage: agentswarm join --url <URL> --token <TOKEN> --member <NAME> [options]

Save local AgentSwarm CLI profile (~/.agentswarm/config.json) and idempotently
configure MCP (with X-Swarm-* static identity headers) + SKILL.md packs for
installed AI harnesses with timestamped .bak backups.

Required:
  --url <URL>               AgentSwarm server base URL (e.g. http://192.168.1.10:8765)
  --token <TOKEN>           Bearer token issued by AgentSwarm server
  --member <NAME>           Teammate / member identifier

Options:
  --project <SLUG>          Optional default project slug to store in local CLI config
  --harnesses <LIST>        Harnesses to configure: auto (default), all, or comma-list (${ALL_HARNESSES.join(',')})
  --pi-exposure <MODE>      Pi MCP exposure mode: direct (default, lean 5-tool) | deferred
  --tier <TIER>             Optional X-Swarm-Tier header override (high | standard | lottery)
  --capabilities <CSV>      Optional comma-separated X-Swarm-Capabilities tags (e.g. uncensored,ida-mcp)
  --edge-secret <SECRET>    Optional X-Swarm-Gate edge secret (env: AGENTSWARM_EDGE_SECRET)
  --server-fingerprint <FP> Optional manual TOFU server fingerprint pin (auto-probed if reachable)
  --trust-new-server        Accept and re-pin a changed X-Swarm-Server-FP for an existing URL
  --home <DIR>              Override home directory (useful for isolated profiles / testing)
  --skills-dir <DIR>        Override source directory containing agentswarm-* skills
  --dry-run                 Preview planned changes without writing files
  --no-skills               Skip copying agentswarm-* SKILL.md packs
  -h, --help                Show this help
`);
}

export interface JoinCommandResult {
  url: string;
  mcpUrl: string;
  member: string;
  homeDir: string;
  configPath: string;
  configSaved: boolean;
  dryRun: boolean;
  serverFingerprint?: string;
  hasEdgeSecret: boolean;
  results: HarnessPatchResult[];
  proxyWarning: ReturnType<typeof detectProxyEnv>;
}

export async function runJoinCommand(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs(argv, {
    booleanFlags: ['dry-run', 'no-skills', 'json', 'trust-new-server'],
    valueFlags: [
      'url',
      'token',
      'member',
      'project',
      'harnesses',
      'pi-exposure',
      'tier',
      'capabilities',
      'edge-secret',
      'server-fingerprint',
      'home',
      'skills-dir',
    ],
  });

  if (getBoolFlag(parsed.flags, 'help')) {
    printJoinHelp();
    return 0;
  }

  const rawUrl = getStringFlag(parsed.flags, 'url') ?? process.env['AGENTSWARM_URL'];
  const token = getStringFlag(parsed.flags, 'token') ?? process.env['AGENTSWARM_TOKEN'];
  const member = getStringFlag(parsed.flags, 'member') ?? process.env['AGENTSWARM_MEMBER'];
  const project = getStringFlag(parsed.flags, 'project');
  const harnessesRaw = getStringFlag(parsed.flags, 'harnesses');
  const piExposureRaw = getStringFlag(parsed.flags, 'pi-exposure');
  const tier = getStringFlag(parsed.flags, 'tier');
  const capabilitiesRaw = getStringFlag(parsed.flags, 'capabilities');
  const edgeSecret =
    getStringFlag(parsed.flags, 'edge-secret') ?? process.env['AGENTSWARM_EDGE_SECRET']?.trim();
  const explicitFp = getStringFlag(parsed.flags, 'server-fingerprint');
  const trustNewServer = getBoolFlag(parsed.flags, 'trust-new-server');
  const homeDir = resolveHomeDir(getStringFlag(parsed.flags, 'home'));
  const skillsDir = getStringFlag(parsed.flags, 'skills-dir');
  const dryRun = getBoolFlag(parsed.flags, 'dry-run');
  const noSkills = getBoolFlag(parsed.flags, 'no-skills');
  const asJson = getBoolFlag(parsed.flags, 'json');

  if (!rawUrl) {
    throw new CliUsageError('Missing required flag --url <URL>');
  }
  if (!token) {
    throw new CliUsageError('Missing required flag --token <TOKEN>');
  }
  if (!member) {
    throw new CliUsageError('Missing required flag --member <NAME>');
  }

  const url = normalizeBaseUrl(rawUrl);
  const mcpUrl = `${url}/mcp`;

  let harnessesOpt: ReturnType<typeof parseHarnessesOption>;
  let piExposure: ReturnType<typeof parsePiExposureOption>;
  try {
    harnessesOpt = parseHarnessesOption(harnessesRaw);
    piExposure = parsePiExposureOption(piExposureRaw);
  } catch (err) {
    throw new CliUsageError(err instanceof Error ? err.message : String(err));
  }

  const capabilities = capabilitiesRaw
    ? capabilitiesRaw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;

  // TOFU Server Fingerprint capture & mismatch check before writing any local files
  const prevConfig = loadCliConfig(homeDir);
  let prevUrlNormalized: string | undefined;
  if (prevConfig.url) {
    try {
      prevUrlNormalized = normalizeBaseUrl(prevConfig.url);
    } catch {
      prevUrlNormalized = prevConfig.url;
    }
  }
  const existingPinForSameUrl =
    prevUrlNormalized === url ? prevConfig.serverFingerprint : undefined;

  let serverFingerprint: string | undefined = explicitFp;
  if (!serverFingerprint) {
    const probeClient = new SwarmHttpClient(url, token, {
      ...(edgeSecret ? { edgeSecret } : {}),
    });
    const probed = await probeClient.probeServerFingerprint(1_200);
    if (probed) {
      serverFingerprint = probed;
    } else if (existingPinForSameUrl && !trustNewServer) {
      serverFingerprint = existingPinForSameUrl;
    }
  }

  if (
    !trustNewServer &&
    existingPinForSameUrl &&
    serverFingerprint &&
    existingPinForSameUrl.toLowerCase() !== serverFingerprint.toLowerCase()
  ) {
    throw new CliHttpError(
      0,
      'SERVER_FINGERPRINT_MISMATCH',
      `[SECURITY] TOFU server fingerprint mismatch for ${url}! Pinned "${existingPinForSameUrl}" but server presented "${serverFingerprint}". Refusing to overwrite configs. Verify server identity, then re-run with --trust-new-server if intentional.`,
    );
  }

  const { selected, results } = patchHarnesses({
    url,
    token,
    homeDir,
    harnesses: harnessesOpt,
    dryRun,
    noSkills,
    skillsSourceDir: skillsDir,
    piExposure,
    tier,
    capabilities,
    edgeSecret,
  });

  let configPath = getConfigPath(homeDir);
  if (!dryRun) {
    configPath = saveCliConfig(
      {
        url,
        token,
        member,
        ...(project ? { defaultProject: project } : {}),
        ...(serverFingerprint ? { serverFingerprint } : {}),
        ...(edgeSecret ? { edgeSecret } : {}),
        harnesses: selected,
      },
      homeDir,
    );
  }

  const proxyWarning = detectProxyEnv(process.env);

  if (asJson) {
    const out: JoinCommandResult = {
      url,
      mcpUrl,
      member,
      homeDir,
      configPath,
      configSaved: !dryRun,
      dryRun,
      ...(serverFingerprint ? { serverFingerprint } : {}),
      hasEdgeSecret: Boolean(edgeSecret),
      results,
      proxyWarning,
    };
    console.log(JSON.stringify(out, null, 2));
    return 0;
  }

  console.log('');
  console.log(
    dryRun ? 'AgentSwarm Join Summary (DRY RUN — no files modified)' : 'AgentSwarm Join Summary',
  );
  console.log('------------------------------------------------------------------------');
  console.log(`  Server URL : ${url}`);
  console.log(`  MCP URL    : ${mcpUrl}`);
  console.log(`  Member     : ${member}`);
  if (serverFingerprint) {
    console.log(`  Server FP  : ${serverFingerprint} (TOFU pinned)`);
  }
  if (edgeSecret) {
    console.log(`  Edge Gate  : X-Swarm-Gate configured`);
  }
  console.log(`  CLI Config : ${configPath} (${dryRun ? 'would-save' : 'saved, mode 0600'})`);
  console.log('');

  if (results.length === 0) {
    console.log('  Harnesses  : None auto-detected under home directory.');
    console.log(
      `               Re-run with --harnesses all or --harnesses ${ALL_HARNESSES.join(',')}`,
    );
  } else {
    console.log('  Configured Harnesses:');
    for (const res of results) {
      for (const f of res.files) {
        const bak = f.backupPath ? ` (backup: ${f.backupPath})` : '';
        console.log(`    - [${res.harness}] ${f.action}: ${f.filePath}${bak}`);
      }
      if (res.skillsInstalled.length > 0 && res.skillsTargetDirs.length > 0) {
        console.log(
          `      skills (${dryRun ? 'would-install' : 'installed'}): ${res.skillsInstalled.join(', ')} -> ${res.skillsTargetDirs.join(', ')}`,
        );
      }
      for (const note of res.notes) {
        console.log(`      note: ${note}`);
      }
    }
  }

  if (proxyWarning.hasProxy) {
    console.log('');
    console.log(`  [!] Proxy detected in environment (${proxyWarning.proxyVars.join(', ')})`);
    if (proxyWarning.missingNoProxy) {
      console.log(
        '      Local LAN / Tailscale MCP connections may fail unless NO_PROXY excludes private ranges:',
      );
      console.log(`      Bash      : export NO_PROXY="${NO_PROXY_RECOMMENDED}"`);
      console.log(`      PowerShell: $env:NO_PROXY="${NO_PROXY_RECOMMENDED}"`);
    } else {
      console.log(`      NO_PROXY is set (${proxyWarning.currentNoProxy}).`);
    }
  }

  console.log('');
  return 0;
}
