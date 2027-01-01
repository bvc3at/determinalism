import { cp, lstat, mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SetupError } from "./errors.ts";
import type { JournalRecord } from "./model.ts";

/** Files saved outside the sandbox. They stay after cleanup, and the caller owns them. */
export interface SessionArtifacts {
  dir: string;
  /** Machine-readable summary of the run. */
  report: string;
  /** Every request that reached the model server. */
  journal: string;
  /** Copy of the workspace as the agent left it. */
  workspace: string;
  /** Copies of the transcripts that the agent wrote. */
  transcripts: string[];
}

/** The files of a run that the library started itself. */
export interface Artifacts extends SessionArtifacts {
  stdout: string;
  stderr: string;
}

/** Creates the artifact directory. An existing directory must be empty, so runs never mix. */
export async function createArtifacts(requested: string | undefined): Promise<SessionArtifacts> {
  let dir: string;
  if (requested === undefined) {
    dir = await mkdtemp(join(tmpdir(), "determinalism-artifacts-"));
  } else {
    dir = resolve(requested);
    await mkdir(dir, { recursive: true });
    if ((await readdir(dir)).length > 0) {
      throw new SetupError(`The artifact directory ${dir} is not empty.`);
    }
    // Two runs can see the same empty directory, but only one can create the file. The final report
    // replaces it.
    await writeFile(join(dir, "report.json"), "", { flag: "wx" }).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      throw new SetupError(`The artifact directory ${dir} is used by another run.`);
    });
  }
  return {
    dir,
    report: join(dir, "report.json"),
    journal: join(dir, "journal.json"),
    workspace: join(dir, "workspace"),
    transcripts: [],
  };
}

export interface ArtifactSources {
  workspace: string;
  transcripts: string;
  journal: readonly JournalRecord[];
  /** More text files to write, by path. */
  files?: Readonly<Record<string, string>>;
}

/** Saves everything it can. Returns the errors, so one bad file does not hide the others. */
export async function saveArtifacts(
  artifacts: SessionArtifacts,
  sources: ArtifactSources,
): Promise<Error[]> {
  const transcripts = join(artifacts.dir, "transcripts");
  const results = await Promise.allSettled([
    writeFile(artifacts.journal, `${JSON.stringify(sources.journal, null, 2)}\n`),
    ...Object.entries(sources.files ?? {}).map(([file, content]) => writeFile(file, content)),
    copyTree(sources.workspace, artifacts.workspace),
    copyTree(sources.transcripts, transcripts),
  ]);
  const errors = results.flatMap((result) =>
    result.status === "rejected" ? [result.reason as Error] : [],
  );
  try {
    artifacts.transcripts = await listTranscripts(transcripts);
  } catch (error) {
    // An agent that stops early writes no transcripts.
    if (!isMissing(error)) errors.push(error as Error);
  }
  return errors;
}

/** The transcripts in a copy of the directory where an agent keeps them. */
export async function listTranscripts(directory: string): Promise<string[]> {
  const files = await readdir(directory, { recursive: true, withFileTypes: true });
  return files
    .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
}

/** Copies files, directories and symbolic links. Skips sockets and pipes, which have no content. */
export async function copyTree(source: string, destination: string): Promise<void> {
  try {
    await lstat(source);
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  await cp(source, destination, {
    recursive: true,
    verbatimSymlinks: true,
    filter: async (path) => {
      const info = await lstat(path);
      return info.isFile() || info.isDirectory() || info.isSymbolicLink();
    },
  });
}

export function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}
