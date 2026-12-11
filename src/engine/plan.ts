import { lstat, readFile } from "node:fs/promises";
import type { Diagnostic } from "../diagnostics.js";
import type { PlannedFile } from "../adapter.js";
import { blockHash, BlockMarkersError, bodyHasMarker, canonicalBody, readBlock } from "./block.js";
import { hashBytes, textToBytes } from "./hash.js";
import type { EntryKind, Manifest, ManifestEntry } from "./manifest.js";
import { absolute, assertContained, findPlanConflicts, foldKey, plannedPathProblem, UnsafePathError } from "./paths.js";

export type Action =
  | "create"
  | "update"
  | "unchanged"
  | "prune"
  | "skip-collision"
  | "skip-exists"
  | "skip-modified"
  | "skip-prune-modified"
  /** A block file whose markers are damaged or were removed by the user: left untouched. */
  | "skip-block"
  /** A seed that is not created because it would hide a hand-written file (`PlannedFile.unlessExists`). */
  | "skip-shadow"
  /** Manifest-only change: the entry is dropped (seed adopted/deleted/de-listed, pruned file already gone). */
  | "forget";

export interface PlanEntry {
  action: Action;
  path: string;
  adapter: string;
  reason: string;
  kind: EntryKind;
  /** Bytes to write (create/update). */
  bytes?: Uint8Array;
  /** Planned hash (create/update/unchanged). */
  hash?: string;
  origin: string;
  /** Copy the current bytes to the backup dir before this action touches the file. */
  backup?: boolean;
  /** `kind: "block"`: the block to write (create/update) or remove (prune; `body` is then empty). */
  block?: { id: string; body: string };
  /** Case-only rename on a case-insensitive disk: delete this old path before writing (design §5). */
  removeFirst?: string;
}

export interface PlanFlags {
  noPrune: boolean;
  overwriteModified: boolean;
  force: boolean;
  rebuildManifest: boolean;
}

export interface PlanInput {
  root: string;
  planned: readonly PlannedFile[];
  /** Adapter id for each planned file path (the engine does not look inside adapters). */
  adapterOf: ReadonlyMap<string, string>;
  manifest: Manifest | undefined;
  flags: PlanFlags;
}

export interface Plan {
  entries: PlanEntry[];
  diagnostics: Diagnostic[];
  errors: Diagnostic[];
  /** Manifest `files` after a clean apply (without pendingHash). */
  files: Record<string, ManifestEntry>;
  /** The previous manifest entries with write-ahead markers resolved (what is on record before this run). */
  resolved: Record<string, ManifestEntry>;
}

interface Disk {
  exists: boolean;
  isFile: boolean;
  hash?: string;
}

const CASE_INSENSITIVE = process.platform === "win32" || process.platform === "darwin";

interface BlockState {
  exists: boolean;
  isFile: boolean;
  /** LF-normalised text between the markers; `undefined` when the file has no markers. */
  region?: string;
  error?: BlockMarkersError;
}

