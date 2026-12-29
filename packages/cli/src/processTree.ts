import { spawn, type ChildProcess, type StdioOptions } from 'node:child_process';

export interface SpawnManagedOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdio?: StdioOptions;
}

export interface KillTreeOptions {
  /** Milliseconds to wait after SIGTERM before escalating to SIGKILL on Unix (default: 1500). */
  graceMs?: number;
  /** Platform override for testing. */
  platform?: NodeJS.Platform;
  /** Poll interval in ms while checking process termination (default: 25). */
  pollMs?: number;
}

export interface KillTreeResult {
  pid: number;
  killed: boolean;
  escalatedToSigkill: boolean;
  elapsedMs: number;
}

/**
 * Spawns a child command isolated into its own process group on Unix (`detached: true`)
 * so `killProcessTree` can deterministically terminate the child AND all its grandchildren.
 * On Windows, spawns normally and relies on `taskkill /PID <pid> /T /F`.
 */
export function spawnManagedProcess(
  command: string,
  args: readonly string[],
  options: SpawnManagedOptions = {},
): ChildProcess {
  const isUnix = process.platform !== 'win32';
  return spawn(command, [...args], {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: options.stdio ?? 'inherit',
    detached: isUnix,
    windowsHide: false,
  });
}

function isErrno(err: unknown, code: string): boolean {
  return Boolean(err && typeof err === 'object' && (err as NodeJS.ErrnoException).code === code);
}

/**
 * Returns true if the given PID currently exists (ESRCH => false, EPERM => true).
 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (isErrno(err, 'ESRCH')) return false;
    return true;
  }
}

/**
 * Returns true if ANY process in Unix process group `pgid` is still alive.
 */
export function isProcessGroupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 0) return false;
  if (process.platform === 'win32') return isPidAlive(pgid);
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    if (isErrno(err, 'ESRCH')) return false;
    return true;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function sendUnixSignalToTree(pid: number, signal: NodeJS.Signals): boolean {
  let delivered = false;
  try {
    process.kill(-pid, signal);
    delivered = true;
  } catch (err) {
    if (!isErrno(err, 'ESRCH')) {
      // Fallback to direct pid signaling if not group leader or EPERM on group
      try {
        process.kill(pid, signal);
        delivered = true;
      } catch {
        // ignore
      }
    }
  }
  if (!delivered) {
    try {
      process.kill(pid, signal);
      delivered = true;
    } catch {
      // already gone
    }
  }
  return delivered;
}

function isUnixTreeAlive(pid: number): boolean {
  return isProcessGroupAlive(pid) || isPidAlive(pid);
}

async function killWindowsProcessTree(pid: number): Promise<void> {
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };

    const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });

    const timeout = setTimeout(() => {
      try {
        killer.kill('SIGKILL');
      } catch {
        // ignore
      }
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // ignore
      }
      finish();
    }, 3_000);
    timeout.unref();

    killer.once('exit', () => {
      clearTimeout(timeout);
      finish();
    });
    killer.once('error', () => {
      clearTimeout(timeout);
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // ignore
      }
      finish();
    });
  });
}

/**
 * Deterministically terminates an entire local child process tree (parent + all descendants):
 * - Unix (macOS/Linux): `process.kill(-pid, 'SIGTERM')` -> grace period (default 1.5s) -> `process.kill(-pid, 'SIGKILL')`
 * - Windows: `taskkill /PID <pid> /T /F`
 */
export async function killProcessTree(
  pid: number,
  options: KillTreeOptions = {},
): Promise<KillTreeResult> {
  const startMs = Date.now();
  const platform = options.platform ?? process.platform;
  const graceMs = Math.max(0, options.graceMs ?? 1500);
  const pollMs = Math.max(10, options.pollMs ?? 25);

  if (!Number.isInteger(pid) || pid <= 0) {
    return { pid, killed: false, escalatedToSigkill: false, elapsedMs: 0 };
  }

  if (platform === 'win32') {
    await killWindowsProcessTree(pid);
    return {
      pid,
      killed: true,
      escalatedToSigkill: true,
      elapsedMs: Date.now() - startMs,
    };
  }

  // Unix process-group kill
  if (!isUnixTreeAlive(pid)) {
    return { pid, killed: true, escalatedToSigkill: false, elapsedMs: Date.now() - startMs };
  }

  sendUnixSignalToTree(pid, 'SIGTERM');

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isUnixTreeAlive(pid)) {
      return {
        pid,
        killed: true,
        escalatedToSigkill: false,
        elapsedMs: Date.now() - startMs,
      };
    }
    await sleep(Math.min(pollMs, Math.max(10, deadline - Date.now())));
  }

  // Grace period elapsed and process(es) still alive -> escalate to SIGKILL on entire group
  let escalatedToSigkill = false;
  if (isUnixTreeAlive(pid)) {
    escalatedToSigkill = true;
    sendUnixSignalToTree(pid, 'SIGKILL');

    const killDeadline = Date.now() + 600;
    while (Date.now() < killDeadline) {
      if (!isUnixTreeAlive(pid)) break;
      await sleep(20);
    }
  }

  return {
    pid,
    killed: !isUnixTreeAlive(pid),
    escalatedToSigkill,
    elapsedMs: Date.now() - startMs,
  };
}
