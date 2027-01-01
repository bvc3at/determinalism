// Replaces itself with the agent. The terminal driver adds the variables of the caller to every process
// that it starts, so only a new environment at this point keeps them away from the agent.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentLaunch } from "./external.ts";

const POLL_MS = 10;
/** Longer than the library waits for the driver. It matters only when the library is gone. */
const WAIT_MS = 30_000;

const directory = process.argv[2]!;
const file = join(directory, "launch.json");
// The agent starts only when the library knows this process. The library removes the directory when it gives up.
for (const end = performance.now() + WAIT_MS; !existsSync(file); await delay(POLL_MS)) {
  if (!existsSync(directory) || performance.now() > end) process.exit(1);
}
const { command, args, env, cwd, pid } = JSON.parse(readFileSync(file, "utf8")) as AgentLaunch & {
  pid: number;
};
// This process works in the directory above it, because not every system can remove a directory that is in use.
rmSync(directory, { recursive: true });
if (pid !== process.pid) {
  process.stderr.write(`The terminal driver reported the process ${pid} instead of ${process.pid}.\n`);
  process.exit(1);
}
// Until now, the working directory showed the library which process this is.
process.chdir(cwd);
process.execve!(command, [command, ...args], env);
