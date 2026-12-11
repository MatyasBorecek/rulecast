import { execFile } from "node:child_process";
import { readFile, realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";

export interface RepoInfo {
  /** Directory files are written under (the target as given, which must be the repo top level). */
  root: string;
  isGit: boolean;
  /** Per-worktree git dir (`.git`, or `.git/worktrees/<n>`, or the module dir for a submodule). */
  gitDir?: string;
  /** Shared git dir holding `info/exclude`. Equals `gitDir` for a plain repo. */
  commonDir?: string;
}

const GIT_LOCATION_VARS = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX", "GIT_CEILING_DIRECTORIES"];

/** Copy of `env` without the variables that redirect git to another repository (set inside git hooks). */
export function sanitizeGitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const k of Object.keys(out)) if (GIT_LOCATION_VARS.includes(k.toUpperCase())) delete out[k];
  return out;
}

function runGit(args: string[], cwd: string): Promise<string | undefined> {
  return new Promise((res, rej) => {
    execFile("git", args, { cwd, windowsHide: true, maxBuffer: 64 * 1024 * 1024, env: sanitizeGitEnv(process.env) }, (err, stdout) => {
      if (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") rej(err);
        else res(undefined);
        return;
      }
      res(stdout);
    });
  });
}

const CASE_INSENSITIVE = process.platform === "win32" || process.platform === "darwin";
const norm = (p: string) => (CASE_INSENSITIVE ? p.toLowerCase() : p).replace(/[\\/]+$/, "").replace(/\\/g, "/");

export class TargetError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "TargetError";
    this.code = code;
  }
}

/** Absolute git dir of the repository containing `dir`, or undefined outside a repository (or without git). */
export async function gitDirOf(dir: string): Promise<string | undefined> {
  try {
    const out = await runGit(["rev-parse", "--absolute-git-dir"], dir);
    const first = out?.split(/\r?\n/)[0];
    return first ? first : undefined;
  } catch {
    return undefined;
  }
}

/** Case-insensitive-aware identity key for a real path. */
export const pathKey = norm;

/** Locates the repo and its git dirs for a target directory (worktrees and submodules included). */
export async function discoverRepo(target: string): Promise<RepoInfo> {
  const root = resolve(target);
  const st = await stat(root).catch(() => undefined);
  if (!st?.isDirectory()) throw new TargetError("E-TARGET-MISSING", `target is not a directory: ${target}`);

  let out: string | undefined;
  try {
    out = await runGit(["rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir"], root);
  } catch {
    return discoverWithoutGit(root);
  }
  if (out === undefined) return discoverWithoutGit(root);
  const [top, gitDir, common] = out.split(/\r?\n/);
  if (!top || !gitDir || !common) return { root, isGit: false };
  const realTop = await realpath(top).catch(() => top);
  const realRoot = await realpath(root).catch(() => root);
  if (norm(realTop) !== norm(realRoot)) {
    // Inside a repo but not at its top: only the top level is a valid target.
    throw new TargetError("E-TARGET-NOT-ROOT", `${target} is inside the repository ${top}; pass the repository root`);
  }
  return { root, isGit: true, gitDir: resolve(root, gitDir), commonDir: resolve(root, common) };
}

/** Used only when the `git` binary is missing: read `.git` by hand. */
async function discoverWithoutGit(root: string): Promise<RepoInfo> {
  const dotGit = join(root, ".git");
  const st = await stat(dotGit).catch(() => undefined);
  if (!st) return { root, isGit: false };
  if (st.isDirectory()) return { root, isGit: true, gitDir: dotGit, commonDir: dotGit };
  const text = await readFile(dotGit, "utf8");
  const m = /^gitdir:\s*(.+?)\s*$/m.exec(text);
  if (!m) return { root, isGit: false };
  const gitDir = resolve(root, m[1] as string);
  let commonDir = gitDir;
  const c = await readFile(join(gitDir, "commondir"), "utf8").catch(() => undefined);
  if (c) commonDir = resolve(gitDir, c.trim());
  return { root, isGit: true, gitDir, commonDir };
}

/** Paths tracked in the index (`git ls-files`), or an empty set when git is unavailable. */
export async function trackedPaths(root: string): Promise<Set<string>> {
  try {
    const out = await runGit(["ls-files", "-z"], root);
    return new Set((out ?? "").split("\0").filter(Boolean));
  } catch {
    return new Set();
  }
}

/** Where the manifest of each mode lives (design §7.1). A non-git directory always uses `.rulecast/`. */
export function manifestLocations(repo: RepoInfo): { stealth: string | undefined; commit: string } {
  return {
    stealth: repo.isGit && repo.gitDir ? join(repo.gitDir, "rulecast", "manifest.json") : undefined,
    commit: join(repo.root, ".rulecast", "manifest.json"),
  };
}
