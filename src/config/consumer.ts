import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { Diagnostic } from "../diagnostics.js";
import { didYouMean } from "../source/config.js";
import { ON_UNSUPPORTED_VALUES } from "../source/model.js";
import type { OnUnsupported } from "../source/model.js";
import { parseOverlayPath, parseSourceObject, parseSourceString, SpecError } from "../source/spec.js";
import type { SourceSpec } from "../source/spec.js";

export const CONSUMER_CONFIG_FILE = "rulecast.config.json";

export type SelectorKind = "rules" | "skills" | "agents";
export interface Selector {
  kind: SelectorKind;
  glob: string;
  /** The text as written, for messages. */
  text: string;
}

/** The settings one layer can contribute. `undefined` = not specified in that layer. */
export interface LayerSettings {
  adapters?: string[];
  /** Per-adapter options; deep-merged across layers. */
  adapterOptions?: Record<string, Record<string, unknown>>;
  mode?: "stealth" | "commit";
  namespace?: string;
  onUnsupported?: OnUnsupported;
  seedExclude?: boolean;
  prune?: boolean;
  exclude?: Selector[];
  /** Absolute folder of the overlay source. */
  extraSource?: string;
  disabled?: boolean;
  allowNonGit?: boolean;
}

export interface TargetEntry {
  /** Absolute path or glob, resolved against the config file's folder. */
  path: string;
  settings: LayerSettings;
}

export interface WorkspaceSpec {
  root: string;
  discover?: string;
  ignore: string[];
}

export interface ConsumerConfig {
  file: string;
  dir: string;
  source?: SourceSpec;
  settings: LayerSettings;
  targets: TargetEntry[];
  workspace?: WorkspaceSpec;
}

