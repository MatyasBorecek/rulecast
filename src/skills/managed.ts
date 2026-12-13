// Owner: S9. Marks project skills that a rulecast manifest in their repo manages (design §17.3, "managedBy").
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { foldKey } from "../engine/paths.js";
import { ManifestError, readManifest } from "../engine/manifest.js";
import type { Manifest } from "../engine/manifest.js";
import type { ManagedBy, PosixPath, RepoRef, SkillEntry } from "./model.js";
import { toNative, toPosix } from "./paths.js";

const SKILLS_PREFIX = ".claude/skills/";

/** The git dir of `repoRoot` (native), reading a `.git` file's `gitdir:` line; undefined without git metadata. */
async function gitDir(repoRoot: string): Promise<string | undefined> {
  const dotGit = join(repoRoot, ".git");
  const s = await stat(dotGit).catch(() => undefined);
  if (!s) return undefined;
  if (s.isDirectory()) return dotGit;
  try {
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(await readFile(dotGit, "utf8"));
    if (!m?.[1]) return undefined;
    return isAbsolute(m[1]) ? m[1] : resolve(repoRoot, m[1]);
  } catch {
    return undefined;
  }
}

async function tryRead(file: string): Promise<Manifest | undefined> {
  try {
    return await readManifest(file);
  } catch (err) {
    if (err instanceof ManifestError) return undefined;
    return undefined;
  }
}

interface Claim {
  origin: string;
  manifest: PosixPath;
  /** path inside the skill folder -> manifest hash */
  files: Map<string, string | undefined>;
}

/** folder -> claim, for one repo. The stealth manifest wins over the commit manifest for the same folder. */
async function claimsOf(repoRoot: PosixPath): Promise<Map<string, Claim>> {
  const native = toNative(repoRoot);
  const out = new Map<string, Claim>();
  const sources: Array<{ file: string; rel: PosixPath }> = [];
  const gd = await gitDir(native);
  if (gd) {
    const rel = toPosix(gd).startsWith(`${repoRoot}/`) ? toPosix(gd).slice(repoRoot.length + 1) : toPosix(gd);
    sources.push({ file: join(gd, "rulecast", "manifest.json"), rel: `${rel}/rulecast/manifest.json` });
  }
  sources.push({ file: join(native, ".rulecast", "manifest.json"), rel: ".rulecast/manifest.json" });
  for (const src of sources) {
    const m = await tryRead(src.file);
    if (!m) continue;
    for (const [path, e] of Object.entries(m.files)) {
      if (e.kind !== "managed" || !path.startsWith(SKILLS_PREFIX)) continue;
      const rest = path.slice(SKILLS_PREFIX.length);
      const slash = rest.indexOf("/");
      if (slash <= 0) continue;
      const folder = rest.slice(0, slash);
      const inner = rest.slice(slash + 1);
      if (out.has(folder) && out.get(folder)?.manifest !== src.rel) continue;
      let c = out.get(folder);
      if (!c) {
        const suffix = `/${inner}`;
        const origin = e.origin.endsWith(suffix) ? e.origin.slice(0, -suffix.length) : e.origin;
        c = { origin, manifest: src.rel, files: new Map() };
        out.set(folder, c);
      }
      c.files.set(inner, e.hash);
    }
  }
  return out;
}

/** Sets `managedBy` (and `writable: false`) on entries a rulecast manifest in their repo claims. */
export async function attachManagedBy(entries: SkillEntry[], repos: RepoRef[]): Promise<SkillEntry[]> {
  const cache = new Map<string, Map<string, Claim>>();
  for (const e of entries) {
    if (e.scope !== "project" || e.repo === undefined || e.kind !== "skill") continue;
    const repo = repos.find((r) => foldKey(r.root) === foldKey(e.repo as string));
    if (!repo) continue;
    if (foldKey(e.root) !== foldKey(`${repo.root}/.claude/skills`)) continue;
    let claims = cache.get(repo.root);
    if (!claims) {
      claims = await claimsOf(repo.root);
      cache.set(repo.root, claims);
    }
    const claim = claims.get(e.folder);
    if (!claim) continue;
    const have = new Map(e.files.map((f) => [f.path, f.hash]));
    let modified = false;
    for (const [path, hash] of claim.files) {
      const h = have.get(path);
      if (h === undefined || (hash !== undefined && h !== hash)) modified = true;
    }
    const managedBy: ManagedBy = { tool: "rulecast", manifest: claim.manifest, origin: claim.origin, modified };
    e.managedBy = managedBy;
    e.writable = false;
  }
  return entries;
}
