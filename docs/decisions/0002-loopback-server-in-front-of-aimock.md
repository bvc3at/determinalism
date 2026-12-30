# 2. Put our own server in front of AIMock

## Context

Two things can change independently. A model provider can change how it streams a tool call. An agent
CLI can change which tools it offers or when it asks for a title. Implementing each provider's streaming
protocol here would make us responsible for tracking both kinds of change.

[AIMock](https://www.npmjs.com/package/@copilotkit/aimock) already encodes and streams responses for the
providers we use. Its journal alone cannot tell us whether the agent contacted an unexpected endpoint.
For example, AIMock answers `GET /v1/models` without recording it.

## Decision

Our HTTP server listens on `127.0.0.1`. It passes only POST requests for the profile's model endpoint to
AIMock. It records and rejects every other request that reaches it.

Determinalism interprets each agent's requests and decides [which step can answer](0003-strict-serving.md).
AIMock evaluates the rules, streams the response and journals the exchange.

## Consequences

- We maintain the agent profiles, request parsers and checks. We can pick up changes to response
  encoding by updating AIMock.
- Only `src/model.ts` depends on AIMock. Its step counter relies on AIMock evaluating each rule
  synchronously and at most once per request. We pin the exact version and test upgrades for duplicate,
  concurrent and out-of-order requests.
