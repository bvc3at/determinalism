# Security policy

## Report a vulnerability

Use [private vulnerability reporting](https://github.com/bvc3at/determinalism/security/advisories/new).
Do not open a public issue.

Include the version, a scenario that shows the problem, and what an attacker gains. Remove secrets and
private paths from logs and artifacts first.

Only the latest release gets security fixes.

## What counts as a vulnerability

[Isolation and security](../docs/isolation.md) describes what a run protects and what it does not.
Examples of a vulnerability:

- An agent gets a credential, a configuration file, or an environment variable of the caller that the
  documentation says it does not get.
- The model server accepts connections from another machine.
- A run writes or deletes files outside its sandbox and its artifact directory, although no scripted
  command does.

These are documented limits and not vulnerabilities:

- Scripted commands run for real. Claude Code runs them with the permissions of the caller.
- The operating system does not enforce the network isolation.
- `args` and additional `env` entries can redirect an agent.
