import { access, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { AdapterRegistry } from "../adapter.js";
import { ConfigError, findConfigUpwards, loadConsumerConfig, loadLocalConfig, mergeLayers, userConfigFile } from "../config/consumer.js";
import type { ConsumerConfig, LayerSettings } from "../config/consumer.js";
import type { Diagnostic } from "../diagnostics.js";
import { formatDiagnostic } from "../diagnostics.js";
import { discoverRepo, gitDirOf, TargetError } from "../engine/repo.js";
import { sourceTreeHash } from "../engine/sync.js";
import type { SourceRecord, SyncRepoOptions } from "../engine/sync.js";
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

/**
 * Run-level resolution shared by `sync` and `check`: config layers, source, adapters, targets, and the per-repo
 * effective settings. Both commands see the same repos with the same options; only what they do with them differs.
 */

export type Run = Extract<ParsedCommandLine, { kind: "run" }>;

export const OK = 0;
export const DRIFT = 1;
export const ERROR = 2;

export function fatal(io: CliIo, json: boolean, code: string, message: string, hint?: string, extra: Diagnostic[] = []): number {
  if (json) io.stdout(`${JSON.stringify({ schema: 1, ok: false, error: { code, message, ...(hint ? { hint } : {}) } })}\n`);
  for (const d of extra) io.stderr(`${formatDiagnostic(d)}\n`);
  io.stderr(`${code}: ${message}${hint ? `\n  hint: ${hint}` : ""}\n`);
  return ERROR;
}

/**
 * Repo path as reported in tables and `--json`: relative to the cwd (forward slashes) when that is shorter and stays
 * on the same drive, else absolute. `.` for the cwd itself.
 */
export function shown(path: string, cwd: string): string {
  const rel = relative(cwd, path);
  if (rel === "") return ".";
  if (isAbsolute(rel) || /^[A-Za-z]:/.test(rel) || rel.length >= path.length) return path;
  return rel.split("\\").join("/");
}

const exists = (p: string) => access(p).then(() => true, () => false);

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

/** What one target resolves to before the engine runs. */
export type PreparedRepo =
  | { kind: "fail"; code: string; message: string; diagnostics: Diagnostic[] }
  | { kind: "disabled" }
  | {
      kind: "ready";
      /** Engine options without the command-specific `dryRun` and `flags`. */
      options: Omit<SyncRepoOptions, "dryRun" | "flags">;
      /** Effective `prune` setting (`false` = the repo opted out of pruning). */
      prune: boolean | undefined;
      /** Warnings from overlay/exclude derivation, to prepend to the repo's diagnostics. */
      warnings: Diagnostic[];
    };

export interface RunContext {
  cwd: string;
  json: boolean;
  /** Human output: stdout, or stderr under `--json`. */
  human: (t: string) => void;
  resolved: ResolvedSource;
  model: SourceModel;
  baseSource: SourceRecord;
  items: TargetItem[];
  /** Config warnings and target notes. */
  runWarnings: Diagnostic[];
  prepare: (item: TargetItem) => Promise<PreparedRepo>;
}

export interface PrepareOptions {
  /** `--allow-non-git` (sync only). */
  allowNonGit: boolean;
  /** `--require-pinned` (check only): a floating source is `E-SOURCE-FLOATING`. */
  requirePinned?: boolean;
}

/** Resolves everything up to the per-repo loop. Returns an exit code when the run cannot start. */
export async function prepareRun(parsed: Run, io: CliIo, po: PrepareOptions): Promise<RunContext | number> {
  const { global: g, options, positionals } = parsed;
  const json = g.json;
  const cwd = g.cwd ? resolve(io.cwd, g.cwd) : io.cwd;
  const offline = options["offline"] === true;
  const human = (t: string) => (json ? io.stderr(t) : io.stdout(t));

  if (options["mode"] !== undefined && options["mode"] !== "stealth" && options["mode"] !== "commit") {
    return fatal(io, json, "E-USAGE", `--mode must be \`stealth\` or \`commit\`, got \`${String(options["mode"])}\``);
  }
  const cliMode = options["mode"] as "stealth" | "commit" | undefined;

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
  if (po.requirePinned && !resolved.pinned) {
    return fatal(
      io,
      json,
      "E-SOURCE-FLOATING",
      `source \`${resolved.spec}\` is not pinned (resolved to ${resolved.resolved})`,
      "pin a full git commit sha or tag (`#v1.2.0`), or an exact npm version (`@1.2.0`)",
    );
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
  const runEff = mergeLayers([cliLayer, consumerLayer, userLayer, sourceLayer, builtIn]);
  if ((runEff.adapters ?? []).length === 0) return fatal(io, json, "E-CONFIG-NO-ADAPTERS", "no adapters selected", "pass --adapters a,b or set `adapters` in the config or the source config");
  for (const a of runEff.adapters ?? []) if (!registry.has(a)) return fatal(io, json, "E-ADAPTER-UNKNOWN", `unknown adapter \`${a}\``);

  // ---- targets ------------------------------------------------------------------------------------------------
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
      allowNonGit: po.allowNonGit,
      sourceRoot: sourceRealRoot,
      configEntries,
      ...(useWorkspace ? { workspace: useWorkspace } : {}),
    });
  } catch (err) {
    return fatal(io, json, "E-TARGET-EXPAND", `cannot expand targets: ${(err as Error).message}`);
  }
  for (const n of collected.notes) runWarnings.push({ code: n.code, severity: n.severity, message: n.message });
  if (collected.items.length === 0) runWarnings.push({ code: "W-NO-TARGETS", severity: "warning", message: "no target repositories" });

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

  const prepare = async (item: TargetItem): Promise<PreparedRepo> => {
    const target = item.path;
    const fail = (code: string, message: string, diagnostics: Diagnostic[] = []): PreparedRepo => ({ kind: "fail", code, message, diagnostics });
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
    if (eff.disabled) return { kind: "disabled" };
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
    return {
      kind: "ready",
      prune: eff.prune,
      warnings: derived.warnings,
      options: {
        target,
        model: derived.model,
        registry,
        adapters,
        source,
        ...(eff.mode ? { mode: eff.mode } : {}),
        allowNonGit: po.allowNonGit || eff.allowNonGit === true,
        ...(eff.seedExclude !== undefined ? { seedExclude: eff.seedExclude } : {}),
        ...(eff.namespace ? { namespace: eff.namespace } : {}),
        ...(eff.onUnsupported ? { onUnsupported: eff.onUnsupported } : {}),
        adapterOptions: eff.adapterOptions,
      },
    };
  };

  return { cwd, json, human, resolved, model, baseSource, items: collected.items, runWarnings, prepare };
}

/** Runs `fn` over `items` with at most `concurrency` in flight, keeping the input order in the result. */
export async function mapPool<T, R>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<R>, onThrow: (item: T, err: unknown) => R): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      const item = items[i] as T;
      try {
        out[i] = await fn(item);
      } catch (err) {
        out[i] = onThrow(item, err);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return out;
}
