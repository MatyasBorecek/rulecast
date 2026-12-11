import { copyFile, lstat, mkdir, readFile, rm, rmdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import type { Adapter, AdapterRegistry, Mode, PlannedFile } from "../adapter.js";
import type { Diagnostic } from "../diagnostics.js";
import type { OnUnsupported, SourceModel } from "../source/model.js";
import { compareCodePoints } from "../source/ids.js";
import { VERSION } from "../version.js";
import { applyBlock, BlockMarkersError, removeBlock } from "./block.js";
import { ExcludeMarkersError, rewriteExclude } from "./exclude.js";
import { atomicWrite, cleanTempFiles, isEmptyDir, mkdirTracked } from "./fsx.js";
import { acquireLock, LockError } from "./lock.js";
import type { Manifest, ManifestEntry } from "./manifest.js";
import { MANIFEST_SCHEMA, ManifestError, manifestFingerprint, readManifest, removeManifest, writeManifest } from "./manifest.js";
import { absolute } from "./paths.js";
import type { Plan, PlanEntry, PlanFlags } from "./plan.js";
import { buildPlan } from "./plan.js";
import type { RepoInfo } from "./repo.js";
import { discoverRepo, manifestLocations, TargetError, trackedPaths } from "./repo.js";

export interface SourceRecord {
  spec: string;
  kind: string;
  resolved: string | null;
  treeHash: string;
  /** Per-repo `extraSource` overlay (design §9.2). */
  overlay?: { spec: string; treeHash: string };
}

export interface SyncRepoOptions {
  target: string;
  model: SourceModel;
  registry: AdapterRegistry;
  /** Adapter ids to run for this repo. */
  adapters: string[];
  source: SourceRecord;
  /** CLI/config mode; falls back to the recorded manifest mode, then `stealth`. */
  mode?: Mode;
  dryRun: boolean;
  flags: PlanFlags;
  allowNonGit: boolean;
  /** `seed.exclude` (default true): hide seeds from git while unmodified. */
  seedExclude?: boolean;
  namespace?: string;
  onUnsupported?: OnUnsupported;
  skillPrefix?: string;
  adapterOptions?: Record<string, Record<string, unknown>>;
  lock?: { waitMs?: number; staleMs?: number };
  /** Test hook: called after each file write/delete with the running count; may throw to simulate a crash. */
  afterWrite?: (count: number) => void;
}

export interface RepoCounts {
  created: number;
  updated: number;
  unchanged: number;
  pruned: number;
  skipped: number;
}

export interface RepoResult {
  path: string;
  status: "ok" | "skipped" | "error";
  mode?: Mode;
  entries: PlanEntry[];
  counts: RepoCounts;
  diagnostics: Diagnostic[];
  error: { code: string; message: string } | null;
  /** Dry runs only: what `check` needs to classify the plan (design §11.2). */
  inspection?: Inspection;
}

/** The read-only state behind a dry-run plan, used by `check` to tell drift kinds apart. */
export interface Inspection {
  /** Whether a manifest was found (`absent`: never synced, or the state was lost). */
  manifest: "present" | "absent";
  /** The manifest entries on record before this run (write-ahead markers resolved). */
  recorded: Record<string, ManifestEntry>;
  /** Every file the adapters planned, by path. */
  planned: Map<string, PlannedFile>;
  root: string;
}

const emptyCounts = (): RepoCounts => ({ created: 0, updated: 0, unchanged: 0, pruned: 0, skipped: 0 });

export function countEntries(entries: readonly PlanEntry[]): RepoCounts {
  const c = emptyCounts();
  for (const e of entries) {
    if (e.action === "create") c.created++;
    else if (e.action === "update") c.updated++;
    else if (e.action === "unchanged") c.unchanged++;
    else if (e.action === "prune") c.pruned++;
    else if (e.action.startsWith("skip-")) c.skipped++;
  }
  return c;
}

class SyncError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const fail = (path: string, code: string, message: string, diagnostics: Diagnostic[] = [], entries: PlanEntry[] = []): RepoResult => ({
  path,
  status: "error",
  entries,
  counts: countEntries(entries),
  diagnostics,
  error: { code, message },
});

/** sha256 over sorted `(path, content hash)` pairs of everything the source holds (design §7.2 `treeHash`). */
export function sourceTreeHash(model: SourceModel): string {
  const items: [string, string][] = [];
  const h = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
  for (const r of model.rules) items.push([r.origin, h(JSON.stringify({ meta: r.meta, body: r.body }))]);
  for (const s of model.skills) for (const f of s.files) items.push([`skills/${s.name}/${f.path}`, h(f.bytes)]);
  for (const a of model.agents) items.push([a.origin, h(a.raw)]);
  for (const d of model.docs) items.push([`docs/${d.path}`, h(d.bytes)]);
  for (const [p, t] of Object.entries(model.seeds)) items.push([`seed/${p}`, h(t)]);
  items.sort((a, b) => compareCodePoints(a[0], b[0]));
  return `sha256:${h(items.map(([p, x]) => `${p}\0${x}`).join("\n"))}`;
}

function runId(): string {
  return `${new Date().toISOString().replace(/[-:.]/g, "").replace("T", "T").slice(0, 18)}-${createHash("sha256").update(String(Math.random())).digest("hex").slice(0, 6)}`;
}

const parentsOf = (path: string): string[] => {
  const parts = path.split("/");
  const out: string[] = [];
  for (let i = parts.length - 1; i >= 1; i--) out.push(parts.slice(0, i).join("/"));
  return out;
};

/** Every manifest path that a repo contributes to the shared exclude block. */
function excludePaths(files: Record<string, ManifestEntry>, seedExclude: boolean): string[] {
  return Object.entries(files)
    .filter(([, e]) => e.deleted !== true && (e.kind === "managed" || (e.kind === "seed" && seedExclude)))
    .map(([p]) => p);
}

async function otherWorktreePaths(repo: RepoInfo): Promise<string[]> {
  const out: string[] = [];
  const common = repo.commonDir as string;
  const own = repo.gitDir as string;
  const gitDirs = [common];
  const { readdir } = await import("node:fs/promises");
  for (const n of await readdir(join(common, "worktrees")).catch(() => [] as string[])) gitDirs.push(join(common, "worktrees", n));
  for (const g of gitDirs) {
    if (norm(g) === norm(own)) continue;
    try {
      const m = await readManifest(join(g, "rulecast", "manifest.json"));
      if (m && m.mode === "stealth") out.push(...excludePaths(m.files, true));
    } catch {
      // another worktree's broken manifest is its own problem; it must not block this repo
    }
  }
  return out;
}

const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

function contentBytes(f: PlannedFile): Uint8Array {
  return typeof f.content === "string" ? new TextEncoder().encode(f.content) : f.content;
}

async function readOptional(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

/**
 * Applies one block entry: re-reads the file, splices the region (or removes it) and writes the whole file back.
 * Everything outside the markers stays byte-identical. `failed` = the markers turned bad since planning.
 */
async function applyBlockEntry(root: string, e: PlanEntry, backup: (rel: string) => Promise<void>): Promise<"written" | "deleted" | "failed"> {
  const abs = absolute(root, e.path);
  const block = e.block as { id: string; body: string };
  const before = await readOptional(abs);
  try {
    if (e.action === "prune") {
      if (before === undefined) return "written";
      const after = removeBlock(before, block.id);
      if (e.backup) await backup(e.path);
      if (after.trim() === "") {
        await rm(abs, { force: true });
        return "deleted";
      }
      await atomicWrite(abs, after);
      return "written";
    }
    const after = applyBlock(before ?? "", block.id, block.body);
    if (e.backup && before !== undefined) await backup(e.path);
    await atomicWrite(abs, after);
    return "written";
  } catch (err) {
    if (err instanceof BlockMarkersError) return "failed";
    throw err;
  }
}

/** Runs the whole pipeline for one repo (design §8.2). Never throws for expected failures: they become `status: "error"`. */
export async function syncRepo(opts: SyncRepoOptions): Promise<RepoResult> {
  const displayPath = opts.target;
  let repo: RepoInfo;
  try {
    repo = await discoverRepo(opts.target);
  } catch (err) {
    if (err instanceof TargetError) return fail(displayPath, err.code, err.message);
    throw err;
  }
  const diagnostics: Diagnostic[] = [];
  if (!repo.isGit) {
    if (!opts.allowNonGit) {
      return {
        path: displayPath,
        status: "skipped",
        entries: [],
        counts: emptyCounts(),
        diagnostics: [{ code: "W-NOT-A-REPO", severity: "warning", message: `${displayPath} is not a git repository; skipped`, hint: "pass --allow-non-git to cast into a plain directory" }],
        error: null,
      };
    }
    diagnostics.push({ code: "W-NOT-GIT", severity: "warning", message: "not a git repository: managed files cannot be hidden from git and the manifest lives in .rulecast/" });
  }

  const locs = manifestLocations(repo);
  const lockFile = repo.isGit ? join(repo.gitDir as string, "rulecast", "lock") : join(repo.root, ".rulecast", "lock");
  let release: (() => Promise<void>) | undefined;
  try {
    if (!opts.dryRun) release = await acquireLock(lockFile, opts.lock);
    return await runLocked(opts, repo, locs, diagnostics);
  } catch (err) {
    if (err instanceof LockError) return fail(displayPath, "E-LOCK", `${err.message}; retry when the other run has finished`, diagnostics);
    if (err instanceof ManifestError) return fail(displayPath, err.code, err.message, diagnostics);
    if (err instanceof ExcludeMarkersError) return fail(displayPath, "E-EXCLUDE-MARKERS", `${err.message}; fix or remove the block by hand`, diagnostics);
    if (err instanceof SyncError) return fail(displayPath, err.code, err.message, diagnostics);
    return fail(displayPath, "E-APPLY", (err as Error).message, diagnostics);
  } finally {
    if (release) await release().catch(() => undefined);
  }
}

async function runLocked(
  opts: SyncRepoOptions,
  repo: RepoInfo,
  locs: { stealth: string | undefined; commit: string },
  diagnostics: Diagnostic[],
): Promise<RepoResult> {
  const displayPath = opts.target;

  // Manifest: find the live one (mode switches can leave two; the higher generation wins, design §7.4).
  const mStealth = locs.stealth ? await readManifest(locs.stealth) : undefined;
  const mCommit = await readManifest(locs.commit);
  let prev: Manifest | undefined;
  let prevLoc: string | undefined;
  if (mStealth && mCommit) {
    if (mStealth.generation === mCommit.generation) {
      throw new ManifestError("E-MANIFEST-AMBIGUOUS", `both ${locs.stealth} and ${locs.commit} exist with generation ${mStealth.generation}; delete the one you do not want`);
    }
    const stealthWins = mStealth.generation > mCommit.generation;
    prev = stealthWins ? mStealth : mCommit;
    prevLoc = stealthWins ? locs.stealth : locs.commit;
  } else if (mStealth) {
    prev = mStealth;
    prevLoc = locs.stealth;
  } else if (mCommit) {
    prev = mCommit;
    prevLoc = locs.commit;
  }
  const mode: Mode = !repo.isGit ? "commit" : (opts.mode ?? prev?.mode ?? "stealth");
  const newLoc = mode === "stealth" ? (locs.stealth as string) : locs.commit;
  const oldLocs = [locs.stealth, locs.commit].filter((l): l is string => l !== undefined && l !== newLoc);

  // Adapters.
  const planned: PlannedFile[] = [];
  const adapterOf = new Map<string, string>();
  const adapterErrors: Diagnostic[] = [];
  for (const id of opts.adapters) {
    const adapter: Adapter | undefined = opts.registry.get(id);
    if (!adapter) return fail(displayPath, "E-ADAPTER-UNKNOWN", `unknown adapter \`${id}\``, diagnostics);
    const res = adapter.plan(opts.model, {
      namespace: opts.namespace ?? opts.model.config.namespace ?? "rulecast",
      enabledAdapters: opts.adapters,
      skillPrefix: opts.skillPrefix ?? "",
      mode,
      onUnsupported: opts.onUnsupported ?? opts.model.config.onUnsupported ?? "warn",
      options: opts.adapterOptions?.[id] ?? {},
    });
    for (const f of res.files) {
      const prior = planned.find((p) => p.path === f.path);
      if (prior) {
        const same = prior.ownership === f.ownership && Buffer.from(contentBytes(prior)).equals(Buffer.from(contentBytes(f)));
        if (!same) return fail(displayPath, "E-PLAN-DUPLICATE", `adapters \`${adapterOf.get(f.path)}\` and \`${id}\` both plan \`${f.path}\` with different content`, diagnostics);
        continue;
      }
      planned.push(f);
      adapterOf.set(f.path, id);
    }
    for (const d of res.diagnostics) {
      const tagged = { ...d, adapter: d.adapter ?? id };
      if (d.severity === "error") adapterErrors.push(tagged);
      else diagnostics.push(tagged);
    }
  }
  if (adapterErrors.length > 0) {
    return fail(displayPath, adapterErrors[0]?.code ?? "E-ADAPTER", adapterErrors.map((d) => d.message).join("; "), [...diagnostics, ...adapterErrors]);
  }

  if (!opts.dryRun) {
    const dirs = new Set<string>([repo.root]);
    for (const p of [...planned.map((f) => f.path), ...Object.keys(prev?.files ?? {})]) dirs.add(dirname(absolute(repo.root, p)));
    await cleanTempFiles(dirs);
  }

  const plan: Plan = await buildPlan({ root: repo.root, planned, adapterOf, manifest: prev, flags: opts.flags });
  diagnostics.push(...plan.diagnostics);
  if (plan.errors.length > 0) {
    return fail(displayPath, plan.errors[0]?.code ?? "E-PLAN", plan.errors.map((d) => d.message).join("; "), [...diagnostics, ...plan.errors]);
  }
  const seedExclude = opts.seedExclude ?? true;

  if (repo.isGit && mode === "stealth") {
    const tracked = await trackedPaths(repo.root);
    for (const [p, e] of Object.entries(plan.files)) {
      if (e.kind === "managed" && tracked.has(p)) {
        diagnostics.push({ code: "W-TRACKED-MANAGED", severity: "warning", message: `\`${p}\` is tracked by git, so hiding it in .git/info/exclude has no effect`, path: p, hint: "run `git rm --cached` on it, or use --mode commit" });
      }
    }
  }

  const base: Omit<RepoResult, "status" | "error"> = { path: displayPath, mode, entries: plan.entries, counts: countEntries(plan.entries), diagnostics };
  if (opts.dryRun) {
    if (repo.isGit) {
      // Validate the exclude block markers even when nothing is written, so --dry-run predicts a real run.
      const mine = mode === "stealth" ? excludePaths(plan.files, seedExclude) : [];
      rewriteExclude((await readOptional(join(repo.commonDir as string, "info", "exclude"))) ?? "", mine);
    }
    const inspection: Inspection = {
      manifest: prev ? "present" : "absent",
      recorded: plan.resolved,
      planned: new Map(planned.map((f) => [f.path, f])),
      root: repo.root,
    };
    return { ...base, status: "ok", error: null, inspection };
  }

  // ---- apply -------------------------------------------------------------------------------------------------
  const generation0 = Math.max(mStealth?.generation ?? 0, mCommit?.generation ?? 0);
  const makeManifest = (files: Record<string, ManifestEntry>, dirs: Set<string>, generation: number): Manifest => ({
    schema: MANIFEST_SCHEMA,
    generation,
    tool: { name: "rulecast", version: VERSION },
    mode,
    source: { spec: opts.source.spec, kind: opts.source.kind, resolved: opts.source.resolved, treeHash: opts.source.treeHash, ...(opts.source.overlay ? { overlay: opts.source.overlay } : {}) },
    adapters: [...opts.adapters].sort(),
    files,
    dirs: [...dirs],
  });
  const dirs = new Set<string>(prev?.dirs ?? []);
  let generation = generation0;
  // Directories this run is about to create are recorded in the write-ahead manifest, so a crash
  // between mkdir and the final manifest still leaves them prunable later (design §7.2).
  for (const e of plan.entries) {
    if (e.action !== "create" && e.action !== "update") continue;
    const missing: string[] = [];
    for (const parent of parentsOf(e.path)) {
      if (await lstat(absolute(repo.root, parent)).then(() => true, () => false)) break;
      missing.push(parent);
    }
    for (const m of missing) dirs.add(m);
  }

  // Exclude text is computed (and validated) before the first write, so bad markers abort cleanly.
  let excludeFile: string | undefined;
  let excludeNew: string | undefined;
  let excludeOld: string | undefined;
  if (repo.isGit) {
    excludeFile = join(repo.commonDir as string, "info", "exclude");
    excludeOld = (await readOptional(excludeFile)) ?? "";
    const mine = mode === "stealth" ? excludePaths(plan.files, seedExclude) : [];
    const union = [...mine, ...(await otherWorktreePaths(repo))];
    excludeNew = rewriteExclude(excludeOld, union);
  }

  const touching = plan.entries.filter((e) => ["create", "update", "prune"].includes(e.action));
  const needsWriteAhead = touching.length > 0;
  const moved = prevLoc !== undefined && prevLoc !== newLoc;
  const target0 = makeManifest(plan.files, dirs, 0);
  const changedLedger = prev === undefined ? Object.keys(plan.files).length > 0 || moved : manifestFingerprint({ ...target0, dirs: prev.dirs }) !== manifestFingerprint({ ...prev, files: plan.resolved });

  if (needsWriteAhead) {
    const files: Record<string, ManifestEntry> = { ...plan.resolved };
    for (const e of plan.entries) {
      if (e.action !== "create" && e.action !== "update") continue;
      const old = plan.resolved[e.removeFirst ?? e.path];
      if (e.removeFirst) delete files[e.removeFirst];
      files[e.path] = { kind: e.kind, ...(old?.hash !== undefined ? { hash: old.hash } : {}), adapter: e.adapter, origin: e.origin, pendingHash: e.hash as string, ...(e.block ? { block: e.block.id } : {}) };
    }
    generation += 1;
    await writeManifest(newLoc, makeManifest(files, dirs, generation));
  } else if (changedLedger || moved || (prev !== undefined && JSON.stringify(prev.files) !== JSON.stringify(plan.resolved))) {
    generation += 1;
    await writeManifest(newLoc, makeManifest(plan.files, dirs, generation));
  }

  if (excludeFile && excludeNew !== undefined && excludeNew !== excludeOld) {
    const releaseEx = await acquireLock(join(repo.commonDir as string, "rulecast", "exclude.lock"), opts.lock);
    try {
      // Re-read under the lock: another worktree may have rewritten it since.
      const cur = (await readOptional(excludeFile)) ?? "";
      const mine = mode === "stealth" ? excludePaths(plan.files, seedExclude) : [];
      const rewritten = rewriteExclude(cur, [...mine, ...(await otherWorktreePaths(repo))]);
      if (rewritten !== cur) {
        await mkdir(dirname(excludeFile), { recursive: true });
        await atomicWrite(excludeFile, rewritten);
      }
    } finally {
      await releaseEx();
    }
  }

  const backupRoot = join(repo.isGit ? join(repo.gitDir as string, "rulecast") : join(repo.root, ".rulecast"), "backup", runId());
  const backup = async (rel: string) => {
    const dest = join(backupRoot, ...rel.split("/"));
    await mkdir(dirname(dest), { recursive: true });
    await copyFile(absolute(repo.root, rel), dest);
  };

  let writes = 0;
  const tick = () => opts.afterWrite?.(++writes);
  const dropped = new Set<string>();
  const finalFiles = { ...plan.files };

  // Prunes first, then creates/updates (design §5).
  for (const e of plan.entries.filter((x) => x.action === "prune")) {
    if (e.kind === "block") {
      const gone = await applyBlockEntry(repo.root, e, backup);
      if (gone === "failed") {
        diagnostics.push({ code: "W-BLOCK-MARKERS", severity: "warning", message: `\`${e.path}\` changed during the run; its block was left untouched`, path: e.path, adapter: e.adapter });
        continue;
      }
      tick();
      if (gone !== "deleted") continue;
    } else {
      if (e.backup) await backup(e.path);
      await rm(absolute(repo.root, e.path), { force: true });
      tick();
    }
    for (const parent of parentsOf(e.path)) {
      if (!dirs.has(parent)) break;
      if (!(await isEmptyDir(absolute(repo.root, parent)))) break;
      await rmdir(absolute(repo.root, parent)).catch(() => undefined);
      dirs.delete(parent);
    }
  }
  for (const e of plan.entries.filter((x) => x.action === "create" || x.action === "update")) {
    const abs = absolute(repo.root, e.path);
    if (e.kind === "block") {
      for (const created of await mkdirTracked(dirname(abs), repo.root)) {
        dirs.add(created.slice(repo.root.length).replace(/\\/g, "/").replace(/^\/+/, ""));
      }
      const res = await applyBlockEntry(repo.root, e, backup);
      if (res === "failed") {
        diagnostics.push({ code: "W-BLOCK-MARKERS", severity: "warning", message: `\`${e.path}\` changed during the run; its block was left untouched`, path: e.path, adapter: e.adapter });
        const old = plan.resolved[e.path];
        if (old) finalFiles[e.path] = old;
        else delete finalFiles[e.path];
        dropped.add(e.path);
        continue;
      }
      tick();
      continue;
    }
    if (e.action === "create") {
      const exists = await lstat(abs).then(() => true, () => false);
      if (exists) {
        diagnostics.push({ code: "W-COLLISION", severity: "warning", message: `\`${e.path}\` appeared during the run; left untouched`, path: e.path, adapter: e.adapter });
        delete finalFiles[e.path];
        dropped.add(e.path);
        continue;
      }
    } else if (e.backup) {
      await backup(e.path);
    }
    if (e.removeFirst) await rm(absolute(repo.root, e.removeFirst), { force: true });
    for (const created of await mkdirTracked(dirname(abs), repo.root)) {
      dirs.add(created.slice(repo.root.length).replace(/\\/g, "/").replace(/^\/+/, ""));
    }
    await atomicWrite(abs, e.bytes as Uint8Array);
    tick();
  }

  generation += 1;
  for (const d of [...dirs]) {
    if (!(await lstat(absolute(repo.root, d)).then((s) => s.isDirectory(), () => false))) dirs.delete(d);
  }
  const finalManifest = makeManifest(finalFiles, dirs, generation);
  const existing = needsWriteAhead ? undefined : prev;
  if (!existing || manifestFingerprint(finalManifest) !== manifestFingerprint({ ...existing, files: plan.resolved }) || moved || needsWriteAhead) {
    if (needsWriteAhead || changedLedger || moved) await writeManifest(newLoc, finalManifest);
  }
  for (const old of oldLocs) await removeManifest(old);

  return { ...base, diagnostics, counts: countEntries(plan.entries), status: "ok", error: null };
}