/** A config problem; the run stops with exit 2 before any repository is touched. */
export class ConfigError extends Error {
  readonly diagnostics: Diagnostic[];
  constructor(diagnostics: Diagnostic[]) {
    super(diagnostics[0]?.message ?? "invalid config");
    this.name = "ConfigError";
    this.diagnostics = diagnostics;
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const TOP_KEYS = ["$schema", "schema", "source", "adapters", "mode", "namespace", "onUnsupported", "seed", "prune", "targets", "workspace"];
const TARGET_KEYS = ["path", "adapters", "mode", "exclude", "extraSource", "disabled", "allowNonGit"];
const LOCAL_KEYS = ["$schema", "disabled", "adapters", "mode", "exclude"];
const WORKSPACE_KEYS = ["root", "discover", "ignore"];
/** Keys honoured in the per-user defaults file; the rest are ignored with a warning. */
const USER_KEYS = ["$schema", "schema", "source", "adapters", "mode", "onUnsupported"];

class Collector {
  readonly errors: Diagnostic[] = [];
  readonly warnings: Diagnostic[] = [];
  constructor(readonly origin: string) {}
  error(code: string, message: string, hint?: string): void {
    this.errors.push({ code, severity: "error", message, origin: this.origin, ...(hint ? { hint } : {}) });
  }
  warn(code: string, message: string, hint?: string): void {
    this.warnings.push({ code, severity: "warning", message, origin: this.origin, ...(hint ? { hint } : {}) });
  }
  bad(key: string, message: string, hint?: string): void {
    this.error("E-CONFIG-BAD-VALUE", `\`${key}\`: ${message}`, hint);
  }
  checkKeys(obj: Record<string, unknown>, allowed: readonly string[], where = ""): void {
    for (const key of Object.keys(obj)) {
      if (allowed.includes(key)) continue;
      const guess = didYouMean(key, allowed);
      this.error("E-CONFIG-UNKNOWN-KEY", `unknown key \`${where}${key}\``, guess ? `did you mean \`${guess}\`?` : `allowed keys: ${allowed.join(", ")}`);
    }
  }
  done(): void {
    if (this.errors.length > 0) throw new ConfigError([...this.errors, ...this.warnings]);
  }
}

function parseAdapters(c: Collector, v: unknown, key: string, out: LayerSettings): void {
  if (Array.isArray(v)) {
    if (!v.every((x) => typeof x === "string" && x !== "")) return c.bad(key, "must be a list of adapter ids or an object of id → options");
    out.adapters = [...new Set(v as string[])];
    return;
  }
  if (isObj(v)) {
    const ids: string[] = [];
    const options: Record<string, Record<string, unknown>> = {};
    for (const [id, o] of Object.entries(v)) {
      if (o === true || o === null || (isObj(o) && Object.keys(o).length === 0)) {
        ids.push(id);
      } else if (isObj(o)) {
        ids.push(id);
        options[id] = o;
      } else if (o === false) {
        continue; // `{"cursor": false}` disables an adapter in this layer
      } else {
        return c.bad(`${key}.${id}`, "must be an options object (or true/false)");
      }
    }
    out.adapters = ids;
    if (Object.keys(options).length > 0) out.adapterOptions = options;
    return;
  }
  c.bad(key, "must be a list of adapter ids or an object of id → options");
}

function parseMode(c: Collector, v: unknown, key: string, out: LayerSettings): void {
  if (v === "stealth" || v === "commit") out.mode = v;
  else c.bad(key, "must be `stealth` or `commit`");
}

function parseSelectors(c: Collector, v: unknown, key: string): Selector[] | undefined {
  if (!Array.isArray(v)) {
    c.bad(key, "must be a list of `rules:<glob>`, `skills:<glob>` or `agents:<glob>`");
    return undefined;
  }
  const out: Selector[] = [];
  for (const item of v) {
    const m = typeof item === "string" ? /^(rules|skills|agents):(.+)$/.exec(item) : null;
    if (!m) {
      c.bad(key, `\`${String(item)}\` needs a type prefix`, "write `rules:<glob>`, `skills:<glob>` or `agents:<glob>`");
      continue;
    }
    out.push({ kind: m[1] as SelectorKind, glob: m[2] as string, text: item as string });
  }
  return out;
}

function parseExtraSource(c: Collector, v: unknown, baseDir: string, key: string, out: LayerSettings): void {
  if (typeof v !== "string" || v === "") return c.bad(key, "must be a folder path");
  try {
    out.extraSource = parseOverlayPath(v, baseDir);
  } catch (err) {
    if (err instanceof SpecError) c.error(err.code, err.message, err.hint);
    else throw err;
  }
}

function parseSource(c: Collector, v: unknown, baseDir: string): SourceSpec | undefined {
  try {
    if (typeof v === "string") return parseSourceString(v, baseDir);
    if (isObj(v)) {
      c.checkKeys(v, ["path", "git", "ref", "npm", "version"], "source.");
      return parseSourceObject(v, baseDir);
    }
    c.bad("source", "must be a string or an object");
  } catch (err) {
    if (err instanceof SpecError) c.error(err.code, err.message, err.hint);
    else throw err;
  }
  return undefined;
}

async function readJson(file: string, c: Collector): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    c.error("E-CONFIG-READ", `cannot read config: ${code ?? (err as Error).message}`);
    c.done();
    throw err;
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  try {
    return JSON.parse(text);
  } catch (err) {
    c.error("E-CONFIG-BAD-JSON", `invalid JSON: ${(err as Error).message}`);
    c.done();
    throw err;
  }
}

/**
 * Parses a consumer config file (`rulecast.config.json`), or with `userLevel` the per-user defaults file
 * (only `source`, `adapters`, `mode`, `onUnsupported` count; other keys warn).
 */
export async function loadConsumerConfig(file: string, userLevel = false): Promise<ConsumerConfig & { warnings: Diagnostic[] }> {
  const abs = resolve(file);
  const dir = dirname(abs);
  const c = new Collector(abs);
  const raw = await readJson(abs, c);
  if (!isObj(raw)) {
    c.error("E-CONFIG-BAD-VALUE", "the config must be a JSON object");
    c.done();
  }
  const obj = raw as Record<string, unknown>;
  if (userLevel) {
    for (const k of Object.keys(obj)) {
      if (!USER_KEYS.includes(k) && TOP_KEYS.includes(k)) c.warn("W-CONFIG-IGNORED-KEY", `\`${k}\` is not honoured in the user defaults file`, `allowed there: ${USER_KEYS.join(", ")}`);
    }
    c.checkKeys(obj, TOP_KEYS);
  } else {
    c.checkKeys(obj, TOP_KEYS);
  }
  const cfg: ConsumerConfig = { file: abs, dir, settings: {}, targets: [] };
  const honour = (k: string) => !userLevel || USER_KEYS.includes(k);

  if (obj["schema"] !== undefined && obj["schema"] !== 1) c.bad("schema", `unsupported value ${JSON.stringify(obj["schema"])} (this rulecast understands schema 1)`);
  if (obj["source"] !== undefined && honour("source")) {
    const s = parseSource(c, obj["source"], dir);
    if (s) cfg.source = s;
  }
  if (obj["adapters"] !== undefined && honour("adapters")) parseAdapters(c, obj["adapters"], "adapters", cfg.settings);
  if (obj["mode"] !== undefined && honour("mode")) parseMode(c, obj["mode"], "mode", cfg.settings);
  if (obj["namespace"] !== undefined && honour("namespace")) {
    const v = obj["namespace"];
    if (typeof v === "string" && /^[a-z0-9-]+$/.test(v)) cfg.settings.namespace = v;
    else c.bad("namespace", "must match [a-z0-9-]+");
  }
  if (obj["onUnsupported"] !== undefined && honour("onUnsupported")) {
    const v = obj["onUnsupported"];
    if (typeof v === "string" && (ON_UNSUPPORTED_VALUES as readonly string[]).includes(v)) cfg.settings.onUnsupported = v as OnUnsupported;
    else c.bad("onUnsupported", `must be one of ${ON_UNSUPPORTED_VALUES.join(", ")}`);
  }
  if (obj["prune"] !== undefined && honour("prune")) {
    if (typeof obj["prune"] === "boolean") cfg.settings.prune = obj["prune"];
    else c.bad("prune", "must be true or false");
  }
  if (obj["seed"] !== undefined && honour("seed")) {
    const s = obj["seed"];
    if (!isObj(s)) c.bad("seed", "must be an object");
    else {
      c.checkKeys(s, ["exclude"], "seed.");
      if (s["exclude"] !== undefined) {
        if (typeof s["exclude"] === "boolean") cfg.settings.seedExclude = s["exclude"];
        else c.bad("seed.exclude", "must be true or false");
      }
    }
  }
  if (obj["targets"] !== undefined && honour("targets")) {
    if (!Array.isArray(obj["targets"])) c.bad("targets", "must be a list of paths, globs or objects");
    else {
      obj["targets"].forEach((t, i) => {
        const key = `targets[${i}]`;
        const settings: LayerSettings = {};
        if (typeof t === "string" && t !== "") {
          cfg.targets.push({ path: resolveGlobPath(t, dir), settings });
          return;
        }
        if (!isObj(t)) return c.bad(key, "must be a path string or an object with `path`");
        c.checkKeys(t, TARGET_KEYS, `${key}.`);
        if (typeof t["path"] !== "string" || t["path"] === "") return c.bad(`${key}.path`, "is required and must be a string");
        if (t["adapters"] !== undefined) parseAdapters(c, t["adapters"], `${key}.adapters`, settings);
        if (t["mode"] !== undefined) parseMode(c, t["mode"], `${key}.mode`, settings);
        if (t["exclude"] !== undefined) {
          const ex = parseSelectors(c, t["exclude"], `${key}.exclude`);
          if (ex) settings.exclude = ex;
        }
        if (t["extraSource"] !== undefined) parseExtraSource(c, t["extraSource"], dir, `${key}.extraSource`, settings);
        for (const flag of ["disabled", "allowNonGit"] as const) {
          if (t[flag] === undefined) continue;
          if (typeof t[flag] === "boolean") settings[flag] = t[flag];
          else c.bad(`${key}.${flag}`, "must be true or false");
        }
        cfg.targets.push({ path: resolveGlobPath(t["path"], dir), settings });
      });
    }
  }
  if (obj["workspace"] !== undefined && honour("workspace")) {
    const w = obj["workspace"];
    if (!isObj(w)) c.bad("workspace", "must be an object");
    else {
      c.checkKeys(w, WORKSPACE_KEYS, "workspace.");
      const ignore = w["ignore"];
      if (typeof w["root"] !== "string" || w["root"] === "") c.bad("workspace.root", "is required and must be a string");
      else if (w["discover"] !== undefined && typeof w["discover"] !== "string") c.bad("workspace.discover", "must be a glob string");
      else if (ignore !== undefined && !(Array.isArray(ignore) && ignore.every((x) => typeof x === "string"))) c.bad("workspace.ignore", "must be a list of globs");
      else {
        cfg.workspace = {
          root: resolve(dir, w["root"]),
          ...(typeof w["discover"] === "string" ? { discover: w["discover"] } : {}),
          ignore: (ignore as string[] | undefined) ?? [],
        };
      }
    }
  }
  c.done();
  return { ...cfg, warnings: c.warnings };
}

/** Resolves a target path/glob against the config folder without touching the glob characters. */
function resolveGlobPath(p: string, baseDir: string): string {
  return isAbsolute(p) || /^[A-Za-z]:/.test(p) ? p : join(baseDir, p);
}

/** Per-repo local overrides (`<git-dir>/rulecast/local.json`). Missing file → undefined. */
export async function loadLocalConfig(gitDir: string): Promise<LayerSettings | undefined> {
  const file = join(gitDir, "rulecast", "local.json");
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw err;
  }
  const c = new Collector(file);
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    c.error("E-CONFIG-BAD-JSON", `invalid JSON: ${(err as Error).message}`);
    c.done();
  }
  if (!isObj(raw)) {
    c.error("E-CONFIG-BAD-VALUE", "the config must be a JSON object");
    c.done();
  }
  const obj = raw as Record<string, unknown>;
  c.checkKeys(obj, LOCAL_KEYS);
  const out: LayerSettings = {};
  if (obj["disabled"] !== undefined) {
    if (typeof obj["disabled"] === "boolean") out.disabled = obj["disabled"];
    else c.bad("disabled", "must be true or false");
  }
  if (obj["adapters"] !== undefined) parseAdapters(c, obj["adapters"], "adapters", out);
  if (obj["mode"] !== undefined) parseMode(c, obj["mode"], "mode", out);
  if (obj["exclude"] !== undefined) {
    const ex = parseSelectors(c, obj["exclude"], "exclude");
    if (ex) out.exclude = ex;
  }
  c.done();
  return out;
}

