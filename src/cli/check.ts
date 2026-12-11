import type { Diagnostic } from "../diagnostics.js";
import { formatDiagnostic } from "../diagnostics.js";
import { checkRepo } from "../engine/check.js";
import type { CheckRepoResult, DriftKind } from "../engine/check.js";
import type { TargetItem } from "../engine/targets.js";
import type { CliIo } from "./main.js";
import { DRIFT, ERROR, mapPool, OK, prepareRun, shown } from "./run-context.js";
import type { Run } from "./run-context.js";

const KINDS: readonly DriftKind[] = ["missing", "modified", "stale", "orphaned", "collision", "diverged"];

/** Repos checked in parallel: planning is read-only, so a small fixed pool is safe. */
const CONCURRENCY = 4;

function statusText(r: CheckRepoResult): string {
  if (r.status === "error") return `error ${r.error?.code ?? "E-INTERNAL"}`;
  if (r.reason === "disabled") return "skipped (disabled)";
  if (r.reason === "not-a-repo") return "skipped (not a git repo)";
  const collisions = r.issues.filter((i) => i.kind === "collision").length;
  if (r.status === "clean" && collisions > 0) return "clean (collisions)";
  return r.manifest === "absent" ? `${r.status} (no manifest)` : r.status;
}

function printRepo(r: CheckRepoResult, cwd: string, quiet: boolean, verbose: boolean, human: (t: string) => void): void {
  human(`${shown(r.path, cwd)}: ${statusText(r)}\n`);
  if (!quiet || r.status !== "clean") {
    for (const i of r.issues) human(`  ${i.kind.padEnd(10)} ${i.path}${i.locallyModified ? " (locally modified)" : ""}\n`);
    if (verbose) for (const f of r.files) if (f.status !== "drift") human(`  ${(f.status === "ok" ? "ok" : "skipped").padEnd(10)} ${f.path}\n`);
  }
  for (const d of r.diagnostics) {
    if (d.severity === "info" && !verbose && d.code !== "I-CHECK-NO-MANIFEST") continue;
    human(`  ${formatDiagnostic(d).replace(/\n/g, "\n  ")}\n`);
  }
  if (r.error) human(`  E: ${r.error.code}: ${r.error.message}\n`);
}

function summaryTable(results: CheckRepoResult[], cwd: string): string {
  const head = ["repo", ...KINDS, "status"];
  const rows = results.map((r) => {
    const counted = r.status !== "error" && r.reason === undefined;
    return [
      shown(r.path, cwd),
      ...KINDS.map((k) => (counted ? String(r.issues.filter((i) => i.kind === k).length) : "-")),
      statusText(r),
    ];
  });
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((row) => (row[i] as string).length)));
  const line = (cells: string[]) =>
    cells
      .map((cell, i) => (i === 0 || i === cells.length - 1 ? cell.padEnd(widths[i] as number) : cell.padStart(widths[i] as number)))
      .join("  ")
      .trimEnd();
  return [line(head), ...rows.map(line)].join("\n");
}

function errorResult(path: string, code: string, message: string, diagnostics: Diagnostic[] = []): CheckRepoResult {
  return { path, status: "error", issues: [], files: [], diagnostics, error: { code, message } };
}

/** `rulecast check` (design §11.2): the plan `sync` would make, classified into drift; writes nothing. */
export async function runCheck(parsed: Run, io: CliIo): Promise<number> {
  const { global: g, options } = parsed;
  const ctx = await prepareRun(parsed, io, { allowNonGit: false, requirePinned: options["require-pinned"] === true });
  if (typeof ctx === "number") return ctx;
  const { cwd, json, human, model, baseSource, items, runWarnings } = ctx;

  const checkOne = async (item: TargetItem): Promise<CheckRepoResult> => {
    const p = await ctx.prepare(item);
    if (p.kind === "fail") return errorResult(item.path, p.code, p.message, p.diagnostics);
    if (p.kind === "disabled") return { path: item.path, status: "clean", reason: "disabled", issues: [], files: [], diagnostics: [], error: null };
    const r = await checkRepo(p.options);
    r.diagnostics = [...p.warnings, ...r.diagnostics];
    return r;
  };
  const results = await mapPool<TargetItem, CheckRepoResult>(items, CONCURRENCY, checkOne, (item, err) => errorResult(item.path, "E-INTERNAL", (err as Error).message));

  // ---- output -------------------------------------------------------------------------------------------------
  for (const r of results) printRepo(r, cwd, g.quiet, g.verbose, human);
  const runDiagnostics: Diagnostic[] = [...runWarnings, ...model.diagnostics];
  for (const d of runDiagnostics) human(`${formatDiagnostic(d)}\n`);
  if (!g.quiet && results.length > 0) human(`\n${summaryTable(results, cwd)}\n`);

  const summary = {
    repos: results.length,
    clean: results.filter((r) => r.status === "clean").length,
    drift: results.filter((r) => r.status === "drift").length,
    error: results.filter((r) => r.status === "error").length,
  };
  const hasWarnings = runDiagnostics.some((d) => d.severity === "warning") || results.some((r) => r.diagnostics.some((d) => d.severity === "warning"));
  const hasCollisions = results.some((r) => r.issues.some((i) => i.kind === "collision"));
  const strictFail = options["strict"] === true && (hasWarnings || hasCollisions);
  const code = summary.error > 0 ? ERROR : summary.drift > 0 || strictFail ? DRIFT : OK;
  if (json) {
    io.stdout(`${JSON.stringify({
      schema: 1,
      ok: code === OK,
      source: { spec: baseSource.spec, resolved: baseSource.resolved },
      repos: results.map((r) => ({
        path: shown(r.path, cwd),
        status: r.status,
        ...(r.reason ? { reason: r.reason } : {}),
        ...(r.manifest ? { manifest: r.manifest } : {}),
        issues: r.issues,
        files: r.files,
        diagnostics: r.diagnostics,
        error: r.error,
      })),
      summary,
      diagnostics: runDiagnostics,
    })}\n`);
  }
  return code;
}
