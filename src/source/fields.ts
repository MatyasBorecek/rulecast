import type { DiagnosticSink } from "../diagnostics.js";
import type { Frontmatter } from "../frontmatter.js";
import { KNOWN_ADAPTER_IDS } from "./model.js";
import type { KnownAdapterId, TargetFilter } from "./model.js";

/** Where a field was found; used to build `file:line` diagnostics. */
export interface FieldContext {
  sink: DiagnosticSink;
  fm: Frontmatter;
  /** Source-relative POSIX path of the file. */
  path: string;
  /** Human noun for messages: `rule`, `skill`, `agent`. */
  what: string;
}

export function fieldError(ctx: FieldContext, code: string, key: string, message: string, hint?: string): void {
  ctx.sink.error(code, message, {
    path: ctx.path,
    origin: ctx.path,
    ...(ctx.fm.valueLine(key) !== undefined ? { line: ctx.fm.valueLine(key) as number } : {}),
    ...(hint !== undefined ? { hint } : {}),
  });
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function describe(v: unknown): string {
  if (Array.isArray(v)) return "a list";
  if (v === null) return "null";
  return typeof v === "object" ? "a mapping" : `a ${typeof v}`;
}

/** Optional string field. `null`/missing = absent. Wrong type = E-FM-BAD-TYPE. */
export function readString(ctx: FieldContext, key: string): string | undefined {
  const v = ctx.fm.data[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") {
    fieldError(ctx, "E-FM-BAD-TYPE", key, `\`${key}\` must be a string, got ${describe(v)}`);
    return undefined;
  }
  return v.trim();
}

/** Optional boolean field (real booleans only: `"yes"` is a type error). */
export function readBoolean(ctx: FieldContext, key: string): boolean | undefined {
  const v = ctx.fm.data[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "boolean") {
    fieldError(ctx, "E-FM-BAD-TYPE", key, `\`${key}\` must be true or false, got ${describe(v)}`, `write ${key}: true (no quotes)`);
    return undefined;
  }
  return v;
}

/** Splits on commas that are outside `{}` so `src/**\/*.{ts,tsx}` stays one glob. */
export function splitGlobs(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of text) {
    if (ch === "{") depth++;
    else if (ch === "}" && depth > 0) depth--;
    if (ch === "," && depth === 0) {
      parts.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  parts.push(cur);
  return parts;
}

/** Reads and validates `globs` (string or list). Returns normalised globs, `[]` when absent or invalid. */
export function readGlobs(ctx: FieldContext): string[] {
  const v = ctx.fm.data["globs"];
  if (v === undefined || v === null) return [];
  let raw: string[];
  if (typeof v === "string") {
    raw = splitGlobs(v);
  } else if (Array.isArray(v) && v.every((x) => typeof x === "string")) {
    raw = v as string[];
  } else {
    fieldError(ctx, "E-FM-BAD-TYPE", "globs", `\`globs\` must be a string or a list of strings, got ${describe(v)}`);
    return [];
  }
  const out: string[] = [];
  for (const entry of raw) {
    let g = entry.trim();
    if (g === "") {
      fieldError(ctx, "E-FM-BAD-TYPE", "globs", "`globs` contains an empty entry");
      continue;
    }
    if (g.startsWith("./")) g = g.slice(2);
    if (g.startsWith("!")) {
      fieldError(ctx, "E-RULE-BAD-GLOB", "globs", `glob \`${g}\` is negated; negation is not supported by every target`);
      continue;
    }
    if (g.startsWith("/") || g.startsWith("\\") || /^[A-Za-z]:/.test(g)) {
      fieldError(ctx, "E-RULE-BAD-GLOB", "globs", `glob \`${g}\` is absolute; globs are relative to the repo root`);
      continue;
    }
    if (g.split(/[\\/]/).includes("..")) {
      fieldError(ctx, "E-RULE-BAD-GLOB", "globs", `glob \`${g}\` contains a \`..\` segment; globs must stay inside the repo`);
      continue;
    }
    out.push(g);
  }
  return out;
}

function readIdList(ctx: FieldContext, value: unknown, label: string): string[] {
  if (!Array.isArray(value) || !value.every((x) => typeof x === "string")) {
    fieldError(ctx, "E-FM-BAD-TYPE", "targets", `\`targets.${label}\` must be a list of adapter ids`);
    return [];
  }
  const ids: string[] = [];
  for (const id of value as string[]) {
    if (!(KNOWN_ADAPTER_IDS as readonly string[]).includes(id)) {
      fieldError(
        ctx,
        "E-RULE-UNKNOWN-TARGET",
        "targets",
        `unknown adapter \`${id}\` in ${ctx.what} targets`,
        `known adapters: ${KNOWN_ADAPTER_IDS.join(", ")}`,
      );
      continue;
    }
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** `targets: [a, b]` (shorthand for include) or `targets: {include, exclude}`. */
export function readTargets(ctx: FieldContext): TargetFilter {
  const v = ctx.fm.data["targets"];
  const filter: TargetFilter = { include: [], exclude: [] };
  if (v === undefined || v === null) return filter;
  if (Array.isArray(v)) {
    filter.include = readIdList(ctx, v, "include");
  } else if (isPlainObject(v)) {
    for (const key of Object.keys(v)) {
      if (key !== "include" && key !== "exclude") {
        fieldError(ctx, "E-FM-BAD-TYPE", "targets", `unknown key \`${key}\` in \`targets\` (expected include/exclude)`);
      }
    }
    if (v["include"] !== undefined) filter.include = readIdList(ctx, v["include"], "include");
    if (v["exclude"] !== undefined) filter.exclude = readIdList(ctx, v["exclude"], "exclude");
  } else {
    fieldError(ctx, "E-FM-BAD-TYPE", "targets", `\`targets\` must be a list or an include/exclude mapping, got ${describe(v)}`);
  }
  return filter;
}

/** Reads the per-adapter passthrough blocks (`claude: {…}` …). */
export function readPassthrough(ctx: FieldContext): Partial<Record<KnownAdapterId, Record<string, unknown>>> {
  const out: Partial<Record<KnownAdapterId, Record<string, unknown>>> = {};
  for (const id of KNOWN_ADAPTER_IDS) {
    const v = ctx.fm.data[id];
    if (v === undefined || v === null) continue;
    if (!isPlainObject(v)) {
      fieldError(ctx, "E-FM-BAD-TYPE", id, `\`${id}\` must be a mapping of adapter-specific keys, got ${describe(v)}`);
      continue;
    }
    out[id] = v;
  }
  return out;
}
