# 4. Isolate with the environment, not with the operating system

## Context

A run must not read the configuration or the credentials of the user, and must not contact a live model.
Containers and operating system sandboxes can enforce this, but they differ between macOS and Linux, and the
agent under test would no longer be the one that is installed on the machine.

## Decision

A run gets a new home directory, a fixed environment, and proxy variables that point to a closed port. The
model server checks the credentials of every request. The documentation names what this does not protect.

## Consequences

- Runs need no privileges and no container, and work the same way on macOS and Linux.
- A program that ignores the proxy variables can still reach the network. `report.json` says so in
  `networkIsolation`.
- Scripted commands have the permissions of the caller, unless the agent has its own sandbox.
- Users who need stronger isolation run the whole test in a container or a virtual machine.