/** Folder holding the per-user defaults (`%APPDATA%` on Windows, `$XDG_CONFIG_HOME` or `~/.config` elsewhere). */
export function userConfigFile(env: Record<string, string | undefined>, platform: string = process.platform): string | undefined {
  if (platform === "win32") {
    const base = env["APPDATA"];
    return base ? join(base, "rulecast", "config.json") : undefined;
  }
  const xdg = env["XDG_CONFIG_HOME"];
  const home = env["HOME"];
  const base = xdg && isAbsolute(xdg) ? xdg : home ? join(home, ".config") : undefined;
  return base ? join(base, "rulecast", "config.json") : undefined;
}

export interface Effective {
  adapters?: string[];
  adapterOptions: Record<string, Record<string, unknown>>;
  mode?: "stealth" | "commit";
  namespace?: string;
  onUnsupported?: OnUnsupported;
  seedExclude?: boolean;
  prune?: boolean;
  exclude: Selector[];
  extraSource?: string;
  disabled: boolean;
  allowNonGit: boolean;
}

function deepMerge(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
    const b = out[k];
    out[k] = isObj(b) && isObj(v) ? deepMerge(b, v) : v;
  }
  return out;
}

/**
 * Merges layers, highest priority first (design §9.1): scalars and arrays come from the highest layer that
 * sets them, adapter options deep-merge, `exclude` selectors add up.
 */
