// Owner: S9. Contract stub: keep the signature, replace the body. Pure: no node:fs, no node:http.
import { notImplemented } from "./errors.js";
import type { DoctorReport, Inventory, ResolveResult } from "./model.js";

/** Findings over the inventory: duplicates, shadowing, reserved names, budget, frontmatter problems. */
export function doctor(inv: Inventory, res: ResolveResult): DoctorReport {
  void inv;
  void res;
  return notImplemented("doctor", "S9");
}
