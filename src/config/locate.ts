import { access } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { gitDirOf } from "../engine/repo.js";
import { findConfigUpwards } from "./consumer.js";

const exists = (p: string) => access(p).then(() => true, () => false);

/**
 * Locates the consumer config for a run started in `cwd`: an explicit `--config` file, else the nearest
 * `rulecast.config.json` upwards that is not inside a source folder, else (without explicit targets) the repo-local
 * `.git/rulecast/config.json`. Shared by `sync`/`check` and the `skills` commands.
 */
export async function findConsumerFile(cwd: string, explicit: string | undefined, hasExplicitTargets: boolean): Promise<{ file?: string; missing?: string }> {
  if (explicit) {
    const file = resolve(cwd, explicit);
    return (await exists(file)) ? { file } : { missing: file };
  }
  const found = await findConfigUpwards(cwd, async (p) => (await exists(p)) && !(await exists(join(dirname(p), "rulecast.source.json"))));
  if (found) return { file: found };
  if (!hasExplicitTargets) {
    const gitDir = await gitDirOf(cwd);
    if (gitDir) {
      const p = join(gitDir, "rulecast", "config.json");
      if (await exists(p)) return { file: p };
    }
  }
  return {};
}
