// Owner: S9. Contract stub: keep the signature, replace the body.
import { notImplemented } from "./errors.js";
import type { RepoRef, SkillEntry } from "./model.js";

/** Sets `managedBy` (and `writable: false`) on entries a rulecast manifest in their repo claims. */
export async function attachManagedBy(entries: SkillEntry[], repos: RepoRef[]): Promise<SkillEntry[]> {
  void entries;
  void repos;
  return notImplemented("attachManagedBy", "S9");
}
