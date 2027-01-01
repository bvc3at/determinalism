# Isolation and security

By default, Determinalism configures the agent to use a local model and temporary settings. You can
run a test without signing in. The agent and its tools still run on your machine.

**Scripted commands are real.** Codex normally uses its `workspace-write` sandbox. In a
[terminal session](terminal.md) with `permissions: "ask"`, an approved Codex `shell()` command runs
outside that sandbox. Claude Code runs commands with your permissions. Only approve commands you
would run yourself.

## What a run gets

Each run gets a new home directory, XDG directories, workspace and model server on `127.0.0.1`. After
the run, the library tries to stop leftover processes and delete the sandbox. See [Known limits](#known-limits).

The profile trusts the temporary workspace and configures the agent to allow scripted tools. Each run
gets a short, private directory for sockets in `/tmp`, even if `TMPDIR` points elsewhere. The session
needs a writable `/tmp`.

In an [external session](external.md), give every tmux command the same absolute socket path with
`-S`. Choose a fresh path inside the private directory for each server. If `TMUX_TMPDIR` disappears,
tmux can fall back to your default server. Stop the agent and its terminal before calling `finish()`
or `close()`. Repeated cleanup must leave the terminal alone.

## Environment

The agent sees `PATH` and an otherwise fixed environment with a dummy key. It sees no other variable of
the calling process. `DETERMINALISM_LAUNCH_ID` is new for every process that the library starts. The cleanup uses it to
recognize what the agent left behind. The library replaces a value of it in `env`.

`env` adds variables and can replace `PATH`, `SHELL`, `LANG`, `TZ` and `NO_COLOR`. An entry that replaces
any other default, such as `HOME`, a proxy, or the model address, throws a `SetupError`. The same
applies to `TMUX`, which could select an existing server. `args`, and variables that the run does not set itself, can still redirect an agent,
so pass only what you need and not your whole `process.env`.

## Network

The proxy variables of the agent point to a closed port, so a client that respects them cannot reach
another host. The operating system does not enforce this, so a client that ignores the variables can
still reach the network.

## Credentials

The agent gets a dummy key. When a request reaches the local server with an `x-api-key` or
`Authorization` header, the server compares the credential with that key. A different value fails
the run with a `credentials` issue. The issue omits the value and the journal omits request headers.
This check covers only requests that reach the local server.

## Data

- The library itself sends nothing to other hosts and has no telemetry.
- The model server listens only on `127.0.0.1`. With the default profile, the agent sends the prompt
  there. Custom arguments, extra environment variables or machine-wide settings can redirect traffic.
- The library writes to the sandbox and to the artifact directory. The sandbox is deleted after the run,
  and the artifacts stay until you delete them.
- Artifacts contain prompts, tool results, and absolute paths. Review them before you share them, for
  example as files of a public CI job.

## Known limits

- Machine-wide agent settings that an administrator installed still apply.
- A process that leaves its session, its parent, and the sandbox directory is not found by the cleanup.
- A process that works in the sandbox can also belong to another program, such as a watcher that your test started.
  The library stops it only when something [proves that the agent started it](architecture.md#terminal-ownership).
  Otherwise it waits up to 2 seconds for its end, and then reports a `cleanup` issue with the process ID. Stop your own
  programs in the workspace before you end or stop the agent.
- On macOS, the library cannot see where a process comes from after its parent ended. When it did not find the process
  before and has no other proof, it reports it and does not stop it. When the system answers slowly, a cleanup stops
  after 2 seconds of checks and reports the processes that it did not check.
- When the system does not list its processes within 5 seconds, the library cannot recognize what an agent that ended
  left behind. It stops nothing then, and reports a `cleanup` issue.
- If a signal kills a TypeScript caller, the agent and sandbox may remain. The `with` command handles
  SIGINT, SIGTERM and SIGHUP.

To report a vulnerability, see the [security policy](../.github/SECURITY.md).
