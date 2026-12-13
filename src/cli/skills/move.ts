// Owner: S10. Contract stub: keep the signature, replace the body.
import { notImplemented } from "../../skills/errors.js";
import type { CliIo } from "../main.js";
import type { Run } from "../run-context.js";

/** `rulecast skills move <name|id> --to ...`: WriteDoc; blocked plan exits 2 (also under --dry-run). */
export async function runSkillsMove(parsed: Run, io: CliIo): Promise<number> {
  void parsed;
  void io;
  return notImplemented("rulecast skills move", "S10");
}
