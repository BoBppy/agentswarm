import os from 'node:os';
import path from 'node:path';
import type { ReliabilityTier, SessionRole } from '@agentswarm/core';
import {
  CliUsageError,
  getBoolFlag,
  getNumberFlag,
  getStringFlag,
  parseArgs,
} from '../args.js';
import { resolveConnection } from '../config.js';
import { SwarmHttpClient } from '../httpClient.js';
import { killProcessTree, spawnManagedProcess } from '../processTree.js';
import { SseClient, type SseMessage } from '../sse.js';

const VALID_ROLES = new Set<SessionRole>(['solver', 'verifier', 'distiller', 'advisor']);
const VALID_TIERS = new Set<ReliabilityTier>(['high', 'standard', 'lottery']);

export function printRunHelp(): void {
  console.log(`Usage: agentswarm run [options] -- <command> [args...]

Cross-OS Sovereign Process-Tree Hard-Stop Wrapper.
Registers an AgentSwarm session, watches outbound SSE for item/session stop signals,
sends periodic heartbeats, enforces local wall-clock budget, and deterministically kills
the entire local child process tree on SOLVED / TERMINAL / STOP / PAUSE / budget expiry.

Options:
  --url <URL>               Server URL (fallback: AGENTSWARM_URL / ~/.agentswarm/config.json)
  --token <TOKEN>           Bearer token (fallback: AGENTSWARM_TOKEN / ~/.agentswarm/config.json)
  --project <SLUG>          Project slug or ID
  --item <ITEM_ID>          Existing WorkItem ID to bind to
  --title <TITLE>           Ensure WorkItem by title first (exits 0 immediately if ALREADY_SOLVED)
  --category <CAT>          Optional category when using --title
  --description <DESC>      Optional description when using --title
  --endpoint <URL>          Optional endpoint when using --title
  --role <ROLE>             solver | verifier | distiller | advisor (default: solver)
  --harness <NAME>          Harness tag (default: inferred from command)
  --model <NAME>            Model tag (default: unknown)
  --tier <TIER>             high | standard | lottery (default: standard)
  --budget-min <N>          Local wall-clock budget in minutes (hard-stops when exceeded)
  --budget-steps <N>        Optional max step budget reported to server
  --scout                   4-min recon scout preset (--budget-min 4 --tier lottery --role solver + AGENTSWARM_MODE=scout)
  --heartbeat-sec <N>       Heartbeat interval in seconds (default: 30)
  --kill-grace-ms <N>       Unix SIGTERM -> SIGKILL grace period in ms (default: 1500)
  --edge-secret <SECRET>    Optional X-Swarm-Gate edge secret (env: AGENTSWARM_EDGE_SECRET)
  --trust-new-server        Bypass pinned TOFU server fingerprint check for this run
  --home <DIR>              Override config home directory
  -h, --help                Show this help
`);
}

function inferHarnessFromCommand(cmd: string): string {
  const base = path.basename(cmd).toLowerCase().replace(/\.(exe|cmd|bat|sh|mjs|cjs|js)$/i, '');
  if (base.includes('codex')) return 'codex';
  if (base.includes('claude')) return 'claude';
  if (base === 'pi' || base.includes('pi-coding')) return 'pi';
  if (base === 'dshu' || base.includes('dsh-uncensored')) return 'dshu';
  if (base === 'dsh' || base.includes('deepseek')) return 'dsh';
  if (base === 'agy' || base.includes('antigravity')) return 'agy';
  return base || 'cli';
}

export interface StopDecision {
  shouldStop: boolean;
  reason: string;
}

/**
 * Pure Device-Sovereignty filter: decides whether an incoming SSE event requires
 * hard-stopping THIS specific local wrapped session/item.
 */
