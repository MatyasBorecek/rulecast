import { lstat, readFile } from "node:fs/promises";
import type { PlannedFile } from "../adapter.js";
import type { Diagnostic } from "../diagnostics.js";
import { hashBytes, textToBytes } from "./hash.js";
import type { ManifestEntry } from "./manifest.js";
import { absolute } from "./paths.js";
import type { PlanEntry } from "./plan.js";
import type { Inspection, RepoResult, SyncRepoOptions } from "./sync.js";
import { syncRepo } from "./sync.js";

/** Drift kinds (design §11.2). Stable identifiers: they appear in `check --json`. */
export type DriftKind = "missing" | "modified" | "stale" | "orphaned" | "collision" | "diverged";

export interface DriftIssue {
  kind: DriftKind;
  path: string;
  adapter: string;
  /** `orphaned` only: the file was edited, so `sync` would keep it instead of pruning it. */
  locallyModified?: true;
}

export interface CheckedFile {
  path: string;
  adapter: string;
  status: "ok" | "drift" | "skipped";
  kind?: DriftKind;
}

export interface CheckRepoResult {
  path: string;
  status: "clean" | "drift" | "error";
  /** Absent on an error that happened before the manifest was read, and on a skipped repo. */
  manifest?: "present" | "absent";
  /** Why a repo was not inspected (`not-a-repo`); set by the caller for `disabled`. */
  reason?: string;
  issues: DriftIssue[];
  files: CheckedFile[];
  diagnostics: Diagnostic[];
  error: { code: string; message: string } | null;
}

/** On-disk facts about a path that `classifyPlan` needs for `skip-collision` entries when there is no manifest. */
export type DiskMatch = "absent" | "identical" | "different";

/** Sync's own reporting of the states that `check` reports as drift: dropped so each finding appears once. */
const DRIFT_DIAGNOSTICS = new Set(["W-MODIFIED-SKIPPED", "W-PRUNE-MODIFIED", "W-COLLISION"]);

/**
 * Maps plan entries to drift (design §11.2). Pure: `disk` holds the compare result for every `skip-collision` path,
 * `recorded` the manifest entries on record. Entries that `sync` would leave alone on purpose (user-owned seeds,
 * shadowing seeds, damaged or removed block markers) are `skipped`, never drift; `forget` entries are not listed.
 */
export function classifyPlan(
  entries: readonly PlanEntry[],
  manifest: "present" | "absent",
  recorded: Readonly<Record<string, ManifestEntry>>,
  disk: ReadonlyMap<string, DiskMatch>,
): { issues: DriftIssue[]; files: CheckedFile[] } {
  const issues: DriftIssue[] = [];
  const files: CheckedFile[] = [];
  const drift = (e: PlanEntry, kind: DriftKind, extra: Partial<DriftIssue> = {}) => {
    issues.push({ kind, path: e.path, adapter: e.adapter, ...extra });
    // A collision is listed but is not drift (design §11.2): the file is one `sync` leaves alone.
    files.push({ path: e.path, adapter: e.adapter, status: kind === "collision" ? "skipped" : "drift", kind });
  };
  const ok = (e: PlanEntry) => files.push({ path: e.path, adapter: e.adapter, status: "ok" });
  const skipped = (e: PlanEntry) => files.push({ path: e.path, adapter: e.adapter, status: "skipped" });

  for (const e of entries) {
    switch (e.action) {
      case "unchanged":
        ok(e);
        break;
      case "create":
        drift(e, "missing");
        break;
      case "update":
        drift(e, "stale");
        break;
      case "prune":
        drift(e, "orphaned");
        break;
      case "skip-prune-modified":
        drift(e, "orphaned", { locallyModified: true });
        break;
      case "skip-modified":
        // A managed file or a tracked block edited by hand; an untracked block with the same id is someone else's.
        if (recorded[e.path] !== undefined) drift(e, "modified");
        else drift(e, manifest === "present" ? "collision" : "diverged");
        break;
      case "skip-collision": {
        if (manifest === "present") {
          drift(e, "collision");
          break;
        }
        const d = disk.get(e.path) ?? "different";
        if (d === "identical") ok(e);
        else if (d === "absent") drift(e, "missing");
        else drift(e, "diverged");
        break;
      }
      case "skip-exists":
      case "skip-shadow":
      case "skip-block":
        skipped(e);
        break;
      case "forget":
        break;
    }
  }
  return { issues, files };
}

async function diskMatch(root: string, f: PlannedFile | undefined, rel: string): Promise<DiskMatch> {
  const abs = absolute(root, rel);
  const st = await lstat(abs).catch(() => undefined);
  if (!st) return "absent";
  if (!st.isFile() || !f || f.block !== undefined) return "different";
  const want = hashBytes(rel, typeof f.content === "string" ? textToBytes(f.content) : f.content);
  return hashBytes(rel, await readFile(abs)) === want ? "identical" : "different";
}

/** Status of a classified repo: `collision` alone is informational and keeps it clean (design §11.2). */
export function repoStatus(issues: readonly DriftIssue[]): "clean" | "drift" {
  return issues.some((i) => i.kind !== "collision") ? "drift" : "clean";
}

/** Turns a dry-run sync result into a check result. */
export async function classifyResult(r: RepoResult): Promise<CheckRepoResult> {
  const diagnostics = r.diagnostics.filter((d) => !DRIFT_DIAGNOSTICS.has(d.code));
  if (r.status === "error") {
    return { path: r.path, status: "error", issues: [], files: [], diagnostics, error: r.error };
  }
  const ins: Inspection | undefined = r.inspection;
  if (r.status === "skipped" || !ins) {
    return { path: r.path, status: "clean", reason: "not-a-repo", issues: [], files: [], diagnostics, error: null };
  }
  const disk = new Map<string, DiskMatch>();
  if (ins.manifest === "absent") {
    for (const e of r.entries) if (e.action === "skip-collision") disk.set(e.path, await diskMatch(ins.root, ins.planned.get(e.path), e.path));
  }
  const { issues, files } = classifyPlan(r.entries, ins.manifest, ins.recorded, disk);
  if (ins.manifest === "absent") {
    diagnostics.push({
      code: "I-CHECK-NO-MANIFEST",
      severity: "info",
      message: "no manifest found (never synced here, or the state was lost): orphaned files cannot be detected",
      hint: "run `rulecast sync` to record the state",
    });
  }
  return { path: r.path, status: repoStatus(issues), manifest: ins.manifest, issues, files, diagnostics, error: null };
}

/**
 * `check` for one repo: the same discovery, manifest selection and plan as `sync --dry-run`, then classification.
 * Writes nothing: no lock, no temp-file cleanup, no manifest, no exclude, no backup.
 */
export async function checkRepo(opts: Omit<SyncRepoOptions, "dryRun" | "flags" | "lock" | "afterWrite">): Promise<CheckRepoResult> {
  const r = await syncRepo({ ...opts, dryRun: true, flags: { noPrune: false, overwriteModified: false, force: false, rebuildManifest: false } });
  return classifyResult(r);
}
