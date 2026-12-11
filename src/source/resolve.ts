import { sanitizeGitEnv } from "../engine/repo.js";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { access, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { SourceSpec } from "./spec.js";
import { redactSpec, redactText } from "./spec.js";

export class ResolveError extends Error {
  readonly code: string;
  readonly hint?: string;
  constructor(code: string, message: string, hint?: string) {
    super(message);
    this.name = "ResolveError";
    this.code = code;
    if (hint !== undefined) this.hint = hint;
  }
}

export interface ResolvedSource {
  /** Folder to hand to `loadSource`. */
  root: string;
  kind: "path" | "git" | "npm";
  /** Commit sha (git), exact version (npm), null for a local path. */
  resolved: string | null;
  /** Redacted spec as recorded in manifests. */
  spec: string;
  /**
   * True when the spec names an immutable revision (design §11.2 `--require-pinned`): a local path, a full git sha,
   * a git ref that resolved to a tag, or an exact npm version. Branches, `HEAD`, ranges and dist-tags are floating.
   */
  pinned: boolean;
}

export interface ResolveOptions {
  /** Cache only; a miss is `E-SOURCE-OFFLINE`. */
  offline: boolean;
  env: Record<string, string | undefined>;
  /** Overrides the cache location (tests). */
  cacheDir?: string;
}

/** Registry used for `npm:` sources. The public registry unless `RULECAST_NPM_REGISTRY` says otherwise (mirrors, tests). */
export const DEFAULT_NPM_REGISTRY = "https://registry.npmjs.org/";

export function cacheRoot(env: Record<string, string | undefined>, platform: string = process.platform): string {
  if (env["RULECAST_CACHE"]) return resolve(env["RULECAST_CACHE"]);
  if (platform === "win32") {
    const base = env["LOCALAPPDATA"] ?? (env["USERPROFILE"] ? join(env["USERPROFILE"], "AppData", "Local") : join(homedir(), "AppData", "Local"));
    return join(base, "rulecast", "cache");
  }
  if (env["XDG_CACHE_HOME"]) return join(env["XDG_CACHE_HOME"], "rulecast");
  return join(env["HOME"] ?? homedir(), ".cache", "rulecast");
}

const sha256 = (...parts: string[]) => createHash("sha256").update(parts.join("\0")).digest("hex");

function run(file: string, args: string[], opts: { cwd?: string; env: NodeJS.ProcessEnv; timeoutMs: number }): Promise<string> {
  return new Promise((res, rej) => {
    execFile(
      file,
      args,
      { ...(opts.cwd ? { cwd: opts.cwd } : {}), env: opts.env, windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: opts.timeoutMs },
      (err, stdout, stderr) => {
        if (err) {
          const detail = redactText((stderr || stdout || err.message).toString().trim().split(/\r?\n/).slice(-3).join(" "));
          rej(Object.assign(new Error(detail), { code: (err as NodeJS.ErrnoException).code }));
          return;
        }
        res(stdout.toString());
      },
    );
  });
}

const exists = (p: string) => access(p).then(() => true, () => false);

async function readIndex(file: string): Promise<string | undefined> {
  const t = await readFile(file, "utf8").catch(() => undefined);
  const v = t?.trim();
  return v ? v : undefined;
}

async function writeIndex(file: string, value: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, `${value}\n`, "utf8");
  await rename(tmp, file).catch(async () => {
    await rm(tmp, { force: true });
  });
}

/** Moves a populated temp dir into place. A concurrent winner's entry is kept and ours dropped. */
async function publishEntry(tmp: string, entry: string): Promise<void> {
  await mkdir(dirname(entry), { recursive: true });
  try {
    await rename(tmp, entry);
  } catch (err) {
    await rm(tmp, { recursive: true, force: true });
    if (!(await exists(entry))) throw err;
  }
}

async function withSubpath(entry: string, base: string, subpath: string | undefined): Promise<string> {
  if (!subpath) return base;
  const root = join(base, ...subpath.split("/"));
  const real = await realpath(root).catch(() => undefined);
  const realBase = await realpath(base).catch(() => base);
  if (real === undefined) throw new ResolveError("E-SOURCE-MISSING", `source path \`${subpath}\` does not exist in the fetched source`);
  if (real !== realBase && !real.startsWith(realBase + sep)) {
    throw new ResolveError("E-SRC-PATH", `source path \`${subpath}\` resolves outside the fetched source`);
  }
  void entry;
  return real;
}

const FULL_SHA = /^[0-9a-f]{40}$/i;

