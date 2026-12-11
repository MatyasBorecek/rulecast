import { resolve } from "node:path";
import type { AdapterRegistry } from "../adapter.js";
import type { Diagnostic } from "../diagnostics.js";
import { formatDiagnostic } from "../diagnostics.js";
import { countEntries, sourceTreeHash, syncRepo } from "../engine/sync.js";
import type { RepoResult } from "../engine/sync.js";
import { loadSource } from "../source/load.js";
import { SourceLoadError } from "../source/model.js";
import type { SourceModel } from "../source/model.js";
import type { CliIo } from "./main.js";
import type { ParsedCommandLine } from "./options.js";

type Run = Extract<ParsedCommandLine, { kind: "run" }>;

const OK = 0;
const DRIFT = 1;
const ERROR = 2;

/** Redacts userinfo and query strings from a source spec before it is stored or printed (design §7.2). */
export function redactSpec(spec: string): string {
  return spec.replace(/\/\/[^/@\s]*@/, "//").replace(/\?.*$/, "");
}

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

function fatal(io: CliIo, json: boolean, code: string, message: string, hint?: string): number {
  if (json) io.stdout(`${JSON.stringify({ schema: 1, ok: false, error: { code, message, ...(hint ? { hint } : {}) } })}\n`);
  io.stderr(`${code}: ${message}${hint ? `\n  hint: ${hint}` : ""}\n`);
  return ERROR;
}

function printRepo(io: CliIo, r: RepoResult, dryRun: boolean, quiet: boolean, verbose: boolean, human: (t: string) => void): void {
  human(`${r.path}${dryRun ? " (dry run)" : ""}: ${r.status}\n`);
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
  void io;
}

export async function runSync(parsed: Run, io: CliIo): Promise<number> {
  const { global: g, options, positionals } = parsed;
  const json = g.json;
  const cwd = g.cwd ? resolve(io.cwd, g.cwd) : io.cwd;
  const dryRun = options["dry-run"] === true;
  const human = (t: string) => (json ? io.stderr(t) : io.stdout(t));

  const sourceSpec = typeof options["source"] === "string" ? options["source"] : undefined;
  if (!sourceSpec) {
    return fatal(io, json, "E-CONFIG-NO-SOURCE", "no source given", "pass --source <folder>; consumer config files arrive in a later release");
  }
  if (options["mode"] !== undefined && options["mode"] !== "stealth" && options["mode"] !== "commit") {
    return fatal(io, json, "E-USAGE", `--mode must be \`stealth\` or \`commit\`, got \`${String(options["mode"])}\``);
  }
  const mode = options["mode"] as "stealth" | "commit" | undefined;
  let concurrency = 1;
  if (options["concurrency"] !== undefined) {
    concurrency = Number(options["concurrency"]);
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) return fatal(io, json, "E-USAGE", "--concurrency must be an integer from 1 to 8");
  }

  let model: SourceModel;
  try {
    model = await loadSource(resolve(cwd, sourceSpec));
  } catch (err) {
    if (err instanceof SourceLoadError) {
      for (const d of [...err.errors, ...err.warnings]) io.stderr(`${formatDiagnostic(d)}\n`);
      return fatal(io, json, "E-SRC-INVALID", `source \`${sourceSpec}\` has ${err.errors.length} error(s)`);
    }
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return fatal(io, json, "E-SOURCE-MISSING", `source folder \`${sourceSpec}\` does not exist`);
    throw err;
  }

  const registry: AdapterRegistry = io.registry ?? new Map();
  const adapterList = typeof options["adapters"] === "string"
    ? options["adapters"].split(",").map((a) => a.trim()).filter(Boolean)
    : (model.config.adapters ?? ["claude", "cursor"].filter((a) => registry.has(a)));
  if (adapterList.length === 0) return fatal(io, json, "E-CONFIG-NO-ADAPTERS", "no adapters selected", "pass --adapters a,b or set `adapters` in the source config");
  for (const a of adapterList) if (!registry.has(a)) return fatal(io, json, "E-ADAPTER-UNKNOWN", `unknown adapter \`${a}\``);

  const targets = (positionals.length > 0 ? positionals : ["."]).map((t) => resolve(cwd, t));
  const noPrune = options["no-prune"] === true;
  const source = { spec: redactSpec(sourceSpec), kind: "path", resolved: null, treeHash: sourceTreeHash(model) };

  const results: RepoResult[] = new Array<RepoResult>(targets.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= targets.length) return;
      const target = targets[i] as string;
      try {
        results[i] = await syncRepo({
          target, model, registry, adapters: adapterList, source, ...(mode ? { mode } : {}), dryRun,
          flags: { noPrune, overwriteModified: options["overwrite-modified"] === true, force: options["force"] === true, rebuildManifest: options["rebuild-manifest"] === true },
          allowNonGit: options["allow-non-git"] === true,
        });
      } catch (err) {
        results[i] = { path: target, status: "error", entries: [], counts: countEntries([]), diagnostics: [], error: { code: "E-INTERNAL", message: (err as Error).message } };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, worker));

  for (const r of results) printRepo(io, r, dryRun, g.quiet, g.verbose, human);
  const loaderWarnings: Diagnostic[] = model.diagnostics;
  for (const d of loaderWarnings) human(`${formatDiagnostic(d)}\n`);

  const summary = {
    repos: results.length,
    ok: results.filter((r) => r.status === "ok").length,
    skipped: results.filter((r) => r.status === "skipped").length,
    error: results.filter((r) => r.status === "error").length,
  };
  const hasWarnings = loaderWarnings.length > 0 || results.some((r) => r.diagnostics.some((d) => d.severity === "warning"));
  const strictFail = options["strict"] === true && hasWarnings;
  const failed = summary.error > 0;
  const ok = !failed && !strictFail;
  if (json) {
    io.stdout(`${JSON.stringify({
      schema: 1,
      ok,
      dryRun,
      source: { spec: source.spec, resolved: source.resolved },
      repos: results.map((r) => ({
        path: r.path,
        status: r.status,
        actions: r.entries.filter((e) => e.action !== "forget").map((e) => ({ op: e.action, path: e.path, adapter: e.adapter })),
        counts: r.counts,
        diagnostics: r.diagnostics,
        error: r.error,
      })),
      summary,
    })}\n`);
  }
  return failed ? ERROR : strictFail ? DRIFT : OK;
}
