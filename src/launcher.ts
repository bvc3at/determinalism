// Replaces itself with the agent. The terminal driver adds the variables of the caller to every process
// that it starts, so only a new environment at this point keeps them away from the agent.
import { readFileSync, unlinkSync } from "node:fs";
import type { AgentLaunch } from "./external.ts";

const file = process.argv[2]!;
const { command, args, env } = JSON.parse(readFileSync(file, "utf8")) as AgentLaunch;
unlinkSync(file);
process.execve!(command, [command, ...args], env);
