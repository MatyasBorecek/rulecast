// Owner: S10. Contract stub: keep the signatures, replace the bodies.
// Journals live at `journalFile(env, runId)` = `<state>/skills/runs/<run-id>/journal.json`.
import { notImplemented } from "./errors.js";
import type { RunJournal, RunsDoc, SkillsEnv } from "./model.js";

export async function listRuns(env: SkillsEnv): Promise<RunsDoc> {
  void env;
  return notImplemented("listRuns", "S10");
}

/** Throws `SkillsError` `E-RESTORE-UNKNOWN-RUN` when there is no such run. */
export async function readJournal(env: SkillsEnv, runId: string): Promise<RunJournal> {
  void env;
  void runId;
  return notImplemented("readJournal", "S10");
}
