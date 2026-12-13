// Owner: S9. Contract stub: keep the signature, replace the body.
import { notImplemented } from "./errors.js";
import type { PosixPath, SkillEntry, SkillsEnv } from "./model.js";

/**
 * Plugin-scope entries (design §17.3): every distinct `installPath` in `<plugin root>/installed_plugins.json`, folders
 * under `<plugin root>/synced/`, every `--plugins <dir>` (`extraDirs`) and `@skills-dir` plugins inside `skillsDirs`.
 * Entries are named `<plugin>:<skill>`; `enabled` from `enabledPlugins`, else the manifest `defaultEnabled`, else true.
 * Never reads undocumented plugin files; never scans orphaned versions.
 */
export async function discoverPlugins(
  env: SkillsEnv,
  extraDirs: PosixPath[],
  skillsDirs: PosixPath[],
  enabledPlugins: Record<string, boolean>,
): Promise<SkillEntry[]> {
  void env;
  void extraDirs;
  void skillsDirs;
  void enabledPlugins;
  return notImplemented("discoverPlugins", "S9");
}
