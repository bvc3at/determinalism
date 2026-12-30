# 3. Serve each step once, in order, and reject everything else

## Context

A mock that answers every similar request hides errors. An agent could retry, skip a tool, or return a wrong
result, and the test would still pass.

## Decision

Only the next step can be served, only once, and only to a request that carries the prompt or the result of
the current call. The server rejects every other request, and the rejection fails the run. Known background
requests are the only exception, and they never consume a step.

## Consequences

- `run()` needs no assertions to detect a broken run.
- A rejection must stop the agent and not start a series of retries. Each profile sets a `rejectStatus` that
  its CLI does not retry.
- A new kind of request in a new CLI version fails runs until the profile knows it.
- Parallel tool calls are not possible, because a step waits for the result of the one before it.
