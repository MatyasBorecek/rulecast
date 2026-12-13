// Owner: S10. Contract stub: keep the signatures, replace the bodies.
import type { Diagnostic } from "../diagnostics.js";
import { notImplemented } from "./errors.js";
import type { ApplyResult, SkillPlan, SkillsEnv } from "./model.js";

/**
 * Applies a plan under `skillsLockFile(env)` (acquired with `refreshMs`): re-checks preconditions and fingerprint
 * (`E-SKILL-PLAN-STALE`), writes the journal ahead of every state change, staging on the target volume.
 */
export async function applyPlan(plan: SkillPlan, env: SkillsEnv): Promise<ApplyResult> {
  void plan;
  void env;
  return notImplemented("applyPlan", "S10");
}

/** Journal recovery, run at the start of every write command: rolls unfinished runs forward or back. */
export async function recoverRuns(env: SkillsEnv): Promise<Diagnostic[]> {
  void env;
  return notImplemented("recoverRuns", "S10");
}
