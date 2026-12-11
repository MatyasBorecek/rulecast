import type { Diagnostic } from "../diagnostics.js";
import { formatDiagnostic } from "../diagnostics.js";
import { countEntries, syncRepo } from "../engine/sync.js";
import type { RepoResult } from "../engine/sync.js";
import type { TargetItem } from "../engine/targets.js";
import type { CliIo } from "./main.js";
import { DRIFT, ERROR, fatal, mapPool, OK, prepareRun, shown } from "./run-context.js";
import type { Run } from "./run-context.js";

export { redactSpec } from "../source/spec.js";

function opLabel(op: string): string {
  const labels: Record<string, string> = {
    create: "+ create ",
    update: "~ update ",
    prune: "- prune  ",
    unchanged: "= same   ",
    forget: "  forget ",
  };
  return labels[op] ?? `! ${op}`;
}

interface RepoReport {
  result: RepoResult;
  /** Text for the summary table's status column. */
  statusText: string;
  skipReason?: "disabled" | "not-a-repo";
}

function statusOf(r: RepoResult, skipReason?: string): string {
  if (r.status === "ok") return "ok";
  if (r.status === "error") return `error ${r.error?.code ?? "E-INTERNAL"}`;
  if (skipReason === "disabled") return "skipped (disabled)";
  if (r.diagnostics.some((d) => d.code === "W-NOT-A-REPO")) return "skipped (not a git repo)";
  return "skipped";
}

function printRepo(rep: RepoReport, cwd: string, dryRun: boolean, quiet: boolean, verbose: boolean, human: (t: string) => void): void {
  const r = rep.result;
  human(`${shown(r.path, cwd)}${dryRun ? " (dry run)" : ""}: ${rep.statusText}\n`);
  if (!quiet || r.status === "error") {
    for (const e of r.entries) {
      if (e.action === "unchanged" && !verbose) continue;
      human(`  ${e.action.startsWith("skip-") ? `! ${e.action}`.padEnd(9) : opLabel(e.action)} ${e.path}\n`);
    }
  }
  for (const d of r.diagnostics) human(`  ${formatDiagnostic(d).replace(/\n/g, "\n  ")}\n`);
  if (r.error) human(`  E: ${r.error.code}: ${r.error.message}\n`);
  const c = r.counts;
  if (!quiet && r.status === "ok") human(`  ${c.created} created, ${c.updated} updated, ${c.unchanged} unchanged, ${c.pruned} pruned, ${c.skipped} skipped\n`);
}

function summaryTable(reports: RepoReport[], cwd: string): string {
  const head = ["repo", "created", "updated", "unchanged", "pruned", "skipped", "warnings", "status"];
  const rows = reports.map((rep) => {
    const r = rep.result;
    const failed = r.status === "error" || (r.status === "skipped" && rep.skipReason === "disabled");
    const n = (v: number) => (failed ? "-" : String(v));
    const warnings = r.diagnostics.filter((d) => d.severity === "warning").length;
    return [shown(r.path, cwd), n(r.counts.created), n(r.counts.updated), n(r.counts.unchanged), n(r.counts.pruned), n(r.counts.skipped), r.status === "error" ? "-" : String(warnings), rep.statusText];
  });
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((row) => (row[i] as string).length)));
  const line = (cells: string[]) =>
    cells
      .map((cell, i) => (i === 0 || i === cells.length - 1 ? cell.padEnd(widths[i] as number) : cell.padStart(widths[i] as number)))
      .join("  ")
      .trimEnd();
  return [line(head), ...rows.map(line)].join("\n");
}

function errorResult(path: string, code: string, message: string, diagnostics: Diagnostic[] = []): RepoResult {
  return { path, status: "error", entries: [], counts: countEntries([]), diagnostics, error: { code, message } };
}

export async function runSync(parsed: Run, io: CliIo): Promise<number> {
  const { global: g, options } = parsed;
  const dryRun = options["dry-run"] === true;
  let concurrency = 1;
  if (options["concurrency"] !== undefined) {
    concurrency = Number(options["concurrency"]);
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) return fatal(io, g.json, "E-USAGE", "--concurrency must be an integer from 1 to 8");
  }
  const ctx = await prepareRun(parsed, io, { allowNonGit: options["allow-non-git"] === true });
  if (typeof ctx === "number") return ctx;
  const { cwd, json, human, model, baseSource, items, runWarnings } = ctx;

  const syncOne = async (item: TargetItem): Promise<RepoReport> => {
    const p = await ctx.prepare(item);
    if (p.kind === "fail") {
      const result = errorResult(item.path, p.code, p.message, p.diagnostics);
      return { result, statusText: statusOf(result) };
    }
    if (p.kind === "disabled") {
      const result: RepoResult = { path: item.path, status: "skipped", entries: [], counts: countEntries([]), diagnostics: [], error: null };
      return { result, statusText: "skipped (disabled)", skipReason: "disabled" };
    }
    const result = await syncRepo({
      ...p.options,
      dryRun,
      flags: {
        noPrune: options["no-prune"] === true || p.prune === false,
        overwriteModified: options["overwrite-modified"] === true,
        force: options["force"] === true,
        rebuildManifest: options["rebuild-manifest"] === true,
      },
    });
    delete result.inspection;
    result.diagnostics = [...p.warnings, ...result.diagnostics];
    return { result, statusText: statusOf(result) };
  };

  const reports = await mapPool<TargetItem, RepoReport>(items, concurrency, syncOne, (item, err) => {
    const result = errorResult(item.path, "E-INTERNAL", (err as Error).message);
    return { result, statusText: statusOf(result) };
  });

  // ---- output -------------------------------------------------------------------------------------------------
  for (const rep of reports) printRepo(rep, cwd, dryRun, g.quiet, g.verbose, human);
  const runDiagnostics: Diagnostic[] = [...runWarnings, ...model.diagnostics];
  for (const d of runDiagnostics) human(`${formatDiagnostic(d)}\n`);
  const results = reports.map((r) => r.result);
  if (!g.quiet && results.length > 0) human(`\n${summaryTable(reports, cwd)}\n`);

  const summary = {
    repos: results.length,
    ok: results.filter((r) => r.status === "ok").length,
    skipped: results.filter((r) => r.status === "skipped").length,
    error: results.filter((r) => r.status === "error").length,
  };
  const hasWarnings = runDiagnostics.some((d) => d.severity === "warning") || results.some((r) => r.diagnostics.some((d) => d.severity === "warning"));
  const strictFail = options["strict"] === true && hasWarnings;
  const failed = summary.error > 0;
  const ok = !failed && !strictFail;
  if (json) {
    io.stdout(`${JSON.stringify({
      schema: 1,
      ok,
      dryRun,
      source: { spec: baseSource.spec, resolved: baseSource.resolved },
      repos: reports.map(({ result: r, skipReason }) => ({
        path: shown(r.path, cwd),
        status: r.status,
        ...(skipReason ? { reason: skipReason } : {}),
        actions: r.entries.filter((e) => e.action !== "forget").map((e) => ({ op: e.action, path: e.path, adapter: e.adapter })),
        counts: r.counts,
        diagnostics: r.diagnostics,
        error: r.error,
      })),
      summary,
      diagnostics: runDiagnostics,
    })}\n`);
  }
  return failed ? ERROR : strictFail ? DRIFT : OK;
}
