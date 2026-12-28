// Owner: S9. Builds the full inventory (design §17.3).
import { readdir, stat } from "node:fs/promises";
import type { Diagnostic } from "../diagnostics.js";
import { foldKey } from "../engine/paths.js";
import { TMP_PREFIX } from "../engine/fsx.js";
import { attachManagedBy } from "./managed.js";
import type { DiscoverOptions, Inventory, PosixPath, Scope, SkillEntry, SkillsEnv } from "./model.js";
import { SKILLS_SCHEMA } from "./model.js";
import { discoverPlugins } from "./plugins.js";
import { knownRepos, realPosix } from "./repos.js";
import { newRootState, SCAN_LIMITS, scanSkillsDirFull, tick } from "./scan.js";
import { readEnabledPlugins, readOverrides } from "./settings.js";
import { toNative } from "./paths.js";

const SCOPE_ORDER: Record<Scope, number> = { managed: 0, personal: 1, project: 2, plugin: 3 };
const isDir = (p: string): Promise<boolean> => stat(p).then((s) => s.isDirectory(), () => false);
const codeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const parentOf = (p: PosixPath): PosixPath => {
  const i = p.lastIndexOf("/");
  return i <= 0 ? "/" : p.slice(0, i);
};

/** Dirs below `repoRoot` that hold `.claude/skills`, as repo-relative POSIX paths (bounded walk; no links followed). */
async function nestedSkillDirs(repoRoot: PosixPath, diags: Diagnostic[]): Promise<string[]> {
  const found: string[] = [];
  const state = newRootState(repoRoot);
  const walk = async (rel: string, depth: number): Promise<void> => {
    let ents;
    try {
      ents = await readdir(toNative(rel === "" ? repoRoot : `${repoRoot}/${rel}`), { withFileTypes: true });
    } catch {
      return;
    }
    ents.sort((a, b) => codeUnit(a.name, b.name));
    for (const e of ents) {
      if (!e.isDirectory()) continue;
      const n = e.name;
      if (n.startsWith(".") || n === "node_modules" || n.startsWith(TMP_PREFIX)) continue;
      if (!tick(state)) return;
      // Only flag depth if an eligible child actually lies beyond the limit.
      if (depth > SCAN_LIMITS.maxDepth) {
        state.reasons.add("depth");
        return;
      }
      const r = rel === "" ? n : `${rel}/${n}`;
      if (await isDir(toNative(`${repoRoot}/${r}/.claude/skills`))) found.push(r);
      await walk(r, depth + 1);
      if (state.stopped) return;
    }
  };
  await walk("", 1);
  if (state.reasons.size) {
    const limits = { depth: `depth (${SCAN_LIMITS.maxDepth})`, entries: `entries (${SCAN_LIMITS.maxEntries})`, time: `time (${SCAN_LIMITS.maxMs} ms)` };
    const reasons = [...state.reasons].map((reason) => limits[reason]).join(", ");
    diags.push({
      code: "W-SCAN-TRUNCATED", severity: "warning", path: repoRoot,
      message: `Partial search for nested .claude/skills under ${repoRoot}. Scan limits reached: ${reasons}.`,
      hint: "scan a smaller directory or add the nested project as a separate target",
    });
  }
  return found;
}

/** Full inventory: managed, personal, project (per known repo) and plugin scopes, plus every override layer. */
export async function discover(options: DiscoverOptions, env: SkillsEnv): Promise<Inventory> {
  // Repo roots are real paths, so the cwd is compared as one.
  const opts = { ...options, cwd: await realPosix(options.cwd) };
  const want = (s: Scope): boolean => opts.scopes === undefined || opts.scopes.length === 0 || opts.scopes.includes(s);
  const diagnostics: Diagnostic[] = [];
  const entries: SkillEntry[] = [];
  const skillsDirs: PosixPath[] = [];
  const scan = async (root: PosixPath, scope: Scope, extra: Partial<SkillEntry>): Promise<void> => {
    const r = await scanSkillsDirFull(root, scope, extra);
    entries.push(...r.entries);
    diagnostics.push(...r.diagnostics);
  };

  const repos = await knownRepos(opts, env);
  const overrides = await readOverrides(env, repos);
  const enabledPlugins = await readEnabledPlugins(env, repos);

  if (want("managed")) {
    const root = `${env.managedDir}/.claude/skills`;
    skillsDirs.push(root);
    await scan(root, "managed", {});
  }
  if (want("personal")) {
    skillsDirs.push(`${env.claudeHome}/skills`);
    await scan(`${env.claudeHome}/skills`, "personal", {});
    await scan(`${env.claudeHome}/commands`, "personal", {});
  }
  if (want("project")) {
    for (const repo of repos) {
      skillsDirs.push(`${repo.root}/.claude/skills`);
      await scan(`${repo.root}/.claude/skills`, "project", { repo: repo.root });
      await scan(`${repo.root}/.claude/commands`, "project", { repo: repo.root });
      for (const rel of await nestedSkillDirs(repo.root, diagnostics)) {
        skillsDirs.push(`${repo.root}/${rel}/.claude/skills`);
        await scan(`${repo.root}/${rel}/.claude/skills`, "project", { repo: repo.root, namespace: rel });
      }
    }
    // Outside any known repo: project dirs on the way from cwd up to (not including) the home directory.
    const inRepo = repos.some((r) => {
      const k = foldKey(r.root.replace(/\/+$/, ""));
      const c = foldKey(opts.cwd);
      return c === k || c.startsWith(`${k}/`);
    });
    if (!inRepo) {
      const home = await realPosix(env.claudeHome.endsWith("/.claude") ? parentOf(env.claudeHome) : env.claudeHome);
      let dir: PosixPath = opts.cwd.replace(/\/+$/, "") || "/";
      for (let i = 0; i < 64; i++) {
        if (foldKey(dir) === foldKey(home)) break;
        await scan(`${dir}/.claude/skills`, "project", {});
        await scan(`${dir}/.claude/commands`, "project", {});
        skillsDirs.push(`${dir}/.claude/skills`);
        const up = parentOf(dir);
        if (up === dir || /^[A-Za-z]:$/.test(dir)) break;
        dir = up;
      }
    }
  }
  if (want("plugin")) {
    entries.push(...(await discoverPlugins(env, opts.plugins, skillsDirs, enabledPlugins)));
  }

  await attachManagedBy(entries, repos);

  const seen = new Set<string>();
  const unique = entries.filter((e) => (seen.has(e.id) ? false : (seen.add(e.id), true)));
  unique.sort((a, b) => SCOPE_ORDER[a.scope] - SCOPE_ORDER[b.scope] || codeUnit(foldKey(a.dir), foldKey(b.dir)) || codeUnit(a.dir, b.dir));

  return {
    schema: SKILLS_SCHEMA,
    generatedAt: env.now().toISOString(),
    claudeHome: env.claudeHome,
    repos,
    entries: unique,
    overrides,
    diagnostics,
  };
}

