// Owner: S9. Contract stub: keep the signature, replace the body.
import { notImplemented } from "./errors.js";
import type { PosixPath, Scope, SkillEntry } from "./model.js";

/**
 * Tolerant scanner of one `skills/` (or `commands/`) dir: one entry per skill folder or command file, frontmatter via
 * `parseFrontmatter`, file list with `hash` and `rawHash`, link detection. Never throws for a bad entry; records
 * diagnostics instead. `extra` is merged into each entry (repo, plugin, namespace, enabled, ...).
 */
export async function scanSkillsDir(root: PosixPath, scope: Scope, extra: Partial<SkillEntry>): Promise<SkillEntry[]> {
  void root;
  void scope;
  void extra;
  return notImplemented("scanSkillsDir", "S9");
}