async function readBlockState(root: string, rel: string, id: string): Promise<BlockState> {
  const abs = absolute(root, rel);
  let st;
  try {
    st = await lstat(abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { exists: false, isFile: false };
    throw err;
  }
  if (!st.isFile()) return { exists: true, isFile: false };
  try {
    const region = readBlock(await readFile(abs, "utf8"), id);
    return { exists: true, isFile: true, ...(region !== undefined ? { region } : {}) };
  } catch (err) {
    if (err instanceof BlockMarkersError) return { exists: true, isFile: true, error: err };
    throw err;
  }
}

async function readDisk(root: string, rel: string): Promise<Disk> {
  const abs = absolute(root, rel);
  let st;
  try {
    st = await lstat(abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { exists: false, isFile: false };
    throw err;
  }
  if (!st.isFile()) return { exists: true, isFile: false };
  return { exists: true, isFile: true, hash: hashBytes(rel, await readFile(abs)) };
}

/** Skills are owned or managed as a unit: `.claude/skills/<name>/…` (design §5 step 0). */
const SKILL_DIR = /^(\.[^/]+\/skills\/[^/]+)\//;

/** Resolves write-ahead `pendingHash` markers against the disk (design §7.2). Returns a clean copy. */
export async function resolvePending(root: string, manifest: Manifest | undefined): Promise<Record<string, ManifestEntry>> {
  const files: Record<string, ManifestEntry> = {};
  if (!manifest) return files;
  for (const [path, e] of Object.entries(manifest.files)) {
    const entry: ManifestEntry = { ...e };
    if (e.pendingHash !== undefined) {
      let diskHash: string | undefined;
      if (e.kind === "block") {
        const bs = await readBlockState(root, path, e.block as string);
        diskHash = bs.region !== undefined ? blockHash(bs.region) : undefined;
      } else diskHash = (await readDisk(root, path)).hash;
      delete entry.pendingHash;
      if (diskHash !== undefined && diskHash === e.pendingHash) entry.hash = e.pendingHash;
      else if (entry.hash === undefined) {
        // A create that never landed (file missing) or that a foreign file now occupies: the entry is void.
        continue;
      }
    }
    files[path] = entry;
  }
  return files;
}

export async function buildPlan(input: PlanInput): Promise<Plan> {
  const { root, flags } = input;
  const diagnostics: Diagnostic[] = [];
  const errors: Diagnostic[] = [];
  const entries: PlanEntry[] = [];
  const next: Record<string, ManifestEntry> = {};

  // 1. Validate every planned path before anything else (pure checks, then filesystem containment).
  const planned = new Map<string, PlannedFile>();
  for (const f of input.planned) {
    const problem = plannedPathProblem(f.path);
    if (problem) {
      errors.push({ code: "E-UNSAFE-PATH", severity: "error", message: `planned path \`${f.path}\` ${problem}`, path: f.path, origin: f.origin, adapter: input.adapterOf.get(f.path) ?? "" });
      continue;
    }
    if (f.ownership === "block" && (typeof f.content !== "string" || !f.block || !/^[a-z][a-z0-9-]*$/.test(f.block.id))) {
      errors.push({ code: "E-BLOCK-INVALID", severity: "error", message: `block file \`${f.path}\` needs text content and a block id like \`rulecast\``, path: f.path, origin: f.origin, adapter: input.adapterOf.get(f.path) ?? "" });
      continue;
    }
    if (f.ownership === "block" && bodyHasMarker(f.content as string, (f.block as { id: string }).id)) {
      errors.push({ code: "E-BLOCK-INVALID", severity: "error", message: `block content for \`${f.path}\` contains a \`<!-- ${(f.block as { id: string }).id}:begin|end -->\` marker line of its own`, path: f.path, origin: f.origin, adapter: input.adapterOf.get(f.path) ?? "" });
      continue;
    }
    planned.set(f.path, f);
  }
  for (const c of findPlanConflicts(input.planned.map((f) => f.path).filter((p) => planned.has(p)))) {
    errors.push({
      code: c.code,
      severity: "error",
      message:
        c.code === "E-PLAN-CASE-COLLISION"
          ? `\`${c.paths[0]}\` and \`${c.paths[1]}\` differ only by case or Unicode form; they would clash on Windows/macOS`
          : `\`${c.paths[0]}\` is planned as a file and as a directory (\`${c.paths[1]}\`)`,
      path: c.paths[1],
    });
  }
  if (errors.length > 0) return { entries, diagnostics, errors, files: {}, resolved: {} };

  const resolved = await resolvePending(root, input.manifest);
  // Foreign file where a create never landed: drop the void entry (resolvePending skipped it already).

  for (const path of [...planned.keys(), ...Object.keys(resolved)]) {
    try {
      await assertContained(root, path);
    } catch (err) {
      if (err instanceof UnsafePathError) errors.push({ code: "E-UNSAFE-PATH", severity: "error", message: err.message, path });
      else throw err;
    }
  }
  if (errors.length > 0) return { entries, diagnostics, errors, files: {}, resolved: {} };

  // 2. Map planned paths to manifest keys; a case-only difference on a case-insensitive disk is the same file (A15).
  const keyFor = new Map<string, string>();
  const consumed = new Set<string>();
  const byFold = new Map<string, string>();
  if (CASE_INSENSITIVE) for (const k of Object.keys(resolved)) byFold.set(foldKey(k), k);
  for (const p of planned.keys()) {
    if (p in resolved) {
      keyFor.set(p, p);
      consumed.add(p);
    } else if (CASE_INSENSITIVE) {
      const k = byFold.get(foldKey(p));
      if (k !== undefined && !planned.has(k)) {
        keyFor.set(p, k);
        consumed.add(k);
      }
    }
  }

  // 3. Step 0: skills as a unit.
  const collidedSkillDirs = new Set<string>();
  const skillDirs = new Set<string>();
  for (const f of planned.values()) {
    if (f.ownership !== "managed") continue;
    const m = SKILL_DIR.exec(f.path);
    if (m) skillDirs.add(m[1] as string);
  }
  for (const dir of skillDirs) {
    const st = await lstat(absolute(root, dir)).catch(() => undefined);
    if (st?.isDirectory() && !Object.keys(resolved).some((k) => k.startsWith(`${dir}/`))) collidedSkillDirs.add(dir);
  }

  /** First of `paths` that is a hand-written file: present on disk and not a seed/managed file of ours. */
  const findShadow = async (paths: readonly string[]): Promise<string | undefined> => {
    for (const p of paths) {
      const st = await lstat(absolute(root, p)).catch(() => undefined);
      if (!st?.isFile()) continue;
      const own = resolved[p];
      if (own && own.kind !== "block" && own.deleted !== true) continue;
      return p;
    }
    return undefined;
  };

  type Base = { path: string; adapter: string; kind: EntryKind; origin: string };
  const planBlock = async (f: PlannedFile, base: Base, entry: ManifestEntry | undefined): Promise<void> => {
    const { path, adapter } = base;
    const id = (f.block as { id: string }).id;
    const body = canonicalBody(f.content as string);
    const hash = blockHash(body);
    const block = { id, body };
    const mk = (h: string): ManifestEntry => ({ kind: "block", hash: h, adapter, origin: f.origin, block: id });
    const prior = entry?.kind === "block" && entry.block === id ? entry : undefined;
    const keep = () => {
      if (prior) next[path] = { ...prior };
    };
    const st = await readBlockState(root, path, id);
    if (!st.exists) {
      entries.push({ ...base, action: "create", reason: prior ? "file missing locally; restored" : "file missing", hash, block });
      next[path] = mk(hash);
      return;
    }
    if (!st.isFile) {
      entries.push({ ...base, action: "skip-collision", reason: "a directory occupies the path" });
      diagnostics.push({ code: "W-COLLISION", severity: "warning", message: `\`${path}\` is a directory; left untouched`, path, adapter });
      return;
    }
    if (st.error) {
      entries.push({ ...base, action: "skip-block", reason: st.error.message });
      diagnostics.push({ code: "W-BLOCK-MARKERS", severity: "warning", message: `\`${path}\`: ${st.error.message}; the file was left untouched`, path, adapter, hint: `fix or remove the \`<!-- ${id}:begin -->\` / \`<!-- ${id}:end -->\` lines by hand` });
      keep();
      return;
    }
    if (st.region === undefined) {
      if (prior && !flags.overwriteModified) {
        entries.push({ ...base, action: "skip-block", reason: "the block markers were removed locally" });
        diagnostics.push({ code: "W-BLOCK-REMOVED", severity: "warning", message: `\`${path}\`: the \`${id}\` block markers were removed; the block was not re-inserted`, path, adapter, hint: "run with --overwrite-modified to insert the block again" });
        keep();
        return;
      }
      if (entry?.kind === "seed" && entry.deleted !== true && !flags.overwriteModified) {
        entries.push({ ...base, action: "skip-block", reason: "the file was created from a seed; it is not turned into a block" });
        diagnostics.push({ code: "W-BLOCK-AFTER-SEED", severity: "warning", message: `\`${path}\` was created as a seed (it already holds the generated text); the block was not appended`, path, adapter, hint: "delete the file and sync again, or run with --overwrite-modified to append the block anyway" });
        next[path] = { ...entry };
        return;
      }
      entries.push({ ...base, action: "create", reason: "block appended to the existing file", hash, block });
      next[path] = mk(hash);
      return;
    }
    const current = blockHash(st.region);
    if (current === hash) {
      entries.push({ ...base, action: "unchanged", reason: prior ? "up to date" : "block already matches the source", hash, block });
      next[path] = mk(hash);
    } else if (prior && current === prior.hash) {
      entries.push({ ...base, action: "update", reason: "source changed", hash, block });
      next[path] = mk(hash);
    } else if (flags.overwriteModified || (!prior && flags.rebuildManifest)) {
      entries.push({ ...base, action: "update", reason: "block modified locally; overwritten", hash, block, backup: true });
      next[path] = mk(hash);
      diagnostics.push({ code: "W-OVERWROTE-MODIFIED", severity: "warning", message: `\`${path}\`: the block had local changes; the old file was backed up`, path, adapter });
    } else {
      entries.push({ ...base, action: "skip-modified", reason: prior ? "block modified locally" : "a block with this id exists and is not tracked" });
      diagnostics.push({ code: "W-MODIFIED-SKIPPED", severity: "warning", message: `\`${path}\`: the \`${id}\` block was modified locally; kept as is`, path, adapter, hint: "run with --overwrite-modified to back the file up and replace the block" });
      keep();
    }
  };

  // 4. Per planned file.
  for (const path of [...planned.keys()].sort()) {
    const f = planned.get(path) as PlannedFile;
    const adapter = input.adapterOf.get(path) ?? "";
    const bytes = typeof f.content === "string" ? textToBytes(f.content) : f.content;
    const hash = hashBytes(path, bytes);
    const kind: EntryKind = f.ownership === "seed" ? "seed" : f.ownership === "block" ? "block" : "managed";
    const base = { path, adapter, kind, origin: f.origin };
    const mkEntry = (h: string): ManifestEntry => ({ kind, hash: h, adapter, origin: f.origin });
    const key = keyFor.get(path);
    const entry = key !== undefined ? resolved[key] : undefined;
    let shadowed: string | undefined;
    if (kind === "seed" && entry === undefined && f.unlessExists) shadowed = await findShadow(f.unlessExists);
    const skillDir = SKILL_DIR.exec(path)?.[1];
    if (kind === "block") {
      await planBlock(f, base, entry);
      continue;
    }
    const disk = await readDisk(root, path);
    if (kind === "managed" && skillDir !== undefined && collidedSkillDirs.has(skillDir)) {
      entries.push({ ...base, action: "skip-collision", reason: `skill directory \`${skillDir}\` exists and is not managed by rulecast` });
      diagnostics.push({ code: "W-COLLISION", severity: "warning", message: `\`${skillDir}/\` already exists and is not managed; the whole skill was skipped`, path, adapter, hint: "rename or remove the directory, or rename the skill in the source" });
      continue;
    }

    if (kind === "seed") {
      if (entry?.kind === "seed") {
        if (entry.deleted) {
          if (!disk.exists) {
            entries.push({ ...base, action: "unchanged", reason: "seed was deleted by the user; not recreated" });
            next[path] = { ...entry };
          } else {
            entries.push({ ...base, action: "forget", reason: "seed was re-created by the user; it is now theirs" });
          }
        } else if (!disk.exists) {
          entries.push({ ...base, action: "unchanged", reason: "seed was deleted by the user; not recreated" });
          next[path] = { kind: "seed", adapter, origin: f.origin, deleted: true };
        } else if (disk.hash === entry.hash) {
          if (hash === entry.hash) {
            entries.push({ ...base, action: "unchanged", reason: "seed is current", hash });
            next[path] = mkEntry(hash);
          } else {
            entries.push({ ...base, action: "update", reason: "seed content changed in the source", bytes, hash });
            next[path] = mkEntry(hash);
          }
        } else {
          entries.push({ ...base, action: "forget", reason: "seed was edited locally; it is now yours" });
        }
      } else if (disk.exists) {
        entries.push({ ...base, action: "skip-exists", reason: "file exists and is not ours" });
      } else if (shadowed !== undefined) {
        entries.push({ ...base, action: "skip-shadow", reason: `\`${shadowed}\` exists and is hand-written; this file would hide it` });
        diagnostics.push({ code: "I-SEED-SHADOW", severity: "info", message: `\`${path}\` was not created: it would hide the hand-written \`${shadowed}\` from tools that read only one of them`, path, adapter });
      } else {
        entries.push({ ...base, action: "create", reason: "seed file missing", bytes, hash });
        next[path] = mkEntry(hash);
      }
      continue;
    }

    // managed
    const managedEntry = entry?.kind === "managed" ? entry : undefined;
    if (!managedEntry) {
      if (!disk.exists) {
        entries.push({ ...base, action: "create", reason: "new file", bytes, hash });
        next[path] = mkEntry(hash);
      } else if (flags.rebuildManifest && disk.isFile && disk.hash === hash) {
        entries.push({ ...base, action: "unchanged", reason: "adopted by --rebuild-manifest", hash });
        next[path] = mkEntry(hash);
      } else {
        entries.push({ ...base, action: "skip-collision", reason: disk.isFile ? "an unmanaged file occupies the path" : "a directory occupies the path" });
        diagnostics.push({ code: "W-COLLISION", severity: "warning", message: `\`${path}\` exists and is not managed by rulecast; left untouched`, path, adapter, hint: "move it away, or run with --rebuild-manifest if rulecast wrote it earlier" });
      }
      continue;
    }

    const renamedFrom = key !== undefined && key !== path ? key : undefined;
    if (!disk.exists && renamedFrom === undefined) {
      entries.push({ ...base, action: "create", reason: "file missing locally; restored", bytes, hash });
      next[path] = mkEntry(hash);
      continue;
    }
    const oldDisk = renamedFrom !== undefined ? await readDisk(root, renamedFrom) : disk;
    if (!oldDisk.exists) {
      entries.push({ ...base, action: "create", reason: "file missing locally; restored", bytes, hash });
      next[path] = mkEntry(hash);
      continue;
    }
    if (oldDisk.hash === managedEntry.hash) {
      if (renamedFrom !== undefined) {
        entries.push({ ...base, action: "update", reason: "case-only rename", bytes, hash, removeFirst: renamedFrom });
        next[path] = mkEntry(hash);
      } else if (hash === managedEntry.hash) {
        entries.push({ ...base, action: "unchanged", reason: "up to date", hash });
        next[path] = mkEntry(hash);
      } else {
        entries.push({ ...base, action: "update", reason: "source changed", bytes, hash });
        next[path] = mkEntry(hash);
      }
    } else if (oldDisk.hash === hash && renamedFrom === undefined) {
      // The user already made the file match the source: nothing to write, just re-sync the ledger.
      entries.push({ ...base, action: "unchanged", reason: "local edit matches the source", hash });
      next[path] = mkEntry(hash);
    } else if (flags.overwriteModified) {
      entries.push({ ...base, action: "update", reason: "locally modified; overwritten", bytes, hash, backup: true, ...(renamedFrom !== undefined ? { removeFirst: renamedFrom } : {}) });
      next[path] = mkEntry(hash);
      diagnostics.push({ code: "W-OVERWROTE-MODIFIED", severity: "warning", message: `\`${path}\` had local changes; the old bytes were backed up`, path, adapter });
    } else {
      entries.push({ ...base, action: "skip-modified", reason: "locally modified" });
      next[renamedFrom ?? path] = { ...managedEntry };
      diagnostics.push({ code: "W-MODIFIED-SKIPPED", severity: "warning", message: `\`${path}\` was modified locally; kept as is`, path, adapter, hint: "run with --overwrite-modified to back it up and replace it" });
    }
  }

  // 5. Manifest entries that are no longer planned: prune / forget.
  for (const [path, entry] of Object.entries(resolved)) {
    if (consumed.has(path)) continue;
    const adapter = entry.adapter;
    const base = { path, adapter, kind: entry.kind, origin: entry.origin };
    if (entry.kind === "seed") {
      entries.push({ ...base, action: "forget", reason: "seed is no longer planned; de-listed, file kept" });
      continue;
    }
    if (entry.kind === "block") {
      const id = entry.block as string;
      const st = await readBlockState(root, path, id);
      if (!st.exists || !st.isFile) {
        entries.push({ ...base, action: "forget", reason: "already gone" });
      } else if (st.error) {
        entries.push({ ...base, action: "skip-block", reason: st.error.message });
        diagnostics.push({ code: "W-BLOCK-MARKERS", severity: "warning", message: `\`${path}\`: ${st.error.message}; the stale block was not removed`, path, adapter });
      } else if (st.region === undefined) {
        entries.push({ ...base, action: "forget", reason: "block markers already gone" });
      } else if (flags.noPrune) {
        next[path] = entry;
        diagnostics.push({ code: "W-ORPHAN", severity: "warning", message: `the \`${id}\` block in \`${path}\` is no longer produced by the source (kept: --no-prune)`, path, adapter });
      } else if (blockHash(st.region) === entry.hash) {
        entries.push({ ...base, action: "prune", reason: "no longer produced by the source", block: { id, body: "" } });
      } else if (flags.force) {
        entries.push({ ...base, action: "prune", reason: "modified, removed by --force", block: { id, body: "" }, backup: true });
        diagnostics.push({ code: "W-OVERWROTE-MODIFIED", severity: "warning", message: `the \`${id}\` block in \`${path}\` had local changes; removed by --force after backup`, path, adapter });
      } else {
        entries.push({ ...base, action: "skip-prune-modified", reason: "block modified locally; now yours" });
        diagnostics.push({ code: "W-PRUNE-MODIFIED", severity: "warning", message: `the \`${id}\` block in \`${path}\` is no longer produced by the source but was modified locally; kept and removed from the manifest`, path, adapter, hint: "delete it yourself, or run with --force" });
      }
      continue;
    }
    const disk = await readDisk(root, path);
    if (!disk.exists) {
      entries.push({ ...base, action: "forget", reason: "already gone" });
      continue;
    }
    if (flags.noPrune) {
      next[path] = entry;
      diagnostics.push({ code: "W-ORPHAN", severity: "warning", message: `\`${path}\` is no longer produced by the source (kept: --no-prune)`, path, adapter });
      if (flags.force) diagnostics.push({ code: "W-FORCE-IGNORED", severity: "warning", message: "--force has no effect together with --no-prune", path });
      continue;
    }
    if (disk.isFile && disk.hash === entry.hash) {
      entries.push({ ...base, action: "prune", reason: "no longer produced by the source" });
    } else if (flags.force && disk.isFile) {
      entries.push({ ...base, action: "prune", reason: "modified, deleted by --force", backup: true });
      diagnostics.push({ code: "W-OVERWROTE-MODIFIED", severity: "warning", message: `\`${path}\` had local changes; deleted by --force after backup`, path, adapter });
    } else {
      entries.push({ ...base, action: "skip-prune-modified", reason: "locally modified; now yours" });
      diagnostics.push({ code: "W-PRUNE-MODIFIED", severity: "warning", message: `\`${path}\` is no longer produced by the source but was modified locally; kept and removed from the manifest`, path, adapter, hint: "delete it yourself, or run with --force" });
    }
  }

  return { entries, diagnostics, errors, files: next, resolved };
}
