// Owner: S9. Contract stub: keep the signatures, replace the bodies. Pure: no node:fs, no node:http.
import { notImplemented } from "./errors.js";
import type { Inventory, PosixPath, ResolveResult, SkillEntry } from "./model.js";

/** Which entry wins per name as seen from `cwd`, what it shadows, and the effective override/visibility. */
export function resolve(inv: Inventory, cwd: PosixPath): ResolveResult {
  void inv;
  void cwd;
  return notImplemented("resolve", "S9");
}

/** Entry by name (the resolved winner) or by id. Throws `SkillsError` `E-SKILL-NOT-FOUND` / `E-SKILL-AMBIGUOUS`. */
export function findEntry(inv: Inventory, res: ResolveResult, nameOrId: string): SkillEntry {
  void inv;
  void res;
  void nameOrId;
  return notImplemented("findEntry", "S9");
}
