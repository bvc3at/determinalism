// Checks which tmux commands the shell script runs. The only tmux here is a script that records its
// arguments, and all signals are recorded too. So even a broken owner cannot reach a real server or process.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const HELPER = fileURLToPath(new URL("./support/tmux-owner.sh", import.meta.url));
const PROMPT = "hello agent";

/** Uses only parts of bash itself. The file at the path of the socket says if the session is open. */
const createFakeTmux = (root: string) => String.raw`#!/bin/bash
root='${root}'
line=$(printf '%s\t' "$@")
printf '%s\n' "$line" >> "$root/log"
socket=
while [ "$1" = -f ] || [ "$1" = -S ]; do
  if [ "$1" = -S ]; then socket=$2; fi
  shift 2 || exit 1
done
case "$socket" in "$root"/*) ;; *) exit 1 ;; esac
is_open() { [ -f "$socket" ] && [ "$(<"$socket")" = open ]; }
case "$1" in
  new-session)
    [ ! -e "$root/fail-start" ] || exit 1
    printf open > "$socket" || exit 1 ;;
  has-session)
    is_open || exit 1
    # The agent normally exits before the first check.
    [ -e "$root/stay-open" ] || { printf closed > "$socket"; exit 1; } ;;
  display-message) is_open && printf '%s\n' "$(<"$root/pid")" ;;
  capture-pane) is_open && printf '%s\n' "$(<"$root/screen")" ;;
  send-keys) is_open ;;
  kill-session) is_open && printf closed > "$socket" ;;
  *) exit 1 ;;
esac
`;

function createFixture(t: TestContext) {
  // The space checks the quotes in the shell script.
  const root = mkdtempSync("/tmp/own test-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const directory = join(root, "private");
  mkdirSync(bin);
  mkdirSync(directory, { mode: 0o700 });
  const write = (name: string, text = "") => writeFileSync(join(root, name), text);
  write("log");
  write("signals");
  write("pid", "4242");
  write("screen", `ready\n› ${PROMPT}\ndone`);
  writeFileSync(join(bin, "tmux"), createFakeTmux(root), { mode: 0o755 });

  // Also an owner that ignores the environment of the session finds only the fake tmux.
  const { PATH = "" } = process.env;
  process.env.PATH = bin;
  t.after(() => {
    process.env.PATH = PATH;
  });
  /** All commands so far, after a check that each one names a socket in the private directory. */
  const listCommands = () =>
    readFileSync(join(root, "log"), "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => {
        const [first, config, second, socket = "", ...command] = line.split("\t").slice(0, -1);
        assert.deepEqual([first, config, second], ["-f", "/dev/null", "-S"]);
        assert.equal(dirname(dirname(socket)), directory);
        assert.match(basename(dirname(socket)), /^t-\w{6}$/);
        assert.notEqual(command[0], "kill-server");
        if (command[0] !== "new-session")
          assert.match(command[command.indexOf("-t") + 1] ?? "", /^=agent:?$/);
        return { socket, name: command[0] ?? "", command };
      });
  const listNames = () => listCommands().map(({ name }) => name);

  const env: Record<string, string> = { PATH: bin, TMUX_TMPDIR: directory };

  /** Runs the shell script. `sleep` is the body of a function that replaces the real command. */
  const runHelper = async (changes: Record<string, string> = {}, sleep = ":") => {
    for (const tool of ["cat", "grep", "ls", "mktemp", "seq"]) {
      if (existsSync(join(bin, tool))) continue;
      const path = [`/bin/${tool}`, `/usr/bin/${tool}`].find((candidate) => existsSync(candidate));
      assert.ok(path, `This test needs ${tool}.`);
      symlinkSync(path, join(bin, tool));
    }
    const stubs = join(root, "stubs.sh");
    write("stubs.sh", `kill() { printf '%s\\n' "$*" >> '${root}/signals'; }\nsleep() { ${sleep}; }\n`);
    // The real kill is gone before anything else runs. Without the stubs, a signal is an unknown command.
    // The helper is $0, and its arguments are the same inside and outside of `source`, also for its traps.
    const prologue = `
builtin enable -n kill || exit 97
if type kill >/dev/null 2>&1; then echo "The real kill is still available." >&2; exit 97; fi
source "$1" || exit 97
if [ "$(type -t kill)" != function ] || [ "$(type -t sleep)" != function ]; then
  echo "The stubs are missing." >&2
  exit 97
fi
shift
source "$0" "$@"
`;
    const args = ["--noprofile", "--norc", "-c", prologue, HELPER, stubs, "ready", "done"];
    await run("/bin/bash", args, {
      cwd: root,
      timeout: 20_000,
      env: {
        ...env,
        DETERMINALISM_ARTIFACTS: root,
        DETERMINALISM_COMMAND: "/no such agent",
        DETERMINALISM_EVENTS: join(root, "events"),
        DETERMINALISM_PROMPT: PROMPT,
        DETERMINALISM_WORKSPACE: root,
        ...changes,
      },
    });
  };

  return {
    root,
    directory,
    write,
    listCommands,
    listNames,
    runHelper,
    readSignals: () => readFileSync(join(root, "signals"), "utf8"),
  };
}

