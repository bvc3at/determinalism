# Continuous integration

The tests need no secret. The model is local and the agent gets a dummy key, so they also run for pull
requests from forks.

## Pin the agents

Install the agents as development dependencies with exact versions. npm puts them on the `PATH` of its
scripts, where the library finds them.

```sh
npm install --save-dev --save-exact @anthropic-ai/claude-code@2.1.358 @openai/codex@0.180.0
```

A new version of an agent can change its requests, its transcripts or its hooks. If Dependabot or Renovate
updates these packages, the tests of the pull request show whether your code still works.

## GitHub Actions

```yaml
name: Agent tests

on:
  push:
    branches: [main]
  pull_request:

permissions:
  contents: read

jobs:
  test:
    runs-on: ubuntu-24.04
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: 24
          cache: npm
      # Only for Codex, which runs commands in bubblewrap. Ubuntu denies it user namespaces by default.
      - name: Allow the sandbox of Codex
        run: |
          sudo apt-get update
          sudo apt-get install --yes bubblewrap apparmor-profiles
          sudo install -m 0644 /usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/
          sudo apparmor_parser -r /etc/apparmor.d/bwrap-userns-restrict
      - run: npm ci
      - run: npm test
```

macOS runners need no extra step. For containers, see [Codex on Linux](troubleshooting.md#codex-on-linux).

## Slow machines

An agent can need several seconds to start on a busy runner. If runs time out, raise
[`timeoutMs`](runs.md#options) or run fewer tests at the same time. Give the test itself more time than the
run, because setup and cleanup are not part of `timeoutMs`.

## Keep the files of a failed run

By default, the files go to a temporary directory, which the runner deletes. To keep them, set
`artifactsDir` to a new directory for each run and upload it.

The files contain prompts, tool output, and absolute paths. In a public repository, everyone can download
them, so upload only what you would publish. [Data](isolation.md#data) lists what is saved.
