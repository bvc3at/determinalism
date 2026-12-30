# 3. Serve each step once, in order, and reject everything else

## Context

In an early experiment, the model sent the same `Write` instruction three times. The file had the
expected contents and the final reply was correct. A test that checked only those two outcomes would
have missed the extra calls.

## Decision

The server serves each step once, in order. The first step requires a request containing the prompt.
After a tool call, the next step waits for a new result. The call ID must match exactly, and the
result must meet the expectations set on the tool step. A result from an earlier exchange does not count.

Known background requests can repeat or be absent. They never consume a step. If a request matches
neither the next step nor a background rule, the server rejects it and the run fails.

## Consequences

- `run()` detects missing, repeated and out-of-order steps. The caller still
  [checks the effects](../runs.md#what-your-test-checks), such as the contents of the file.
- Each profile chooses a rejection status that the tested CLI does not retry.
- A new request that matches no rule fails the run until we understand it.
- Tool calls within one scenario run in sequence. Independent runs can execute in parallel.
