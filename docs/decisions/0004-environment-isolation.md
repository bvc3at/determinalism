# 4. Give each run its own environment

## Context

Tests should work with a locally installed agent without relying on a developer's settings or account.
Requiring a container runtime or configuring a system sandbox for each platform would add setup for
every developer and CI job.

## Decision

Create a fresh home, workspace and XDG directories for each run. Point the agent at the local model
server with a dummy key. Set proxies for external traffic to a closed port.

Callers can [extend the environment](../isolation.md#environment). If they replace a protected value,
`run()` throws a `SetupError` before checking the CLI version. For example, changing `CLAUDE_CONFIG_DIR` would
let the agent write its history in one directory while the library looked for it in another.

## Consequences

- Determinalism needs no container. The agent's own sandbox can have
  [platform-specific requirements](../compatibility.md#codex).
- A program that ignores the proxies can still reach the network. The report records
  `networkIsolation` as `"proxy-environment"`.
- Scripted commands run with the caller's permissions unless the agent restricts them. Use a separate
  sandbox or virtual machine with the access controls your tests require.