export function evaluateSseStopEvent(
  msg: SseMessage,
  ctx: { projectId?: string | null; itemId?: string | null; sessionId: string },
): StopDecision {
  const payload = msg.json ?? {};
  const eventType =
    (typeof payload['type'] === 'string' && payload['type']) ||
    (msg.event !== 'message' ? msg.event : '');
  const data =
    payload['data'] && typeof payload['data'] === 'object' && !Array.isArray(payload['data'])
      ? (payload['data'] as Record<string, unknown>)
      : payload;

  const dirObj =
    data['directive'] && typeof data['directive'] === 'object' && !Array.isArray(data['directive'])
      ? (data['directive'] as Record<string, unknown>)
      : data;

  const evtProjectId =
    typeof payload['projectId'] === 'string'
      ? payload['projectId']
      : typeof data['projectId'] === 'string'
        ? data['projectId']
        : typeof dirObj['projectId'] === 'string'
          ? dirObj['projectId']
          : null;
  const evtItemId =
    typeof payload['itemId'] === 'string'
      ? payload['itemId']
      : typeof data['itemId'] === 'string'
        ? data['itemId']
        : typeof dirObj['itemId'] === 'string'
          ? dirObj['itemId']
          : null;
  const targetSessionId =
    typeof dirObj['targetSessionId'] === 'string'
      ? dirObj['targetSessionId']
      : typeof data['targetSessionId'] === 'string'
        ? data['targetSessionId']
        : typeof data['sessionId'] === 'string'
          ? data['sessionId']
          : null;

  // Enforce strict local scope: never stop on events belonging to a different project/item/session
  if (ctx.projectId && evtProjectId && evtProjectId !== ctx.projectId) {
    return { shouldStop: false, reason: '' };
  }

  if (eventType === 'session_stop') {
    if (targetSessionId && targetSessionId !== ctx.sessionId) {
      return { shouldStop: false, reason: '' };
    }
    const reason = typeof data['reason'] === 'string' && data['reason'] ? data['reason'] : 'session_stop';
    return { shouldStop: true, reason: `session_stop: ${reason}` };
  }

  if (eventType === 'item_solved' || eventType === 'item_terminal') {
    if (ctx.itemId && evtItemId && evtItemId !== ctx.itemId) {
      return { shouldStop: false, reason: '' };
    }
    const status = typeof data['status'] === 'string' ? data['status'] : eventType.toUpperCase();
    const detail = typeof data['reason'] === 'string' ? ` (${data['reason']})` : '';
    return { shouldStop: true, reason: `${eventType}: ${status}${detail}` };
  }

  if (eventType === 'item_paused') {
    if (ctx.itemId && evtItemId && evtItemId !== ctx.itemId) {
      return { shouldStop: false, reason: '' };
    }
    if (data['paused'] === false) {
      return { shouldStop: false, reason: '' };
    }
    const reason = typeof data['reason'] === 'string' && data['reason'] ? data['reason'] : 'paused by supervisor';
    return { shouldStop: true, reason: `item_paused: ${reason}` };
  }

  if (eventType === 'directive_issued') {
    const kind = typeof dirObj['kind'] === 'string' ? dirObj['kind'].toUpperCase() : '';
    if (kind !== 'STOP_IMMEDIATELY' && kind !== 'PAUSE' && kind !== 'DUMP_STATE_AND_STOP') {
      return { shouldStop: false, reason: '' };
    }
    if (targetSessionId && targetSessionId !== ctx.sessionId) {
      return { shouldStop: false, reason: '' };
    }
    if (!targetSessionId && ctx.itemId && evtItemId && evtItemId !== ctx.itemId) {
      return { shouldStop: false, reason: '' };
    }
    const reason =
      typeof dirObj['reason'] === 'string' && dirObj['reason']
        ? dirObj['reason']
        : typeof dirObj['message'] === 'string' && dirObj['message']
          ? dirObj['message']
          : kind;
    return { shouldStop: true, reason: `directive(${kind}): ${reason}` };
  }

  return { shouldStop: false, reason: '' };
}

