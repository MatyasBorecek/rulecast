// Owner: S9. Contract stub: keep the signatures, replace the bodies.
import { notImplemented } from "./errors.js";
import type { BudgetSettings, Override, OverrideLayer, PosixPath, RepoRef, SkillsEnv } from "./model.js";

/** Reads `skillOverrides` from every settings layer (managed, personal, project, project-local). I/O; never throws for a bad file. */
export async function readOverrides(env: SkillsEnv, repos: RepoRef[]): Promise<OverrideLayer[]> {
  void env;
  void repos;
  return notImplemented("readOverrides", "S9");
}

/** Pure. The override that applies to `name` in `repo` (or outside any repo), and the file it came from. */
export function effectiveOverride(layers: OverrideLayer[], name: string, repo?: PosixPath): { value: Override; from?: PosixPath } {
  void layers;
  void name;
  void repo;
  return notImplemented("effectiveOverride", "S9");
}

/**
 * Listing budget (design §17.7): `SLASH_COMMAND_TOOL_CHAR_BUDGET` from `processEnv` (budgetSource "env"), else
 * `skillListingBudgetFraction` from the highest settings layer ("settings"), else 0.01 ("default");
 * `skillListingMaxDescChars` likewise, else 1536. Layer order as `effectiveOverride` (§17.5).
 */
export async function readBudget(env: SkillsEnv, processEnv: Record<string, string | undefined>, repo?: PosixPath): Promise<BudgetSettings> {
  void env;
  void processEnv;
  void repo;
  return notImplemented("readBudget", "S9");
}
