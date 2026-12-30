# 1. Run the real CLI and script only the model

## Context

Transcript parsers, hooks, and wrappers depend on details of an agent CLI: file formats, event order, and
tool behavior. These details change between versions and are often not documented. A live model makes a test
slow, paid, and different in every run.

## Decision

The library starts the real, installed CLI and replaces only the model. Tools run for real, and the CLI
writes its own history.

## Alternatives

- A fake CLI needs no installation, but it repeats our assumptions about the real one. The project uses one
  only for failures that a real CLI does not produce on demand.
- Recorded transcripts are fast, but they get old without a sign, and they cannot test a hook.

## Consequences

- Tests need an installed CLI and take about a second or more per run.
- Scripted commands really run.
- An update of a CLI can break a test. This is intended, because it can break the user's code too.
