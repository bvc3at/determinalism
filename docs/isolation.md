# Isolation and security

A run must not touch your agent configuration, use your account, or depend on your machine. This page
says how far that goes.

**Scripted commands are real.** Codex runs them in its own `workspace-write` sandbox. Claude Code runs
them with your permissions, so script only commands that you would run yourself.

## What a run gets

Each run gets a new home directory, XDG directories, workspace, and model server on `127.0.0.1`. After
the run, the remaining processes of the agent are stopped and the sandbox is deleted.

## Environment

The agent sees `PATH` and an otherwise fixed environment with a dummy key. It sees no other variable of
the calling process.

`env` adds variables and can replace `PATH`, `SHELL`, `LANG`, `TZ` and `NO_COLOR`. An entry that replaces
any other default, such as `HOME`, a proxy, or the model address, throws a `SetupError`. This is not
complete protection. `args`, and variables that the run does not set itself, can still redirect an agent,
so pass only what you need and not your whole `process.env`.

## Network

The proxy variables of the agent point to a closed port, so a client that respects them cannot reach
another host. The operating system does not enforce this, so a client that ignores the variables can
still reach the network.

## Credentials

The agent gets a dummy key. The model server compares the key of every request with it, and another value
fails the run with a `credentials` issue. The issue does not contain the value. The journal has request
bodies and no headers.

## Data

- The library itself sends nothing to other hosts and has no telemetry.
- The model server is on your machine and listens only on `127.0.0.1`. No live model sees the prompt.
- The library writes to the sandbox and to the artifact directory. The sandbox is deleted after the run,
  and the artifacts stay until you delete them.
- Artifacts contain prompts, tool results, and absolute paths. Review them before you share them, for
  example as files of a public CI job.

## Known limits

- Machine-wide agent settings that an administrator installed still apply.
- A process that leaves its session, its parent, and the sandbox directory is not found by the cleanup.
- If a signal kills the calling process, the agent is not stopped and the sandbox stays on disk.

To report a vulnerability, see the [security policy](../.github/SECURITY.md).
