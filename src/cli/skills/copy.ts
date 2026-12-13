// Owner: S10. `rulecast skills copy`.
import type { CliIo } from "../main.js";
import type { Run } from "../run-context.js";
import { runTransfer } from "./move.js";

/** `rulecast skills copy <name|id> --to ...`: WriteDoc. */
export async function runSkillsCopy(parsed: Run, io: CliIo): Promise<number> {
  return runTransfer("copy", parsed, io);
}
