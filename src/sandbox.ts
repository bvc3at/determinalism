import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { assertWorkspacePath } from "./scenario.ts";

/** A private directory tree for one run. */
export interface Sandbox {
  root: string;
  home: string;
  workspace: string;
  /** Files of the launcher itself, outside the workspace and the home directory. */
  scratch: string;
  /** For Unix sockets, whose paths must be shorter than most temp directories allow. */
  sockets: string;
  env: Record<string, string>;
  remove(): Promise<void>;
}

/** Nothing listens on the discard port, so proxied connections fail at once. */
const DEAD_PROXY = "http://127.0.0.1:9";
const NO_PROXY = "127.0.0.1,localhost";

export async function createSandbox(files: Readonly<Record<string, string>>): Promise<Sandbox> {
  for (const path of Object.keys(files)) assertWorkspacePath(path, "Workspace file");
  // Agents compare resolved paths, and the macOS temp directory is behind a symlink.
  const root = await mkdtemp(join(await realpath(tmpdir()), "determinalism-"));
  let sockets: string | undefined;
  const remove = async () => {
    const directories = [root, sockets].filter((directory) => directory !== undefined);
    // Independent of each other, so a failure of one must not keep the other.
    const removals = await Promise.allSettled(
      directories.map((directory) =>
        rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
      ),
    );
    const failures = removals.filter((removal) => removal.status === "rejected");
    if (failures.length > 0) {
      throw new Error(failures.map(({ reason }) => (reason as Error).message).join("\n"));
    }
  };
  try {
    sockets = await mkdtemp(join(await realpath("/tmp"), "det-"));
    const path = (name: string) => join(root, name);
    const sandbox: Sandbox = {
      root,
      home: path("home"),
      workspace: path("workspace"),
      scratch: path("scratch"),
      sockets,
      env: {
        // The executable search path is the only value taken from the caller's environment.
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        HOME: path("home"),
        TMPDIR: path("tmp"),
        XDG_CONFIG_HOME: path("xdg/config"),
        XDG_CACHE_HOME: path("xdg/cache"),
        XDG_DATA_HOME: path("xdg/data"),
        XDG_STATE_HOME: path("xdg/state"),
        XDG_RUNTIME_DIR: path("xdg/runtime"),
        // Without it, a plain `tmux` command reaches the server of the user.
        TMUX_TMPDIR: sockets,
        SHELL: "/bin/sh",
        LANG: "en_US.UTF-8",
        TZ: "UTC",
        NO_COLOR: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        HTTP_PROXY: DEAD_PROXY,
        HTTPS_PROXY: DEAD_PROXY,
        ALL_PROXY: DEAD_PROXY,
        NO_PROXY,
        http_proxy: DEAD_PROXY,
        https_proxy: DEAD_PROXY,
        all_proxy: DEAD_PROXY,
        no_proxy: NO_PROXY,
      },
      remove,
    };
    const directories = [sandbox.home, sandbox.workspace, sandbox.scratch, sandbox.env.TMPDIR!].concat(
      Object.entries(sandbox.env)
        .filter(([name]) => name.startsWith("XDG_"))
        .map(([, directory]) => directory),
    );
    for (const directory of directories) await mkdir(directory, { recursive: true, mode: 0o700 });
    for (const [name, content] of Object.entries(files)) {
      const file = join(sandbox.workspace, name);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, content);
    }
    return sandbox;
  } catch (error) {
    await discardSandbox({ root, remove }, error);
    throw error;
  }
}

/** Removes the sandbox after `error`. A failed removal is added to that error and never hides it. */
export async function discardSandbox(
  { root, remove }: Pick<Sandbox, "root" | "remove">,
  error: unknown,
): Promise<void> {
  try {
    await remove();
  } catch (failure) {
    if (!(error instanceof Error)) return;
    error.message += `\nCould not remove the sandbox ${root}: ${(failure as Error).message}`;
  }
}
