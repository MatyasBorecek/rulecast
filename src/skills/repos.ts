// Owner: S9. Repos to inventory (design §17.3): config targets, workspace, `--root` scans, the cwd repo.
import { readdir, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { ConfigError, loadConsumerConfig } from "../config/consumer.js";
import { findConsumerFile } from "../config/locate.js";
import { pathKey } from "../engine/repo.js";
import { collectTargets } from "../engine/targets.js";
import { SkillsError } from "./errors.js";
import type { DiscoverOptions, PosixPath, RepoRef, RepoVia, SkillsEnv } from "./model.js";
import { repoId, toNative, toPosix } from "./paths.js";

const exists = (p: string): Promise<boolean> => stat(p).then(() => true, () => false);

/** The real path of `p`: links and Windows short (8.3) names resolved, as in `RepoRef.root`. `p` itself when missing. */
export const realPosix = (p: PosixPath): Promise<PosixPath> => realpath(toNative(p)).then((r) => toPosix(r), () => p);

/** Walks up from `start` (native) for a `.git` entry; returns the native repo root. No subprocess. */
export async function gitRootUp(start: string): Promise<string | undefined> {
  let dir = resolve(start);
  for (;;) {
    if (await exists(join(dir, ".git"))) return dir;
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

const ROOT_SCAN_DEPTH = 4;
const ROOT_SCAN_ENTRIES = 20_000;

/** Bounded walk under a `--root` dir: every dir holding `.claude/skills` or `.claude/commands` (or a `.git`) is a repo. */
async function scanRoot(rootNative: string): Promise<string[]> {
  const found: string[] = [];
  let seen = 0;
  const walk = async (dir: string, depth: number): Promise<void> => {
    const hasClaude = (await exists(join(dir, ".claude", "skills"))) || (await exists(join(dir, ".claude", "commands")));
    const hasGit = await exists(join(dir, ".git"));
    if (hasClaude || hasGit) {
      found.push(dir);
      return;
    }
    if (depth >= ROOT_SCAN_DEPTH) return;
    let names: string[];
    try {
      names = (await readdir(dir)).sort();
    } catch {
      return;
    }
    for (const n of names) {
      if (n === ".git" || n === "node_modules" || n.startsWith(".")) continue;
      if (++seen > ROOT_SCAN_ENTRIES) return;
      const p = join(dir, n);
      const s = await stat(p).catch(() => undefined);
      if (s?.isDirectory()) await walk(p, depth + 1);
    }
  };
  await walk(rootNative, 0);
  return found;
}

/** Repos to inventory: consumer config targets, workspace, `--root` scans and the cwd repo. Each gets `repoId(root)`. */
export async function knownRepos(opts: DiscoverOptions, env: SkillsEnv): Promise<RepoRef[]> {
  void env;
  const out = new Map<string, RepoRef>();
  const cwdNative = toNative(opts.cwd);
  const add = async (native: string, via: RepoVia): Promise<void> => {
    if (!(await stat(native).then((s) => s.isDirectory(), () => false))) return;
    const real = await realpath(native).catch(() => resolve(native));
    const key = pathKey(real);
    if (out.has(key)) return;
    const root: PosixPath = toPosix(real);
    out.set(key, { id: repoId(root), root, via, isGit: await exists(join(real, ".git")) });
  };

  // The cwd repo first: it is the one `show`/`cost` look at.
  const top = await gitRootUp(cwdNative);
  if (top) await add(top, "cwd");

  const found = await findConsumerFile(cwdNative, opts.configFile ? toNative(opts.configFile) : undefined, false);
  if (found.missing) {
    throw new SkillsError("E-CONFIG-READ", `config file not found: ${toPosix(found.missing)}`, "check the --config path");
  }
  if (found.file) {
    let cfg;
    try {
      cfg = await loadConsumerConfig(found.file);
    } catch (err) {
      if (err instanceof ConfigError) {
        const d = err.diagnostics[0];
        throw new SkillsError(d?.code ?? "E-CONFIG-BAD-VALUE", err.message, d?.hint);
      }
      throw err;
    }
    const base = { cwd: cfg.dir, allowNonGit: false };
    if (cfg.targets.length > 0) {
      const r = await collectTargets({ ...base, entries: cfg.targets.map((t) => ({ path: t.path, settings: t.settings })) });
      for (const it of r.items) if (!it.error) await add(it.path, "config");
    }
    if (cfg.workspace) {
      const r = await collectTargets({ ...base, entries: [], workspace: cfg.workspace });
      for (const it of r.items) if (!it.error) await add(it.path, "workspace");
    }
  }
  for (const root of opts.roots) {
    for (const d of await scanRoot(toNative(root))) await add(d, "root-scan");
  }
  return [...out.values()];
}
