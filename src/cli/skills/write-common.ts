// Owner: S10. Contract stub: keep the signature, replace the body.
import { notImplemented } from "../../skills/errors.js";
import type { SkillPlan } from "../../skills/model.js";
import type { SkillsContext } from "./context.js";
import type { CliIo } from "../main.js";
import type { Run } from "../run-context.js";

/**
 * Shared tail of the write commands: print the plan (human or WriteDoc), stop on `--dry-run` or a blocked plan
 * (exit 2, `ok:false` envelope carrying the WriteDoc), else take the lock, recover, apply and print the result.
 */
export async function finishWrite(parsed: Run, io: CliIo, ctx: SkillsContext, plan: SkillPlan): Promise<number> {
  void parsed;
  void io;
  void ctx;
  void plan;
  return notImplemented("finishWrite", "S10");
}
