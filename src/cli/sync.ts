import { access, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { AdapterRegistry } from "../adapter.js";
import { ConfigError, CONSUMER_CONFIG_FILE, findConfigUpwards, loadConsumerConfig, loadLocalConfig, mergeLayers, userConfigFile } from "../config/consumer.js";
import type { ConsumerConfig, LayerSettings } from "../config/consumer.js";
import type { Diagnostic } from "../diagnostics.js";
import { formatDiagnostic } from "../diagnostics.js";
import { discoverRepo, gitDirOf, TargetError } from "../engine/repo.js";
import { countEntries, sourceTreeHash, syncRepo } from "../engine/sync.js";
import type { RepoResult, SourceRecord } from "../engine/sync.js";
import { collectTargets } from "../engine/targets.js";
import type { TargetItem } from "../engine/targets.js";
import { loadSource } from "../source/load.js";
import { SourceLoadError } from "../source/model.js";
import type { SourceModel } from "../source/model.js";
import { deriveModel } from "../source/overlay.js";
import { ResolveError, resolveSource } from "../source/resolve.js";
import type { ResolvedSource } from "../source/resolve.js";
import { parseSourceString, SpecError } from "../source/spec.js";
import type { SourceSpec } from "../source/spec.js";
import type { CliIo } from "./main.js";
import type { ParsedCommandLine } from "./options.js";

export { redactSpec } from "../source/spec.js";

type Run = Extract<ParsedCommandLine, { kind: "run" }>;

const OK = 0;
const DRIFT = 1;
const ERROR = 2;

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

function fatal(io: CliIo, json: boolean, code: string, message: string, hint?: string, extra: Diagnostic[] = []): number {
  if (json) io.stdout(`${JSON.stringify({ schema: 1, ok: false, error: { code, message, ...(hint ? { hint } : {}) } })}\n`);
  for (const d of extra) io.stderr(`${formatDiagnostic(d)}\n`);
  io.stderr(`${code}: ${message}${hint ? `\n  hint: ${hint}` : ""}\n`);
  return ERROR;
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

function printRepo(rep: RepoReport, dryRun: boolean, quiet: boolean, verbose: boolean, human: (t: string) => void): void {
  const r = rep.result;
  human(`${r.path}${dryRun ? " (dry run)" : ""}: ${rep.statusText}\n`);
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

/** Repo path for the summary table: relative to the cwd when that is shorter and stays on the same drive. */
function shown(path: string, cwd: string): string {
  const rel = relative(cwd, path);
  if (rel === "") return ".";
  if (isAbsolute(rel) || /^[A-Za-z]:/.test(rel) || rel.length >= path.length) return path;
  return rel.split("\\").join("/");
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

const exists = (p: string) => access(p).then(() => true, () => false);

function errorResult(path: string, code: string, message: string, diagnostics: Diagnostic[] = []): RepoResult {
  return { path, status: "error", entries: [], counts: countEntries([]), diagnostics, error: { code, message } };
}

/** The overlay as recorded in a manifest: relative to the repo when that stays on its drive, else just the folder name. */
function overlaySpec(overlayPath: string, repoRoot: string): string {
  const rel = relative(repoRoot, overlayPath);
  if (rel === "" || isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) return basename(overlayPath);
  return rel.split("\\").join("/");
}

async function findConsumerFile(cwd: string, explicit: string | undefined, hasExplicitTargets: boolean): Promise<{ file?: string; missing?: string }> {
  if (explicit) {
    const file = resolve(cwd, explicit);
    return (await exists(file)) ? { file } : { missing: file };
  }
  const found = await findConfigUpwards(cwd, async (p) => (await exists(p)) && !(await exists(join(dirname(p), "rulecast.source.json"))));
  if (found) return { file: found };
  if (!hasExplicitTargets) {
    const gitDir = await gitDirOf(cwd);
    if (gitDir) {
      const p = join(gitDir, "rulecast", "config.json");
      if (await exists(p)) return { file: p };
    }
  }
  return {};
}

export async function runSync(parsed: Run, io: CliIo): Promise<number> {
  const { global: g, options, positionals } = parsed;
  const json = g.json;
  const cwd = g.cwd ? resolve(io.cwd, g.cwd) : io.cwd;
  const dryRun = options["dry-run"] === true;
  const offline = options["offline"] === true;
  const human = (t: string) => (json ? io.stderr(t) : io.stdout(t));

  if (options["mode"] !== undefined && options["mode"] !== "stealth" && options["mode"] !== "commit") {
    return fatal(io, json, "E-USAGE", `--mode must be \`stealth\` or \`commit\`, got \`${String(options["mode"])}\``);
  }
  const cliMode = options["mode"] as "stealth" | "commit" | undefined;
  let concurrency = 1;
  if (options["concurrency"] !== undefined) {
    concurrency = Number(options["concurrency"]);
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) return fatal(io, json, "E-USAGE", "--concurrency must be an integer from 1 to 8");
  }

  // ---- config layers ------------------------------------------------------------------------------------------
  let consumer: (ConsumerConfig & { warnings: Diagnostic[] }) | undefined;
  let userCfg: (ConsumerConfig & { warnings: Diagnostic[] }) | undefined;
  const runWarnings: Diagnostic[] = [];
  try {
    const explicit = typeof g.config === "string" ? g.config : undefined;
    const located = await findConsumerFile(cwd, explicit, positionals.length > 0);
    if (located.missing) return fatal(io, json, "E-CONFIG-READ", `config file \`${located.missing}\` does not exist`);
    if (located.file) consumer = await loadConsumerConfig(located.file);
    const userFile = userConfigFile(io.env);
    if (userFile && (await exists(userFile))) userCfg = await loadConsumerConfig(userFile, true);
  } catch (err) {
    if (err instanceof ConfigError) {
      const first = err.diagnostics.find((d) => d.severity === "error");
      return fatal(io, json, first?.code ?? "E-CONFIG-BAD-VALUE", `invalid config (${err.diagnostics.filter((d) => d.severity === "error").length} error(s))`, undefined, err.diagnostics);
    }
    throw err;
  }
  for (const c of [consumer, userCfg]) for (const w of c?.warnings ?? []) runWarnings.push(w);

  // ---- source -------------------------------------------------------------------------------------------------
  let spec: SourceSpec | undefined;
  try {
    if (typeof options["source"] === "string") spec = parseSourceString(options["source"], cwd);
    else spec = consumer?.source ?? userCfg?.source;
  } catch (err) {
    if (err instanceof SpecError) return fatal(io, json, err.code, err.message, err.hint);
    throw err;
  }
  if (!spec) {
    return fatal(io, json, "E-CONFIG-NO-SOURCE", "no source configured", "run `rulecast init` or pass `--source <spec>`");
  }
  let resolved: ResolvedSource;
  try {
    resolved = await resolveSource(spec, { offline, env: io.env });
  } catch (err) {
    if (err instanceof ResolveError) return fatal(io, json, err.code, err.message, err.hint);
    throw err;
  }
  let model: SourceModel;
  try {
    model = await loadSource(resolved.root);
  } catch (err) {
    if (err instanceof SourceLoadError) {
      for (const d of [...err.errors, ...err.warnings]) io.stderr(`${formatDiagnostic(d)}\n`);
      return fatal(io, json, "E-SRC-INVALID", `source \`${resolved.spec}\` has ${err.errors.length} error(s)`);
    }
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return fatal(io, json, "E-SOURCE-MISSING", `source folder \`${resolved.spec}\` does not exist`);
    throw err;
  }
  const sourceRealRoot = await realpath(resolved.root).catch(() => resolve(resolved.root));
  const baseSource: SourceRecord = { spec: resolved.spec, kind: resolved.kind, resolved: resolved.resolved, treeHash: sourceTreeHash(model) };

  // ---- adapters (run level) -----------------------------------------------------------------------------------
  const registry: AdapterRegistry = io.registry ?? new Map();
  const cliLayer: LayerSettings = {
    ...(typeof options["adapters"] === "string" ? { adapters: options["adapters"].split(",").map((a) => a.trim()).filter(Boolean) } : {}),
    ...(cliMode ? { mode: cliMode } : {}),
  };
  const consumerLayer: LayerSettings = consumer?.settings ?? {};
  const userLayer: LayerSettings = userCfg ? { ...(userCfg.settings.adapters ? { adapters: userCfg.settings.adapters } : {}), ...(userCfg.settings.adapterOptions ? { adapterOptions: userCfg.settings.adapterOptions } : {}), ...(userCfg.settings.mode ? { mode: userCfg.settings.mode } : {}), ...(userCfg.settings.onUnsupported ? { onUnsupported: userCfg.settings.onUnsupported } : {}) } : {};
  const sourceLayer: LayerSettings = {
    ...(model.config.adapters ? { adapters: model.config.adapters } : {}),
    ...(model.config.namespace ? { namespace: model.config.namespace } : {}),
    ...(model.config.onUnsupported ? { onUnsupported: model.config.onUnsupported } : {}),
  };
  const builtIn: LayerSettings = { adapters: ["claude", "cursor"].filter((a) => registry.has(a)) };
  const runLayers = [cliLayer, consumerLayer, userLayer, sourceLayer, builtIn];
  const runEff = mergeLayers(runLayers);
  if ((runEff.adapters ?? []).length === 0) return fatal(io, json, "E-CONFIG-NO-ADAPTERS", "no adapters selected", "pass --adapters a,b or set `adapters` in the config or the source config");
  for (const a of runEff.adapters ?? []) if (!registry.has(a)) return fatal(io, json, "E-ADAPTER-UNKNOWN", `unknown adapter \`${a}\``);

  // ---- targets ------------------------------------------------------------------------------------------------
  const cliAllowNonGit = options["allow-non-git"] === true;
  const configEntries = (consumer?.targets ?? []).map((t) => ({ path: t.path, settings: t.settings }));
  const entries = positionals.length > 0
    ? positionals.map((p) => ({ path: resolve(cwd, p), settings: {} as LayerSettings }))
    : consumer && (consumer.targets.length > 0 || consumer.workspace)
      ? configEntries
      : [{ path: cwd, settings: {} as LayerSettings }];
  const useWorkspace = positionals.length === 0 && consumer?.workspace;
  let collected;
  try {
    collected = await collectTargets({
      entries,
      cwd,
      allowNonGit: cliAllowNonGit,
      sourceRoot: sourceRealRoot,
      configEntries,
      ...(useWorkspace ? { workspace: useWorkspace } : {}),
    });
  } catch (err) {
    return fatal(io, json, "E-TARGET-EXPAND", `cannot expand targets: ${(err as Error).message}`);
  }
  const items = collected.items;
  for (const n of collected.notes) {
    runWarnings.push({ code: n.code, severity: n.severity, message: n.message });
  }
  if (items.length === 0) {
    runWarnings.push({ code: "W-NO-TARGETS", severity: "warning", message: "no target repositories" });
  }

  // ---- per repo -----------------------------------------------------------------------------------------------
  const overlayCache = new Map<string, Promise<SourceModel>>();
  const loadOverlay = (path: string): Promise<SourceModel> => {
    let p = overlayCache.get(path);
    if (!p) {
      p = loadSource(path);
      overlayCache.set(path, p);
    }
    return p;
  };

  const syncOne = async (item: TargetItem): Promise<RepoReport> => {
    const target = item.path;
    const fail = (code: string, message: string, diagnostics: Diagnostic[] = []): RepoReport => {
      const result = errorResult(target, code, message, diagnostics);
      return { result, statusText: statusOf(result) };
    };
    if (item.error) return fail(item.error.code, item.error.message);
    let repoRoot = target;
    let local: LayerSettings | undefined;
    try {
      const repo = await discoverRepo(target);
      repoRoot = repo.root;
      if (repo.isGit && repo.gitDir) local = await loadLocalConfig(repo.gitDir);
    } catch (err) {
      if (err instanceof TargetError) return fail(err.code, err.message);
      if (err instanceof ConfigError) return fail(err.diagnostics[0]?.code ?? "E-CONFIG-BAD-VALUE", err.message, err.diagnostics);
      throw err;
    }
    const eff = mergeLayers([cliLayer, ...(local ? [local] : []), item.settings, consumerLayer, userLayer, sourceLayer, builtIn]);
    if (eff.disabled) {
      const result: RepoResult = { path: target, status: "skipped", entries: [], counts: countEntries([]), diagnostics: [], error: null };
      return { result, statusText: "skipped (disabled)", skipReason: "disabled" };
    }
    const adapters = eff.adapters ?? [];
    if (adapters.length === 0) return fail("E-CONFIG-NO-ADAPTERS", "no adapters selected for this repository");
    for (const a of adapters) if (!registry.has(a)) return fail("E-ADAPTER-UNKNOWN", `unknown adapter \`${a}\``);

    let overlayModel: SourceModel | undefined;
    if (eff.extraSource) {
      try {
        overlayModel = await loadOverlay(eff.extraSource);
      } catch (err) {
        if (err instanceof SourceLoadError) return fail("E-SRC-INVALID", `extraSource \`${eff.extraSource}\` has ${err.errors.length} error(s)`, [...err.errors, ...err.warnings]);
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") return fail("E-SOURCE-MISSING", `extraSource folder \`${eff.extraSource}\` does not exist`);
        throw err;
      }
    }
    const derived = deriveModel(model, overlayModel, eff.exclude, "config");
    const source: SourceRecord = derived.model === model
      ? baseSource
      : {
          ...baseSource,
          treeHash: sourceTreeHash(derived.model),
          ...(overlayModel && eff.extraSource ? { overlay: { spec: overlaySpec(eff.extraSource, repoRoot), treeHash: sourceTreeHash(overlayModel) } } : {}),
        };
    const result = await syncRepo({
      target,
      model: derived.model,
      registry,
      adapters,
      source,
      ...(eff.mode ? { mode: eff.mode } : {}),
      dryRun,
      flags: {
        noPrune: options["no-prune"] === true || eff.prune === false,
        overwriteModified: options["overwrite-modified"] === true,
        force: options["force"] === true,
        rebuildManifest: options["rebuild-manifest"] === true,
      },
      allowNonGit: cliAllowNonGit || eff.allowNonGit,
      ...(eff.seedExclude !== undefined ? { seedExclude: eff.seedExclude } : {}),
      ...(eff.namespace ? { namespace: eff.namespace } : {}),
      ...(eff.onUnsupported ? { onUnsupported: eff.onUnsupported } : {}),
      adapterOptions: eff.adapterOptions,
    });
    result.diagnostics = [...derived.warnings, ...result.diagnostics];
    return { result, statusText: statusOf(result) };
  };

  const reports: RepoReport[] = new Array<RepoReport>(items.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      const item = items[i] as TargetItem;
      try {
        reports[i] = await syncOne(item);
      } catch (err) {
        const result = errorResult(item.path, "E-INTERNAL", (err as Error).message);
        reports[i] = { result, statusText: statusOf(result) };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));

  // ---- output -------------------------------------------------------------------------------------------------
  for (const rep of reports) printRepo(rep, dryRun, g.quiet, g.verbose, human);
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
        path: r.path,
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
  void CONSUMER_CONFIG_FILE;
  return failed ? ERROR : strictFail ? DRIFT : OK;
}
