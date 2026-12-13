// Owner: S9. Contract stub: keep the signature, replace the body.
import { notImplemented } from "./errors.js";
import type { DiscoverOptions, Inventory, SkillsEnv } from "./model.js";

/** Full inventory: managed, personal, project (per known repo) and plugin scopes, plus every override layer. */
export async function discover(opts: DiscoverOptions, env: SkillsEnv): Promise<Inventory> {
  void opts;
  void env;
  return notImplemented("discover", "S9");
}
