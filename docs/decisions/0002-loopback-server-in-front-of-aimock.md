# 2. Put our own server in front of AIMock

## Context

[AIMock](https://www.npmjs.com/package/@copilotkit/aimock) implements the streaming protocols of several
model providers. It does not journal requests to unknown paths, and it answers some of them. A run must
notice every request of the agent.

## Decision

Our own HTTP server listens on `127.0.0.1`. It passes requests for the model endpoint to AIMock, and records
and rejects all others. AIMock journals the model requests and encodes the responses. It asks a rule from
`src/model.ts` which step answers a request.

## Consequences

- The project does not maintain the streaming protocols.
- `src/model.ts` depends on how AIMock evaluates its rules: at most once per request, and synchronously. The
  exact version of AIMock is therefore pinned, and an update needs a passing test suite.
- Another library could replace AIMock with changes in one module.