export async function runRunCommand(argv: readonly string[]): Promise<number> {
  const parsed = parseArgs(argv, {
    booleanFlags: ['scout', 'trust-new-server'],
    valueFlags: [
      'url',
      'token',
      'project',
      'item',
      'title',
      'category',
      'description',
      'endpoint',
      'role',
      'harness',
      'model',
      'tier',
      'budget-min',
      'budget-steps',
      'heartbeat-sec',
      'kill-grace-ms',
      'edge-secret',
      'home',
    ],
  });

  if (getBoolFlag(parsed.flags, 'help')) {
    printRunHelp();
    return 0;
  }

  const childCmd = parsed.hasPassthroughSeparator ? parsed.passthrough : parsed.positionals;
  if (childCmd.length === 0) {
    throw new CliUsageError(
      'Missing command to execute. Usage: agentswarm run [options] -- <command> [args...]',
    );
  }

  const command = childCmd[0]!;
  const commandArgs = childCmd.slice(1);

  const trustNewServer = getBoolFlag(parsed.flags, 'trust-new-server');
  const conn = resolveConnection({
    url: getStringFlag(parsed.flags, 'url'),
    token: getStringFlag(parsed.flags, 'token'),
    project: getStringFlag(parsed.flags, 'project'),
    edgeSecret: getStringFlag(parsed.flags, 'edge-secret'),
    trustNewServer,
    home: getStringFlag(parsed.flags, 'home'),
  });

  const isScout = getBoolFlag(parsed.flags, 'scout');

  const roleRaw = (getStringFlag(parsed.flags, 'role') ?? 'solver') as SessionRole;
  if (!VALID_ROLES.has(roleRaw)) {
    throw new CliUsageError(`Invalid --role "${roleRaw}". Must be one of: solver, verifier, distiller, advisor`);
  }

  const tierRaw = (
    getStringFlag(parsed.flags, 'tier') ?? (isScout ? 'lottery' : 'standard')
  ) as ReliabilityTier;
  if (!VALID_TIERS.has(tierRaw)) {
    throw new CliUsageError(`Invalid --tier "${tierRaw}". Must be one of: high, standard, lottery`);
  }

  const harness = getStringFlag(parsed.flags, 'harness') ?? inferHarnessFromCommand(command);
  const model = getStringFlag(parsed.flags, 'model') ?? 'unknown';
  const budgetMin = getNumberFlag(parsed.flags, 'budget-min') ?? (isScout ? 4 : undefined);
  const budgetSteps = getNumberFlag(parsed.flags, 'budget-steps');
  const heartbeatSec = getNumberFlag(parsed.flags, 'heartbeat-sec') ?? 30;
  const graceMs =
    getNumberFlag(parsed.flags, 'kill-grace-ms') ??
    (process.env['AGENTSWARM_KILL_GRACE_MS'] ? Number(process.env['AGENTSWARM_KILL_GRACE_MS']) : 1500);

  if (budgetMin !== undefined && budgetMin <= 0) {
    throw new CliUsageError('--budget-min must be greater than 0');
  }
  if (budgetSteps !== undefined && budgetSteps <= 0) {
    throw new CliUsageError('--budget-steps must be greater than 0');
  }

  const client = new SwarmHttpClient(conn.url, conn.token, {
    serverFingerprint: conn.serverFingerprint,
    edgeSecret: conn.edgeSecret,
    trustNewServer,
  });
  let itemId = getStringFlag(parsed.flags, 'item');
  const title = getStringFlag(parsed.flags, 'title');
  let projectId: string | undefined;
  let projectLabel = conn.project ?? 'default';

  // Step 1: If --title given without --item, ensure the item first (short-circuit on ALREADY_SOLVED!)
  if (!itemId && title) {
    const ensured = await client.ensureItem({
      project: conn.project,
      title,
      category: getStringFlag(parsed.flags, 'category'),
      description: getStringFlag(parsed.flags, 'description'),
      endpoint: getStringFlag(parsed.flags, 'endpoint'),
      harness,
      model,
      tier: tierRaw,
      role: roleRaw,
      host: os.hostname(),
      os: process.platform,
    });

    const isAlreadyDone =
      ensured.action === 'ALREADY_SOLVED' ||
      ensured.action === 'ALREADY_TERMINAL' ||
      ensured.isTerminal === true ||
      ensured.item?.isTerminal === true;

    if (isAlreadyDone) {
      const statusLabel = ensured.item?.status ?? ensured.action ?? 'SOLVED';
      console.error(
        `[agentswarm] ALREADY_SOLVED (${statusLabel}): "${ensured.item?.title ?? title}" — exiting cleanly without spawning child.`,
      );
      return 0;
    }

    itemId = ensured.item?.id;
    projectId = ensured.project?.id ?? ensured.item?.projectId;
    if (ensured.project?.slug) {
      projectLabel = ensured.project.slug;
    }
  }

  // Step 2: Register local wrapped session
  const registered = await client.registerSession({
    ...(projectId ? { projectId } : {}),
    ...(conn.project ? { project: conn.project } : {}),
    ...(itemId ? { itemId } : {}),
    host: os.hostname(),
    os: process.platform,
    harness,
    model,
    reliabilityTier: tierRaw,
    tier: tierRaw,
    role: roleRaw,
    ...(budgetSteps !== undefined ? { maxSteps: Math.floor(budgetSteps) } : {}),
    ...(budgetMin !== undefined ? { maxDurationSec: Math.max(1, Math.ceil(budgetMin * 60)) } : {}),
  });

  const sessionId = registered.id;
  if (!projectId && registered.projectId) {
    projectId = registered.projectId;
  }
  if (!itemId && registered.itemId) {
    itemId = registered.itemId;
  }

  // Step 3: Start outbound SSE watcher scoped strictly to this local session/item
  const sseParams = new URLSearchParams();
  if (projectId) sseParams.set('projectId', projectId);
  if (itemId) sseParams.set('itemId', itemId);
  sseParams.set('sessionId', sessionId);
  const sseUrl = `${conn.url}/events?${sseParams.toString()}`;

  const stopState: { pendingReason: string | null } = { pendingReason: null };
  let triggerHardStop: ((reason: string, exitCode?: number) => Promise<void>) | null = null;
  let resolveSseReady!: () => void;
  const sseReady = new Promise<void>((resolve) => {
    resolveSseReady = resolve;
  });

  const sseClient = new SseClient({
    url: sseUrl,
    token: conn.token,
    edgeSecret: conn.edgeSecret,
    expectedFingerprint: conn.serverFingerprint,
    onConnect: () => {
      resolveSseReady();
    },
    onFingerprintMismatch: (expected, observed) => {
      const reason = `SERVER_FINGERPRINT_MISMATCH (expected ${expected}, got ${observed})`;
      console.error(
        `[agentswarm] [SECURITY] ${reason} — aborting immediately! Re-verify server or pass --trust-new-server.`,
      );
      if (triggerHardStop) {
        void triggerHardStop(reason, 1);
      } else {
        stopState.pendingReason = reason;
      }
    },
    onMessage: (msg) => {
      const decision = evaluateSseStopEvent(msg, { projectId, itemId, sessionId });
      if (decision.shouldStop) {
        if (triggerHardStop) {
          void triggerHardStop(decision.reason, 0);
        } else {
          stopState.pendingReason = decision.reason;
        }
      }
    },
    onError: () => {
      // SseClient automatically reconnects with backoff; keep child running uninterrupted.
    },
  });
  sseClient.start();

  // Wait briefly (max 400ms) for initial SSE handshake so instant server events aren't missed
  await Promise.race([
    sseReady,
    new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 400);
      t.unref();
    }),
  ]);

  if (stopState.pendingReason) {
    const earlyStopReason = stopState.pendingReason;
    sseClient.close();
    const isSecurityAbort = earlyStopReason.startsWith('SERVER_FINGERPRINT_MISMATCH');
    console.error(
      `[agentswarm] HARD STOP (${earlyStopReason}) received before spawn — exiting without spawning child.`,
    );
    if (!isSecurityAbort) {
      try {
        await client.stopSession(sessionId, earlyStopReason);
      } catch {
        // ignore
      }
    }
    return isSecurityAbort ? 1 : 0;
  }

  // Step 4: Spawn child isolated in its own process group with AgentSwarm context env vars
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    AGENTSWARM_URL: conn.url,
    AGENTSWARM_PROJECT: projectLabel,
    AGENTSWARM_SESSION_ID: sessionId,
    ...(itemId ? { AGENTSWARM_ITEM_ID: itemId } : {}),
    ...(isScout ? { AGENTSWARM_MODE: 'scout' } : {}),
  };

  const child = spawnManagedProcess(command, commandArgs, {
    env: childEnv,
    stdio: 'inherit',
  });

  const childPid = child.pid;
  let hardStopPromise: Promise<void> | null = null;
  let finalExitCode: number | null = null;
  let childExited = false;
  let heartbeatTimer: NodeJS.Timeout | null = null;
  let budgetTimer: NodeJS.Timeout | null = null;

  const cleanupTimersAndSse = () => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (budgetTimer) {
      clearTimeout(budgetTimer);
      budgetTimer = null;
    }
    sseClient.close();
  };

  const notifyServerStopped = async (reason: string) => {
    try {
      await client.stopSession(sessionId, reason);
    } catch {
      // Best-effort server notification; never block hard-stop exit
    }
  };

  triggerHardStop = (reason: string, exitCode = 0): Promise<void> => {
    if (hardStopPromise) return hardStopPromise;
    finalExitCode = exitCode;
    hardStopPromise = (async () => {
      cleanupTimersAndSse();
      console.error(
        `\n[agentswarm] HARD STOP (${reason}) — terminating local process tree (pid=${childPid ?? 'unknown'})...`,
      );
      if (childPid) {
        const res = await killProcessTree(childPid, {
          graceMs: Number.isFinite(graceMs) ? graceMs : 1500,
        });
        console.error(
          `[agentswarm] HARD STOP complete (${res.elapsedMs}ms, sigkill=${res.escalatedToSigkill ? 'yes' : 'no'}).`,
        );
      }
      await notifyServerStopped(reason);
    })();
    return hardStopPromise;
  };

  // Step 5: Periodic heartbeat (default every 30s)
  const hbMs = Math.max(1_000, Math.round(heartbeatSec * 1000));
  heartbeatTimer = setInterval(() => {
    void client
      .heartbeatSession(sessionId, { incrementSteps: 0 })
      .then((res) => {
        const rawDir =
          typeof res.directive === 'string'
            ? res.directive
            : res.directive && typeof res.directive === 'object' && 'kind' in res.directive
              ? String((res.directive as Record<string, unknown>)['kind'] ?? '')
              : res.envelope?.directive ?? '';
        const dir = rawDir.toUpperCase();
        if (
          res.shouldStop === true ||
          res.budgetExceeded === true ||
          res.status === 'STOPPED' ||
          res.session?.status === 'STOPPED' ||
          dir === 'STOP_IMMEDIATELY' ||
          dir === 'PAUSE' ||
          dir === 'DUMP_STATE_AND_STOP'
        ) {
          const reason =
            res.reason ??
            res.envelope?.directiveReason ??
            (res.budgetExceeded ? 'server_budget_exceeded' : dir || 'heartbeat_stop');
          void triggerHardStop(`heartbeat(${reason})`, 0);
        }
      })
      .catch(() => {
        // Transient network hiccup; next heartbeat or SSE will recover
      });
  }, hbMs);
  heartbeatTimer.unref();

  // Step 6: Local wall-clock budget timer
  if (budgetMin !== undefined) {
    const budgetMs = Math.max(50, Math.round(budgetMin * 60 * 1000));
    budgetTimer = setTimeout(() => {
      void triggerHardStop(`LOCAL_BUDGET_EXCEEDED (${budgetMin}m)`, 0);
    }, budgetMs);
    budgetTimer.unref();
  }

  // Step 7: Forward local SIGINT/SIGTERM into full process-tree cleanup
  const onLocalSigint = () => {
    void triggerHardStop('LOCAL_SIGINT', 130);
  };
  const onLocalSigterm = () => {
    void triggerHardStop('LOCAL_SIGTERM', 143);
  };
  process.on('SIGINT', onLocalSigint);
  process.on('SIGTERM', onLocalSigterm);

  const naturalExitCode = await new Promise<number>((resolve) => {
    child.once('error', (err) => {
      childExited = true;
      console.error(`[agentswarm] Failed to spawn "${command}": ${err.message}`);
      resolve(127);
    });
    child.once('exit', (code, signal) => {
      childExited = true;
      if (typeof code === 'number') {
        resolve(code);
      } else if (signal) {
        resolve(128);
      } else {
        resolve(0);
      }
    });
  });

  process.off('SIGINT', onLocalSigint);
  process.off('SIGTERM', onLocalSigterm);
  cleanupTimersAndSse();

  if (hardStopPromise) {
    await hardStopPromise;
    return finalExitCode ?? 0;
  }

  // Child exited naturally on its own: clean up any lingering grandchildren in its group & notify server
  if (childExited && childPid && process.platform !== 'win32') {
    await killProcessTree(childPid, { graceMs: 200 });
  }
  await notifyServerStopped(`child_exit_${naturalExitCode}`);
  return naturalExitCode;
}
