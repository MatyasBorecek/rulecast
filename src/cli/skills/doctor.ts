// Owner: S9. Contract stub: keep the signature, replace the body.
import { notImplemented } from "../../skills/errors.js";
import type { CliIo } from "../main.js";
import type { Run } from "../run-context.js";

/** `rulecast skills doctor`: exit 1 on an error finding (or a warning under --strict). */
export async function runSkillsDoctor(parsed: Run, io: CliIo): Promise<number> {
  void parsed;
  void io;
  return notImplemented("rulecast skills doctor", "S9");
}
