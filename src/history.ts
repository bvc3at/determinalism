import { mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { copyTree, isMissing, listTranscripts } from "./artifacts.ts";
import { checkTimeout } from "./process.ts";

const DEFAULT_TIMEOUT_MS = 30_000;
const POLL_MS = 50;

export interface SnapshotOptions {
  /**
   * Tells whether the copies have what the test needs. It gets the paths that `snapshot()` would return,
   * and it is called again with new copies until it returns true. An error that it throws ends the wait.
   */
  until?: (paths: string[]) => boolean | Promise<boolean>;
  /** Time limit for the whole call. Default: 30 seconds. */
  timeoutMs?: number;
}

/** The transcripts that the agent writes, while the session is open. */
export interface History {
  /**
   * Copies the transcripts as they are on the disk now, and returns the paths of the copies. The last line
   * of a file can be incomplete. The files are copied one after the other. The copies stay with the saved
   * files of the session.
   *
   * @throws {SnapshotError} when `until` did not accept a copy in time, or when the session ended.
   */
  snapshot(options?: SnapshotOptions): Promise<string[]>;
}

/** No copy of the history met the condition. */
export class SnapshotError extends Error {
  override name = "SnapshotError";
  /** The last copies that `until` saw. */
  readonly paths: string[];

  constructor(message: string, paths: string[]) {
    super(message);
    this.paths = paths;
  }
}

/** Takes a snapshot. The wait for `until` is over when `ended` resolves with the reason. */
export type TakeSnapshot = (options: SnapshotOptions, ended: Promise<Error>) => Promise<string[]>;

/** Prepares snapshots of a directory. Each one gets a numbered directory in `target`. */
export function createSnapshots(source: string, target: string): TakeSnapshot {
  let count = 0;
  return async ({ until, timeoutMs = DEFAULT_TIMEOUT_MS }, ended) => {
    checkTimeout(timeoutMs);
    if (until !== undefined && typeof until !== "function") {
      throw new TypeError('"until" must be a function.');
    }
    const end = performance.now() + timeoutMs;
    const late = `The history did not meet the condition within ${timeoutMs} ms.`;
    let early: string | undefined;
    const atEnd = ended.then(({ message }) => {
      early = `The wait for the history ended early. ${message}`;
      return early;
    });
    /** Why no copy counts any more. Reads the clock, because a condition can block the timer. */
    const findReason = () => early ?? (performance.now() >= end ? late : undefined);
    // One round of the event loop, so an end that is already there comes first.
    const isOver = await Promise.race([ended, delay(0)]);
    if (isOver) throw new SnapshotError(isOver.message, []);
    count += 1;
    const directory = join(target, String(count));
    const next = `${directory}.next`;
    let paths: string[] = [];
    let timer: NodeJS.Timeout | undefined;
    const atLimit = new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve(late), timeoutMs);
    });
    const over = Promise.race([atLimit, atEnd]);
    try {
      for (;;) {
        // Beside the last copy, which stays until this one is complete.
        const isCopied = await copyLive(source, next);
        let reason = findReason();
        if (isCopied && reason === undefined) {
          await rm(directory, { recursive: true, force: true });
          await rename(next, directory);
          paths = await listTranscripts(directory);
          const isAccepted = until === undefined || (await Promise.race([until([...paths]), over]));
          reason = findReason();
          if (isAccepted === true && reason === undefined) return paths;
        }
        reason ??= await Promise.race([over, delay(POLL_MS, undefined)]);
        if (reason !== undefined) {
          throw new SnapshotError(`${reason} The last copy has ${await describeFiles(paths)}.`, paths);
        }
      }
    } finally {
      clearTimeout(timer);
      await rm(next, { recursive: true, force: true });
    }
  };
}

/**
 * Tells whether a transcript has a complete line with this text. The format of the lines does not matter, so the text
 * must be one that nothing else contains.
 */
export async function hasLineWith(directory: string, text: string): Promise<boolean> {
  try {
    for (const path of await listTranscripts(directory)) {
      const content = await readFile(path);
      const index = content.indexOf(text);
      if (index !== -1 && content.includes("\n", index)) return true;
    }
  } catch (error) {
    // The agent has not written anything yet, or it replaced a file.
    if (!isMissing(error)) throw error;
  }
  return false;
}

/** Copies a directory that changes at the same time. Returns false when a file disappeared meanwhile. */
async function copyLive(source: string, destination: string): Promise<boolean> {
  await rm(destination, { recursive: true, force: true });
  // An agent that has not started yet has no transcripts.
  await mkdir(destination, { recursive: true });
  try {
    await copyTree(source, destination);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

async function describeFiles(paths: readonly string[]): Promise<string> {
  const sizes = await Promise.all(
    paths.map(async (path) => `${path} (${(await stat(path)).size} bytes)`),
  );
  return sizes.length === 0 ? "no transcript" : sizes.join(", ");
}
