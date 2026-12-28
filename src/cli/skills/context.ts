// Owner: S9. Shared set-up of the skills commands; S10-S12 import it, only S9 edits it.
import { resolve as resolveNative } from "node:path";
import { discover } from "../../skills/discover.js";
import { skillsEnv } from "../../skills/env.js";
import type { DiscoverOptions, Inventory, ResolveResult, Scope, SkillsEnv } from "../../skills/model.js";
import { toPosix } from "../../skills/paths.js";
import { realPosix } from "../../skills/repos.js";
import { resolve } from "../../skills/resolve.js";
import type { CliIo } from "../main.js";
import type { Run } from "../run-context.js";

export interface SkillsContext {
  env: SkillsEnv;
  /** From `--cwd` (as a real path), `--config`, `--root`, `--plugins`, `--scope`. */
  opts: DiscoverOptions;
  inv: Inventory;
  /** The `--cwd` view. */
  res: ResolveResult;
}

const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** The discover options of a parsed command line (no I/O). */
export function discoverOptions(parsed: Run, io: CliIo): DiscoverOptions {
  const cwdNative = resolveNative(io.cwd, parsed.global.cwd ?? ".");
  const scopes = list(parsed.options["scope"]) as Scope[];
  return {
    cwd: toPosix(cwdNative),
    ...(parsed.global.config ? { configFile: toPosix(resolveNative(io.cwd, parsed.global.config)) } : {}),
    roots: list(parsed.options["root"]).map((r) => toPosix(resolveNative(cwdNative, r))),
    plugins: list(parsed.options["plugins"]).map((r) => toPosix(resolveNative(cwdNative, r))),
    ...(scopes.length > 0 ? { scopes } : {}),
  };
}

/** Builds `skillsEnv(io.env)`, the discover options, the inventory and the `--cwd` resolution. */
export async function skillsContext(parsed: Run, io: CliIo): Promise<SkillsContext> {
  const env = skillsEnv(io.env);
  const given = discoverOptions(parsed, io);
  const opts = { ...given, cwd: await realPosix(given.cwd) };
  const inv = await discover(opts, env);
  const res = resolve(inv, opts.cwd);
  return { env, opts, inv, res };
}