/** Changes of the environment that must stop an owner before it runs tmux. */
function createUnsafeChanges(root: string, directory: string): Record<string, string>[] {
  const open = join(root, "open");
  mkdirSync(open);
  chmodSync(open, 0o755);
  const link = join(root, "link");
  symlinkSync(directory, link);
  return [
    { TMUX_TMPDIR: "" },
    { TMUX_TMPDIR: "private" },
    { TMUX_TMPDIR: `${directory}/` },
    { TMUX_TMPDIR: join(root, "missing") },
    { TMUX_TMPDIR: open },
    { TMUX_TMPDIR: link },
    { TMUX: "/no/such/socket,1,0" },
  ];
}

test("the shell script names the same private socket in every command", async (t) => {
  const { listCommands, listNames, readSignals, root, runHelper } = createFixture(t);
  await runHelper();
  assert.equal(new Set(listCommands().map(({ socket }) => socket)).size, 1);
  assert.deepEqual(listNames().slice(-3), ["capture-pane", "display-message", "has-session"]);
  assert.equal(readSignals(), "-HUP -- -4242\n");
  assert.match(readFileSync(join(root, "screen.txt"), "utf8"), /done/);
});

test("the shell script runs nothing after the directory was removed", async (t) => {
  const { directory, listNames, readSignals, runHelper } = createFixture(t);
  // The first sleep is the one before Enter.
  await assert.rejects(runHelper({}, `/bin/rm -rf '${directory}'`));
  assert.deepEqual(listNames(), ["new-session", "capture-pane", "send-keys", "capture-pane"]);
  assert.equal(readSignals(), "");
});

test("the shell script does not clean up after a failed start", async (t) => {
  const { listNames, readSignals, runHelper, write } = createFixture(t);
  write("fail-start");
  await assert.rejects(runHelper());
  assert.deepEqual(listNames(), ["new-session"]);
  assert.equal(readSignals(), "");
});

test("the shell script closes only its own session when the agent ignores the signal", async (t) => {
  const { listCommands, listNames, readSignals, runHelper, write } = createFixture(t);
  write("stay-open");
  // Makes the time limit of the shutdown pass at once.
  await runHelper({}, "SECONDS=$((SECONDS + 10))");
  const commands = listCommands();
  const kills = commands.filter(({ name }) => name === "kill-session");
  assert.deepEqual(
    kills.map(({ command }) => command),
    [["kill-session", "-t", "=agent"]],
  );
  assert.equal(listNames().at(-1), "kill-session");
  assert.equal(listNames().includes("kill-server"), false);
  assert.equal(new Set(commands.map(({ socket }) => socket)).size, 1);
  assert.equal(readSignals(), "-HUP -- -4242\n");
});

test("the shell script never signals a malformed process ID", async (t) => {
  const { readSignals, runHelper, write } = createFixture(t);
  for (const pid of ["", "0", "1", "-1", "012", "12x", "42\n43", "99999999999"]) {
    write("pid", pid);
    await runHelper();
    assert.equal(readSignals(), "", `The process ID was ${JSON.stringify(pid)}.`);
  }
});

test("an unsafe environment stops the shell script before it runs tmux", async (t) => {
  const { directory, listNames, root, runHelper } = createFixture(t);
  for (const changes of createUnsafeChanges(root, directory)) {
    await assert.rejects(runHelper(changes), JSON.stringify(changes));
  }
  assert.deepEqual(listNames(), []);
});
