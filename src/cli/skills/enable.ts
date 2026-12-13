// Owner: S10. Contract stub: keep the signature, replace the body.
import { notImplemented } from "../../skills/errors.js";
import type { CliIo } from "../main.js";
import type { Run } from "../run-context.js";

/** `rulecast skills enable <name|id>`: reverses disable (archive first); WriteDoc. */
export async function runSkillsEnable(parsed: Run, io: CliIo): Promise<number> {
  void parsed;
  void io;
  return notImplemented("rulecast skills enable", "S10");
}
