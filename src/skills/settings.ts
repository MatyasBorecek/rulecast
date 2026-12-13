// Owner: S9. Settings layers: skill overrides, listing budget, enabled plugins (design §17.5, §17.7).
import { readdir, readFile, stat } from "node:fs/promises";
import { foldKey } from "../engine/paths.js";
import { DEFAULT_BUDGET_FRACTION, DEFAULT_MAX_DESC_CHARS } from "./model.js";
import type { BudgetSettings, Override, OverrideFile, OverrideLayer, PosixPath, RepoRef, SkillsEnv } from "./model.js";
import { toNative } from "./paths.js";

const MAX_SETTINGS_BYTES = 1024 * 1024;
const OVERRIDES: readonly Override[] = ["on", "name-only", "user-invocable-only", "off"];

/** One settings file, parsed but not interpreted. */
export interface RawLayer {
  file: PosixPath;
  level: OverrideFile;
  repo?: PosixPath;
  json: Record<string, unknown>;
  error?: string;
}

async function readJsonLayer(file: PosixPath, level: OverrideFile, repo?: PosixPath): Promise<RawLayer | undefined> {
  const native = toNative(file);
  let st;
  try {
    st = await stat(native);
  } catch {
    return undefined;
  }
  if (!st.isFile()) return undefined;
  const base = { file, level, ...(repo !== undefined ? { repo } : {}) };
  if (st.size > MAX_SETTINGS_BYTES) return { ...base, json: {}, error: "settings file is larger than 1 MiB" };
  try {
    const text = (await readFile(native, "utf8")).replace(/^﻿/, "");
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { ...base, json: {}, error: "settings file is not a JSON object" };
    return { ...base, json: parsed as Record<string, unknown> };
  } catch (err) {
    return { ...base, json: {}, error: `cannot read settings: ${(err as Error).message}` };
  }
}

/** All settings layers, lowest precedence first: personal, then per repo project and project-local, then managed. */
export async function readRawLayers(env: SkillsEnv, repos: RepoRef[]): Promise<RawLayer[]> {
  const out: RawLayer[] = [];
  const push = (l: RawLayer | undefined): void => {
    if (l) out.push(l);
  };
  // Managed first in the list (it is the highest layer, handled by effectiveOverride by `level`).
  push(await readJsonLayer(`${env.managedDir}/managed-settings.json`, "managed"));
  let dropIns: string[] = [];
  try {
    dropIns = (await readdir(toNative(`${env.managedDir}/managed-settings.d`))).filter((n) => n.toLowerCase().endsWith(".json")).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  } catch {
    dropIns = [];
  }
  for (const n of dropIns) push(await readJsonLayer(`${env.managedDir}/managed-settings.d/${n}`, "managed"));
  push(await readJsonLayer(`${env.claudeHome}/settings.json`, "personal"));
  for (const r of repos) {
    push(await readJsonLayer(`${r.root}/.claude/settings.json`, "project", r.root));
    push(await readJsonLayer(`${r.root}/.claude/settings.local.json`, "project-local", r.root));
  }
  return out;
}

function overridesOf(json: Record<string, unknown>): Record<string, Override> {
  const raw = json["skillOverrides"];
  const out: Record<string, Override> = {};
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string" && (OVERRIDES as readonly string[]).includes(v)) out[k] = v as Override;
  }
  return out;
}

/** Reads `skillOverrides` from every settings layer (managed, personal, project, project-local). I/O; never throws for a bad file. */
export async function readOverrides(env: SkillsEnv, repos: RepoRef[]): Promise<OverrideLayer[]> {
  const raw = await readRawLayers(env, repos);
  return raw.map((l) => ({
    file: l.file,
    level: l.level,
    ...(l.repo !== undefined ? { repo: l.repo } : {}),
    values: overridesOf(l.json),
    ...(l.error !== undefined ? { error: l.error } : {}),
  }));
}

const sameRepo = (a: PosixPath | undefined, b: PosixPath | undefined): boolean => a !== undefined && b !== undefined && foldKey(a.replace(/\/+$/, "")) === foldKey(b.replace(/\/+$/, ""));

/**
 * Pure. The override that applies to `name` in `repo` (or outside any repo), and the file it came from.
 * Managed layers can only restrict: a managed `on` does not lift a lower layer. Then project-local > project > personal.
 */
