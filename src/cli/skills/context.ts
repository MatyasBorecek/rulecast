// Owner: S9 (contract stub). Shared set-up of the skills commands; S10-S12 import it, only S9 edits it.
import { notImplemented } from "../../skills/errors.js";
import type { DiscoverOptions, Inventory, ResolveResult, SkillsEnv } from "../../skills/model.js";
import type { CliIo } from "../main.js";
import type { Run } from "../run-context.js";

export interface SkillsContext {
  env: SkillsEnv;
  /** From `--cwd`, `--config`, `--root`, `--plugins`, `--scope`. */
  opts: DiscoverOptions;
  inv: Inventory;
  /** The `--cwd` view. */
  res: ResolveResult;
}

/** Builds `skillsEnv(io.env)`, the discover options, the inventory and the `--cwd` resolution. */
export async function skillsContext(parsed: Run, io: CliIo): Promise<SkillsContext> {
  void parsed;
  void io;
  return notImplemented("skillsContext", "S9");
}
