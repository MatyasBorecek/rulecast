// Owner: S9. Contract stub: keep the signature, replace the body.
import { notImplemented } from "./errors.js";
import type { DiscoverOptions, RepoRef, SkillsEnv } from "./model.js";

/** Repos to inventory: consumer config targets, workspace, `--root` scans and the cwd repo. Each gets `repoId(root)`. */
export async function knownRepos(opts: DiscoverOptions, env: SkillsEnv): Promise<RepoRef[]> {
  void opts;
  void env;
  return notImplemented("knownRepos", "S9");
}
