// Owner: S10. Write-ahead journals of the skills write commands (design §17.9).
// Journals live at `journalFile(env, runId)` = `<state>/skills/runs/<run-id>/journal.json`.
import { mkdir, open, readdir, readFile, lstat, rename } from "node:fs/promises";
import { join, posix } from "node:path";
import { journalFile } from "./env.js";
import { SkillsError } from "./errors.js";
import type { JournalState, PosixPath, RunJournal, RunsDoc, SkillsEnv } from "./model.js";
import { JOURNAL_STATES } from "./model.js";
import { toNative } from "./paths.js";

/**
 * Internal bookkeeping stored next to the frozen journal fields. Every staging and trash dir is named here (and the
 * journal fsynced) before it is created, so recovery only ever deletes `.rulecast-tmp-*` dirs a journal names.
 */
export interface JournalWork {
  /** Index of the first step that has not finished. */
  step: number;
  /** True once the first rename into a final place happened: recovery then rolls forward. */
  committed: boolean;
  /** Staging dir per final path. */
  staging: Record<PosixPath, PosixPath>;
  /** Folders renamed into trash, with where they came from. */
  trash: Array<{ dir: PosixPath; from: PosixPath }>;
  /** Final paths committed by this run (removed again by a rollback). */
  placed: PosixPath[];
  /** Settings files written: temp file and byte backup. */
  settings: Array<{ file: PosixPath; temp: PosixPath; backup?: PosixPath }>;
  /** Set when the run failed; `failed.step` is the plan step index. */
  failed?: { step: number; code: string; message: string };
}

export type StoredJournal = RunJournal & { work: JournalWork };

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

export const stateIndex = (s: JournalState): number => JOURNAL_STATES.indexOf(s);

export const runsDir = (env: SkillsEnv): PosixPath => posix.join(env.stateDir, "skills", "runs");

/** Writes the journal via temp file + fsync + rename. */
export async function writeJournal(env: SkillsEnv, j: StoredJournal): Promise<void> {
  const file = toNative(journalFile(env, j.runId), env.platform);
  await mkdir(toNative(posix.dirname(journalFile(env, j.runId)), env.platform), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp`;
  const fh = await open(tmp, "w");
  try {
    await fh.writeFile(`${JSON.stringify(j, null, 2)}\n`);
    await fh.sync();
  } finally {
    await fh.close();
  }
  for (let r = 0; ; r++) {
    try {
      await rename(tmp, file);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if ((code === "EBUSY" || code === "EPERM" || code === "EACCES") && r < 5) {
        await new Promise((res) => setTimeout(res, 20 * 2 ** r));
        continue;
      }
      throw err;
    }
  }
}

function parseJournal(text: string, runId: string): StoredJournal {
  let j: StoredJournal;
  try {
    j = JSON.parse(text) as StoredJournal;
  } catch {
    throw new SkillsError("E-SKILL-JOURNAL", `journal of run ${runId} is not readable JSON`, "inspect it under <state>/skills/runs/, then move it aside");
  }
  if (!j || typeof j !== "object" || j.runId !== runId || !JOURNAL_STATES.includes(j.state) || !j.plan || !Array.isArray(j.plan.steps)) {
    throw new SkillsError("E-SKILL-JOURNAL", `journal of run ${runId} is not a rulecast journal`, "inspect it under <state>/skills/runs/, then move it aside");
  }
  j.work ??= { step: j.done ?? 0, committed: stateIndex(j.state) >= stateIndex("committed"), staging: {}, trash: [], placed: [], settings: [] };
  return j;
}

/** Reads a stored journal (with its work record). Throws `E-RESTORE-UNKNOWN-RUN` when there is no such run. */
export async function readStoredJournal(env: SkillsEnv, runId: string): Promise<StoredJournal> {
  if (!RUN_ID.test(runId)) throw new SkillsError("E-RESTORE-UNKNOWN-RUN", `no run ${runId}`, "list the runs with `rulecast skills restore`");
  let text: string;
  try {
    text = await readFile(toNative(journalFile(env, runId), env.platform), "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") throw new SkillsError("E-RESTORE-UNKNOWN-RUN", `no run ${runId}`, "list the runs with `rulecast skills restore`");
    throw new SkillsError("E-SKILL-JOURNAL", `journal of run ${runId} cannot be read: ${(err as Error).message}`);
  }
  return parseJournal(text, runId);
}

/** Run ids with a journal, oldest first. */
export async function runIds(env: SkillsEnv): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(toNative(runsDir(env), env.platform));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const out: string[] = [];
  for (const n of names.filter((x) => RUN_ID.test(x)).sort()) {
    const ok = await lstat(toNative(journalFile(env, n), env.platform)).then((s) => s.isFile(), () => false);
    if (ok) out.push(n);
  }
  return out;
}

async function treeBytes(native: string): Promise<number> {
  let total = 0;
  let entries;
  try {
    entries = await readdir(native, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const p = join(native, e.name);
    if (e.isDirectory()) total += await treeBytes(p);
    else if (e.isFile()) total += await lstat(p).then((s) => s.size, () => 0);
  }
  return total;
}

export async function listRuns(env: SkillsEnv): Promise<RunsDoc> {
  const runs: RunsDoc["runs"] = [];
  for (const id of await runIds(env)) {
    let j: StoredJournal;
    try {
      j = await readStoredJournal(env, id);
    } catch {
      continue;
    }
    const bytes = await treeBytes(toNative(posix.join(runsDir(env), id, "backup"), env.platform));
    runs.push({ runId: j.runId, action: j.action, state: j.state, startedAt: j.startedAt, ...(j.finishedAt ? { finishedAt: j.finishedAt } : {}), bytes });
  }
  return { runs };
}

/** Throws `SkillsError` `E-RESTORE-UNKNOWN-RUN` when there is no such run. */
export async function readJournal(env: SkillsEnv, runId: string): Promise<RunJournal> {
  const { work: _work, ...j } = await readStoredJournal(env, runId);
  void _work;
  return j;
}
