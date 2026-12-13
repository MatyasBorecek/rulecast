// Owner: S11. Contract stub: keep the signature, replace the body.
import { notImplemented } from "../../skills/errors.js";
import type { CliIo } from "../main.js";
import type { Run } from "../run-context.js";

/** `rulecast skills usage` (experimental): usage document, I-USAGE-EXPERIMENTAL on every run. */
export async function runSkillsUsage(parsed: Run, io: CliIo): Promise<number> {
  void parsed;
  void io;
  return notImplemented("rulecast skills usage", "S11");
}