async function gitSha(spec: Extract<SourceSpec, { kind: "git" }>, env: NodeJS.ProcessEnv): Promise<{ sha: string; tag: boolean }> {
  const ref = spec.ref ?? "HEAD";
  if (FULL_SHA.test(ref)) return { sha: ref.toLowerCase(), tag: false };
  let out: string;
  try {
    out = await run("git", ["ls-remote", "--", spec.url, ref, `${ref}^{}`], { env, timeoutMs: 120_000 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new ResolveError("E-SOURCE-FETCH", "git is not installed or not on PATH");
    throw new ResolveError("E-SOURCE-FETCH", `cannot reach \`${redactSpec(spec.url)}\`: ${(err as Error).message}`);
  }
  const lines = out.split(/\r?\n/).filter(Boolean).map((l) => {
    const [sha, name] = l.split("\t");
    return { sha: sha as string, name: name as string };
  });
  const prefer = ref === "HEAD" ? ["HEAD"] : [`refs/tags/${ref}^{}`, `refs/tags/${ref}`, `refs/heads/${ref}`, ref];
  for (const name of prefer) {
    const hit = lines.find((l) => l.name === name);
    if (hit && FULL_SHA.test(hit.sha)) return { sha: hit.sha.toLowerCase(), tag: name.startsWith("refs/tags/") };
  }
  throw new ResolveError("E-SOURCE-FETCH", `ref \`${ref}\` not found in \`${redactSpec(spec.url)}\``, "use a branch, a tag or a full commit sha");
}

async function resolveGit(spec: Extract<SourceSpec, { kind: "git" }>, o: ResolveOptions, cache: string, env: NodeJS.ProcessEnv): Promise<ResolvedSource> {
  const indexFile = join(cache, "index", `git-${sha256("git", spec.url, spec.ref ?? "HEAD")}.txt`);
  const kindFile = indexFile.replace(/\.txt$/, ".kind");
  let sha: string;
  const refIsSha = FULL_SHA.test(spec.ref ?? "");
  let tag = false;
  if (o.offline) {
    // A side file records whether the ref resolved to a tag (S5); the sha index keeps its S4 format.
    const known = refIsSha ? (spec.ref as string).toLowerCase() : await readIndex(indexFile);
    if (!known) throw new ResolveError("E-SOURCE-OFFLINE", `\`${spec.spec}\` is not in the cache and --offline was given`, "run once without --offline");
    sha = known;
    tag = !refIsSha && (await readIndex(kindFile)) === "tag";
  } else {
    ({ sha, tag } = await gitSha(spec, env));
    await writeIndex(indexFile, sha);
    await writeIndex(kindFile, tag ? "tag" : "ref");
  }
  const entry = join(cache, "git", sha256("git", spec.url, sha));
  if (!(await exists(entry))) {
    if (o.offline) throw new ResolveError("E-SOURCE-OFFLINE", `\`${spec.spec}\` (${sha.slice(0, 12)}) is not in the cache and --offline was given`, "run once without --offline");
    const tmp = join(cache, "tmp", `git-${randomBytes(6).toString("hex")}`);
    await mkdir(tmp, { recursive: true });
    try {
      const g = (args: string[]) => run("git", ["-c", "core.hooksPath=", "-c", "core.fsmonitor=false", ...args], { cwd: tmp, env, timeoutMs: 300_000 });
      await g(["init", "--quiet"]);
      try {
        await g(["fetch", "--quiet", "--depth", "1", "--", spec.url, sha]);
      } catch {
        await g(["fetch", "--quiet", "--", spec.url, "+refs/heads/*:refs/rulecast/heads/*", "+refs/tags/*:refs/rulecast/tags/*"]);
      }
      await g(["-c", "advice.detachedHead=false", "checkout", "--quiet", "--detach", "--force", sha]);
      await rm(join(tmp, ".git"), { recursive: true, force: true });
      await publishEntry(tmp, entry);
    } catch (err) {
      await rm(tmp, { recursive: true, force: true });
      if (err instanceof ResolveError) throw err;
      throw new ResolveError("E-SOURCE-FETCH", `cannot fetch \`${spec.spec}\`: ${(err as Error).message}`);
    }
  }
  return { root: await withSubpath(entry, entry, spec.subpath), kind: "git", resolved: sha, spec: spec.spec, pinned: refIsSha || tag };
}

async function npmCommand(env: Record<string, string | undefined>): Promise<{ file: string; prefix: string[] }> {
  const override = env["RULECAST_NPM_CLI"];
  const candidates = [
    ...(override ? [override] : []),
    join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"),
    join(dirname(process.execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  for (const c of candidates) if (await exists(c)) return { file: process.execPath, prefix: [c] };
  // No shell is ever used: on Windows `npm` is a .cmd shim that would need one.
  if (process.platform === "win32") throw new ResolveError("E-SOURCE-FETCH", "cannot locate npm next to node", "set RULECAST_NPM_CLI to npm-cli.js");
  return { file: "npm", prefix: [] };
}

async function resolveNpm(spec: Extract<SourceSpec, { kind: "npm" }>, o: ResolveOptions, cache: string, env: NodeJS.ProcessEnv): Promise<ResolvedSource> {
  const range = spec.version ?? "latest";
  const indexFile = join(cache, "index", `npm-${sha256("npm", spec.name, range)}.txt`);
  const exact = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/.test(range);
  const entryFor = (version: string) => join(cache, "npm", sha256("npm", spec.name, version));
  if (o.offline) {
    const version = exact ? range : await readIndex(indexFile);
    const entry = version ? entryFor(version) : undefined;
    if (!version || !entry || !(await exists(entry))) {
      throw new ResolveError("E-SOURCE-OFFLINE", `\`${spec.spec}\` is not in the cache and --offline was given`, "run once without --offline");
    }
    return { root: await withSubpath(entry, join(entry, "package"), spec.subpath), kind: "npm", resolved: version, spec: spec.spec, pinned: exact };
  }

  const tmpPack = join(cache, "tmp", `npm-${randomBytes(6).toString("hex")}`);
  await mkdir(tmpPack, { recursive: true });
  try {
    const registry = o.env["RULECAST_NPM_REGISTRY"] ?? DEFAULT_NPM_REGISTRY;
    const npm = await npmCommand(o.env);
    let out: string;
    try {
      out = await run(
        npm.file,
        [...npm.prefix, "pack", "--pack-destination", tmpPack, "--ignore-scripts", "--registry", registry, "--json", "--loglevel", "error", "--", `${spec.name}@${range}`],
        { cwd: tmpPack, env, timeoutMs: 300_000 },
      );
    } catch (err) {
      throw new ResolveError("E-SOURCE-FETCH", `npm could not fetch \`${spec.spec}\`: ${(err as Error).message}`);
    }
    let info: { version?: string; filename?: string } | undefined;
    try {
      const parsed = JSON.parse(out.slice(out.indexOf("["))) as Array<{ version?: string; filename?: string }>;
      info = parsed[0];
    } catch {
      info = undefined;
    }
    const version = info?.version;
    const filename = info?.filename ? basename(info.filename) : undefined;
    if (!version || !filename || !/^\d+\.\d+\.\d+/.test(version)) throw new ResolveError("E-SOURCE-FETCH", `unexpected output from npm pack for \`${spec.spec}\``);
    await writeIndex(indexFile, version);
    const entry = entryFor(version);
    if (!(await exists(entry))) {
      const stage = join(cache, "tmp", `npmx-${randomBytes(6).toString("hex")}`);
      await mkdir(stage, { recursive: true });
      try {
        // Relative names only: GNU tar on Windows reads `C:\…` as a remote host.
        await rename(join(tmpPack, filename), join(stage, "pkg.tgz"));
        await run("tar", ["-xzf", "pkg.tgz"], { cwd: stage, env, timeoutMs: 120_000 });
        await rm(join(stage, "pkg.tgz"), { force: true });
        if (!(await exists(join(stage, "package")))) throw new Error("the tarball has no `package/` folder");
        await publishEntry(stage, entry);
      } catch (err) {
        await rm(stage, { recursive: true, force: true });
        throw new ResolveError("E-SOURCE-FETCH", `cannot unpack \`${spec.spec}\`: ${(err as Error).message}`);
      }
    }
    return { root: await withSubpath(entry, join(entry, "package"), spec.subpath), kind: "npm", resolved: version, spec: spec.spec, pinned: exact };
  } finally {
    await rm(tmpPack, { recursive: true, force: true });
  }
}

/** Resolves a parsed spec to a local folder, fetching into the cache when needed. A local path is returned as is. */
export async function resolveSource(spec: SourceSpec, o: ResolveOptions): Promise<ResolvedSource> {
  if (spec.kind === "path") return { root: spec.path, kind: "path", resolved: null, spec: spec.spec, pinned: true };
  const cache = o.cacheDir ?? cacheRoot(o.env);
  const env: NodeJS.ProcessEnv = { ...sanitizeGitEnv({ ...process.env, ...o.env }), GIT_TERMINAL_PROMPT: "0", GIT_LFS_SKIP_SMUDGE: "1", npm_config_update_notifier: "false", npm_config_fund: "false", npm_config_audit: "false" };
  if (spec.kind === "git") return resolveGit(spec, o, cache, env);
  return resolveNpm(spec, o, cache, env);
}
