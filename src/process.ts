import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, readdir, readlink, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { SetupError } from "./errors.ts";

const run = promisify(execFile);

/** Time between SIGTERM and SIGKILL. */
const TERMINATE_GRACE_MS = 2_000;
/** Time to wait for output pipes after the agent and its children are gone. */
const DRAIN_MS = 2_000;

export interface ProcessOptions {
  command: string;
  args: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
  timeoutMs: number;
  /** Processes whose working directory is inside this directory belong to the run. */
  sandboxRoot: string;
}

export interface ProcessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  durationMs: number;
  /** Processes of this run that survived SIGKILL. Normally empty. */
  survivors: number[];
}

/** Runs a command to completion or timeout, then removes every process it left behind. */
export async function runProcess(options: ProcessOptions): Promise<ProcessResult> {
  const started = performance.now();
  const child = spawn(options.command, options.args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ["ignore", "pipe", "pipe"],
    // A new process group, so signals reach the agent's children and not the caller.
    detached: true,
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));

  const exited = new Promise<void>((resolve, reject) => {
    child.once("exit", () => resolve());
    child.once("error", (error) => {
      reject(new SetupError(`Cannot start ${options.command}: ${error.message}`));
    });
  });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  if (child.pid !== undefined) trackLeader(child.pid);

  try {
    let timedOut = false;
    const tracked = new Map<number, ProcessInfo>();
    if (!(await settlesWithin(exited, options.timeoutMs))) {
      timedOut = true;
      // Agents run commands in separate sessions. Record them before their parent disappears.
      for (const info of await findOwned(child.pid!, options.sandboxRoot, tracked)) {
        tracked.set(info.pid, info);
      }
      signalGroup(child.pid, "SIGTERM");
      for (const { pid } of tracked.values()) signal(pid, "SIGTERM");
      if (!(await settlesWithin(exited, TERMINATE_GRACE_MS))) signalGroup(child.pid, "SIGKILL");
      await exited;
    }
    const durationMs = Math.round(performance.now() - started);
    const survivors = await killOwned(child.pid!, options.sandboxRoot, tracked);
    if (!(await settlesWithin(closed, DRAIN_MS))) {
      child.stdout.destroy();
      child.stderr.destroy();
    }
    return {
      exitCode: child.exitCode,
      signal: child.signalCode,
      timedOut,
      stdout,
      stderr,
      durationMs,
      survivors,
    };
  } finally {
    if (child.pid !== undefined) leaders.delete(child.pid);
  }
}

/** Agents that are running now. */
const leaders = new Set<number>();
let exitHookInstalled = false;

/** Makes sure that an agent does not outlive a caller that exits or crashes during a run. */
function trackLeader(pid: number): void {
  leaders.add(pid);
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on("exit", () => {
    for (const leader of leaders) signalGroup(leader, "SIGKILL");
  });
}

/** Finds an executable by path or by name on PATH. */
export async function resolveExecutable(nameOrPath: string): Promise<string> {
  const candidates = nameOrPath.includes(sep)
    ? [resolve(nameOrPath)]
    : (process.env.PATH ?? "")
        .split(delimiter)
        .filter((directory) => isAbsolute(directory))
        .map((directory) => join(directory, nameOrPath));
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      if ((await stat(candidate)).isFile()) return candidate;
    } catch {
      // Try the next directory.
    }
  }
  throw new SetupError(
    `Cannot find the executable "${nameOrPath}". Install it, or pass its path in "binary".`,
  );
}

/** Runs `command --version` and returns its trimmed output. */
export async function readVersion(
  command: string,
  cwd: string,
  env: Readonly<Record<string, string>>,
): Promise<string> {
  try {
    const { stdout } = await run(command, ["--version"], {
      cwd,
      env,
      timeout: 15_000,
      killSignal: "SIGKILL",
    });
    return stdout.trim();
  } catch (error) {
    throw new SetupError(`"${command} --version" failed: ${(error as Error).message}`);
  }
}

interface ProcessInfo {
  pid: number;
  ppid: number;
  pgid: number;
}

async function killOwned(
  leader: number,
  sandboxRoot: string,
  tracked: ReadonlyMap<number, ProcessInfo>,
): Promise<number[]> {
  let owned: ProcessInfo[] = [];
  // Repeat, because a process can fork between the scan and the signal.
  for (let attempt = 0; attempt < 5; attempt += 1) {
    owned = await findOwned(leader, sandboxRoot, tracked);
    if (owned.length === 0) return [];
    for (const { pid } of owned) signal(pid, "SIGKILL");
    await delay(50);
  }
  return owned.map(({ pid }) => pid);
}

/**
 * Lists live processes of a run: the agent's process group, its descendants, processes tracked
 * earlier, and processes whose working directory is inside the sandbox.
 */
async function findOwned(
  leader: number,
  sandboxRoot: string,
  tracked: ReadonlyMap<number, ProcessInfo>,
): Promise<ProcessInfo[]> {
  const [processes, inSandbox] = await Promise.all([listProcesses(), listWorkingIn(sandboxRoot)]);
  const owned = new Set<number>([leader]);
  for (const info of processes) {
    const known = tracked.get(info.pid);
    // The group must match too, in case the system reused the process ID.
    if (info.pgid === leader || inSandbox.has(info.pid) || known?.pgid === info.pgid) {
      owned.add(info.pid);
    }
  }
  for (let size = 0; size !== owned.size; ) {
    size = owned.size;
    for (const info of processes) if (owned.has(info.ppid)) owned.add(info.pid);
  }
  return processes.filter((info) => owned.has(info.pid));
}

async function listProcesses(): Promise<ProcessInfo[]> {
  const { stdout } = await run("ps", ["-axo", "pid=,ppid=,pgid=,stat="], { maxBuffer: 1 << 24 });
  return stdout
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((fields) => fields.length === 4 && !fields[3]!.startsWith("Z"))
    .map(([pid, ppid, pgid]) => ({ pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid) }));
}

async function listWorkingIn(directory: string): Promise<Set<number>> {
  const isInside = (path: string) => path === directory || path.startsWith(directory + sep);
  const pids = new Set<number>();
  if (process.platform === "linux") {
    for (const entry of await readdir("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      const path = await readlink(`/proc/${entry}/cwd`).catch(() => "");
      if (isInside(path)) pids.add(Number(entry));
    }
    return pids;
  }
  const args = ["-w", "-a", "-u", String(process.getuid!()), "-d", "cwd", "-Fpn"];
  // lsof exits with 1 when it cannot inspect some process, and its output is still valid.
  const stdout = await run("/usr/sbin/lsof", args, { maxBuffer: 1 << 24 }).then(
    (result) => result.stdout,
    (error: { stdout?: string }) => error.stdout ?? "",
  );
  let pid = 0;
  for (const line of stdout.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && isInside(line.slice(1))) pids.add(pid);
  }
  return pids;
}

function signalGroup(pid: number | undefined, name: NodeJS.Signals): void {
  if (pid !== undefined) signal(-pid, name);
}

function signal(pid: number, name: NodeJS.Signals): void {
  try {
    process.kill(pid, name);
  } catch (error) {
    // ESRCH: already gone. EPERM: macOS returns it for zombies. Real survivors are reported.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ESRCH" && code !== "EPERM") throw error;
  }
}

async function settlesWithin(promise: Promise<void>, ms: number): Promise<boolean> {
  const timer = new AbortController();
  try {
    return await Promise.race([
      promise.then(() => true),
      delay(ms, false, { signal: timer.signal }).catch(() => false),
    ]);
  } finally {
    timer.abort();
  }
}