export function effectiveOverride(layers: OverrideLayer[], name: string, repo?: PosixPath): { value: Override; from?: PosixPath } {
  const key = foldKey(name);
  const lookup = (l: OverrideLayer): Override | undefined => {
    for (const [k, v] of Object.entries(l.values)) if (foldKey(k) === key) return v;
    return undefined;
  };
  let managed: { value: Override; from: PosixPath } | undefined;
  for (const l of layers) {
    if (l.level !== "managed") continue;
    const v = lookup(l);
    if (v !== undefined && v !== "on") managed = { value: v, from: l.file };
  }
  if (managed) return managed;
  for (const level of ["project-local", "project", "personal"] as const) {
    let hit: { value: Override; from: PosixPath } | undefined;
    for (const l of layers) {
      if (l.level !== level) continue;
      if (level !== "personal" && !sameRepo(l.repo, repo)) continue;
      const v = lookup(l);
      if (v !== undefined) hit = { value: v, from: l.file };
    }
    if (hit) return hit;
  }
  return { value: "on" };
}

function firstNumber(layers: RawLayer[], key: string, repo: PosixPath | undefined, ok: (n: number) => boolean): number | undefined {
  const order: Array<(l: RawLayer) => boolean> = [
    (l) => l.level === "managed",
    (l) => l.level === "project-local" && sameRepo(l.repo, repo),
    (l) => l.level === "project" && sameRepo(l.repo, repo),
    (l) => l.level === "personal",
  ];
  for (const sel of order) {
    let hit: number | undefined;
    for (const l of layers) {
      if (!sel(l)) continue;
      const v = l.json[key];
      if (typeof v === "number" && Number.isFinite(v) && ok(v)) hit = v;
    }
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/**
 * Listing budget (design §17.7): `SLASH_COMMAND_TOOL_CHAR_BUDGET` from `processEnv` (budgetSource "env"), else
 * `skillListingBudgetFraction` from the highest settings layer ("settings"), else 0.01 ("default");
 * `skillListingMaxDescChars` likewise, else 1536. Layer order as `effectiveOverride` (§17.5).
 */
export async function readBudget(env: SkillsEnv, processEnv: Record<string, string | undefined>, repo?: PosixPath): Promise<BudgetSettings> {
  const layers = await readRawLayers(env, repo ? [{ id: "", root: repo, via: "cwd", isGit: true }] : []);
  const fraction = firstNumber(layers, "skillListingBudgetFraction", repo, (n) => n > 0 && n <= 1);
  const maxDesc = firstNumber(layers, "skillListingMaxDescChars", repo, (n) => Number.isInteger(n) && n > 0) ?? DEFAULT_MAX_DESC_CHARS;
  const envRaw = processEnv["SLASH_COMMAND_TOOL_CHAR_BUDGET"];
  const envN = envRaw !== undefined && /^\d+$/.test(envRaw.trim()) ? Number(envRaw.trim()) : undefined;
  if (envN !== undefined && envN > 0) {
    return { fraction: fraction ?? DEFAULT_BUDGET_FRACTION, charBudget: envN, maxDescChars: maxDesc, budgetSource: "env" };
  }
  if (fraction !== undefined) return { fraction, maxDescChars: maxDesc, budgetSource: "settings" };
  return { fraction: DEFAULT_BUDGET_FRACTION, maxDescChars: maxDesc, budgetSource: "default" };
}

/** `enabledPlugins` merged over every layer (managed highest, then local > project > personal). */
export async function readEnabledPlugins(env: SkillsEnv, repos: RepoRef[], repo?: PosixPath): Promise<Record<string, boolean>> {
  const layers = await readRawLayers(env, repos);
  const out: Record<string, boolean> = {};
  const apply = (sel: (l: RawLayer) => boolean): void => {
    for (const l of layers) {
      if (!sel(l)) continue;
      const ep = l.json["enabledPlugins"];
      if (ep === null || typeof ep !== "object" || Array.isArray(ep)) continue;
      for (const [k, v] of Object.entries(ep as Record<string, unknown>)) if (typeof v === "boolean") out[k] = v;
    }
  };
  apply((l) => l.level === "personal");
  apply((l) => l.level === "project" && (repo === undefined || sameRepo(l.repo, repo)));
  apply((l) => l.level === "project-local" && (repo === undefined || sameRepo(l.repo, repo)));
  apply((l) => l.level === "managed");
  return out;
}