export function mergeLayers(layers: readonly LayerSettings[]): Effective {
  const eff: Effective = { adapterOptions: {}, exclude: [], disabled: false, allowNonGit: false };
  for (const l of layers) {
    if (eff.adapters === undefined && l.adapters !== undefined) eff.adapters = l.adapters;
    if (eff.mode === undefined && l.mode !== undefined) eff.mode = l.mode;
    if (eff.namespace === undefined && l.namespace !== undefined) eff.namespace = l.namespace;
    if (eff.onUnsupported === undefined && l.onUnsupported !== undefined) eff.onUnsupported = l.onUnsupported;
    if (eff.seedExclude === undefined && l.seedExclude !== undefined) eff.seedExclude = l.seedExclude;
    if (eff.prune === undefined && l.prune !== undefined) eff.prune = l.prune;
    if (eff.extraSource === undefined && l.extraSource !== undefined) eff.extraSource = l.extraSource;
  }
  const disabled = layers.find((l) => l.disabled !== undefined)?.disabled;
  eff.disabled = disabled ?? false;
  const allow = layers.find((l) => l.allowNonGit !== undefined)?.allowNonGit;
  eff.allowNonGit = allow ?? false;
  const seen = new Set<string>();
  for (const l of layers) {
    for (const s of l.exclude ?? []) {
      if (seen.has(s.text)) continue;
      seen.add(s.text);
      eff.exclude.push(s);
    }
  }
  // Options: lowest layer first so higher layers win key by key.
  for (const l of [...layers].reverse()) {
    for (const [id, o] of Object.entries(l.adapterOptions ?? {})) {
      eff.adapterOptions[id] = deepMerge(eff.adapterOptions[id] ?? {}, o);
    }
  }
  return eff;
}

/** Looks for `rulecast.config.json` in `from` and its ancestors. */
export async function findConfigUpwards(from: string, exists: (p: string) => Promise<boolean>): Promise<string | undefined> {
  let dir = resolve(from);
  for (;;) {
    const candidate = join(dir, CONSUMER_CONFIG_FILE);
    if (await exists(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}
