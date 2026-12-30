# Development commands. Run `just` to list them.

cog := "cog --config .config/cog.toml"

_default:
    @just --list --unsorted

# Install the dependencies and the Git hooks
setup:
    npm ci
    prek install --config .config/prek.toml --allow-missing-config

# Everything that CI checks and that needs no agent CLI
check: lint test-offline test-package commits

# Formatting, lint, spelling, workflows and unused code
lint:
    prek run --config .config/prek.toml --all-files
    npx knip

# Format the code and fix what can be fixed automatically
fmt:
    npm run fmt

# All tests. Needs codex and claude on PATH
test:
    npm test

# Tests that need no agent CLI
test-offline:
    npm run test:offline

# Install the packed package in an empty project and use it
test-package:
    npm run test:package

# All tests with the agent versions that CI uses
test-pinned:
    npm ci --prefix dev/agents
    PATH="$PWD/dev/agents/node_modules/.bin:$PATH" npm test

# Show the website while you write. `just site --host` also serves it to your network
site *args:
    npm ci --prefix site
    npm run dev --prefix site -- {{ args }}

# Build the website and test it with a browser in Docker
test-site:
    npm run build --prefix site
    site/test/docker.sh

# Record the terminal scenes of the website again. Needs codex and claude on PATH
record-demo:
    npm run build
    node dev/scripts/record-demo.ts

# Commit messages since the latest release
commits:
    {{ cog }} check $(git describe --tags --abbrev=0 --match 'v*' >/dev/null 2>&1 && echo --from-latest-tag)

# Links in the documentation. Needs lychee
links:
    lychee --config .config/lychee.toml README.md AGENTS.md docs .github

# Changes since the latest release, as they will appear in the changelog
changelog:
    {{ cog }} changelog

# Update the version and the changelog, commit and tag. Pushes nothing
release version:
    {{ cog }} bump --version {{ version }}
