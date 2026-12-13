// Owner: S9. Contract stub: keep the signature, replace the body.
import { notImplemented } from "../../skills/errors.js";
import type { CliIo } from "../main.js";
import type { Run } from "../run-context.js";

/** `rulecast skills show <name|id>`: ShowDoc; E-SKILL-NOT-FOUND / E-SKILL-AMBIGUOUS exit 2. */
export async function runSkillsShow(parsed: Run, io: CliIo): Promise<number> {
  void parsed;
  void io;
  return notImplemented("rulecast skills show", "S9");
}
