#!/usr/bin/env bash
# Runs the browser tests with a browser in Docker, so that every machine and CI use the same one.
# The tests and the site stay on this machine. Pass a file or --grep to run some of the tests.
set -euo pipefail
cd "$(dirname "$0")/.."

version=$(node -p 'require("./package.json").devDependencies["@playwright/test"]')
container=$(docker run --detach --rm --init --publish 127.0.0.1::3000 --user pwuser --workdir /home/pwuser \
  "mcr.microsoft.com/playwright:v$version-noble" \
  npx --yes "playwright@$version" run-server --port 3000 --host 0.0.0.0)
trap 'docker stop --time 1 "$container" >/dev/null' EXIT

until docker logs "$container" 2>&1 | grep -q "Listening on"; do
  docker inspect "$container" >/dev/null
  sleep 0.2
done
PLAYWRIGHT_SERVER="ws://$(docker port "$container" 3000/tcp)/" npm test -- "$@"
