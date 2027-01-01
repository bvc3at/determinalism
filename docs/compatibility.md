# Compatibility

## Tested versions

| Software | Tested in CI | Also run by hand |
| --- | --- | --- |
| Codex | the version in [`dev/agents/package.json`](../dev/agents/package.json) | |
| Claude Code | the version in [`dev/agents/package.json`](../dev/agents/package.json) | |
| Node.js | 22.18 and 26, and 24 with the real agents | |
| macOS | 15, arm64 | 26, x86_64 |
| Linux | Ubuntu 24.04, x86_64 | Debian 12 in a container, x86_64 |

Dependabot looks for new agent versions every week. An update is merged automatically when all checks pass.

Other versions may work. If an update changes the requests or tool results so they no longer match the
scenario, the run fails with an [issue](troubleshooting.md). A change to a transcript format or hook
event can leave the model exchange unchanged. [Test those effects](runs.md#what-your-test-checks)
against each agent version you support.

Windows is not supported.

## Limits of a run

- `run()` and `determinalism with` have one prompt and one turn. A [conversation](scenarios.md#conversations)
  needs a terminal session or an external session.
- For an [external session](external.md), prepare the environment before starting the agent or its terminal
  server.
- The new user message must contain the original prompt. A slash command can fail if the agent
  replaces the prompt with its expansion.
- In a conversation, the agent must send every earlier tool call and reply of the model again, in the same
  order. The model compares the reply texts, and the ID, tool and input of each call. It rejects a history that was
  shortened or summarized. The input counts from the request that returns the result of the call, so an agent
  could use its own form of it.

### Terminal sessions

Screen checks depend on how each CLI draws its interface. A layout change can cause a wait to time
out even when the model exchange succeeds. On busy machines, give `ready()` more time or run fewer
sessions in parallel. See [Driving the terminal](terminal.md#driving-the-terminal).

### Restarts

The tested versions of both agents continue a conversation by its ID, and send its whole history again.
[`resume()`](terminal.md#restart-the-agent) starts `codex resume <id>` or `claude --resume <id>`, followed by your
`args`. When the agent does not accept an argument there, `resume()` fails. For example, Codex refuses `--add-dir`.

A restart is possible only between two turns. The library does not test how an agent recovers from a crash in the
middle of a turn, and a conversation ends with its session.

### Forks

[`fork()`](terminal.md#fork-the-conversation) starts `codex fork <id>` or `claude --resume <id> --fork-session`, followed by
the address of its model server for Codex, or the scripted tools for Claude Code, and by your `args`. With the tested
versions, the first process can go on at the same time. Turns at the same time, and forks of a fork, are not supported.

`fork()` needs an agent that saves the ID of a response in its transcript. Both tested versions do. Otherwise it fails at
its time limit.

### Checkpoints

With the tested versions of both agents, these records are on the disk while the model holds a response: the
prompt before the first step of a turn, the result of a call before the next step, and the reply of a turn
before the next turn. Claude Code writes them a moment after its request. Another version can keep a record in
memory for longer. Then a [snapshot](checkpoints.md#copy-the-history) that waits for it fails.

A held response also uses the time limits of the agent. In a run by hand, both agents waited 45 seconds for it.

### Codex

- On Linux, Codex runs every command in a sandbox that needs unprivileged user namespaces. Ubuntu 24.04 and
  Docker restrict them by default. See [Codex on Linux](troubleshooting.md#codex-on-linux).
- A `shell` step must finish within 30 seconds, the longest that Codex waits for a command. A command that
  is still running fails the run, also when `tool()` started it.
- `tool()` cannot call tools inside a namespace, such as `spawn_agent`, or custom tools with free-form
  input.
- `read` and `write` steps are not available, because Codex has no such tools.

### Background requests

Neither tested CLI sent background requests in headless mode. Both can ask for a title in a terminal.
The built-in rules recognize the shape of the last user message. A new template may require a profile
update.

[Isolation and security](isolation.md#known-limits) lists the limits of the isolation.

## Versions of this package

The package follows [Semantic Versioning](https://semver.org). Before 1.0, a minor version can contain
breaking changes, and the [release notes](https://github.com/bvc3at/determinalism/releases) name them.

The public contract is:

- the exports and types of `determinalism` and `determinalism/terminal`,
- the issue codes,
- the names of the saved files, and the fields `ok` and `issues` of `report.json`.

The text of messages, the content of `journal.json` beyond its [documented meaning](runs.md#saved-files),
and all other files of the package can change in every version.

A new agent version can need a new version of this package. Support for older agent versions can end in a
minor version.
