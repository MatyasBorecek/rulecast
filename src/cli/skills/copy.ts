// Owner: S10. Contract stub: keep the signature, replace the body.
import { notImplemented } from "../../skills/errors.js";
import type { CliIo } from "../main.js";
import type { Run } from "../run-context.js";

/** `rulecast skills copy <name|id> --to ...`: WriteDoc. */
export async function runSkillsCopy(parsed: Run, io: CliIo): Promise<number> {
  void parsed;
  void io;
  return notImplemented("rulecast skills copy", "S10");
}
