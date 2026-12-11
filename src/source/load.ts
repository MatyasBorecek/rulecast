import { lstat, readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DiagnosticSink } from "../diagnostics.js";
import type { Diagnostic } from "../diagnostics.js";
import { parseFrontmatter } from "../frontmatter.js";
import type { Frontmatter } from "../frontmatter.js";
import { VERSION } from "../version.js";
import { SOURCE_CONFIG_FILE, parseSourceConfig } from "./config.js";
import { readBoolean, readGlobs, readPassthrough, readString, readTargets } from "./fields.js";
import type { FieldContext } from "./fields.js";
import { compareCodePoints, nameProblem, ruleSegmentProblem } from "./ids.js";
import { KNOWN_ADAPTER_IDS, SourceLoadError, ruleKind } from "./model.js";
import type { Agent, Rule, RuleMeta, Skill, SourceConfig, SourceFile, SourceModel } from "./model.js";

export interface LoadOptions {
  /** Version used for the `rulecast` minimum-version check. Defaults to the running CLI version. */
  cliVersion?: string;
}

/** Seed files adapters know about (design §3); the path mirrors the repo-relative target path. */
export const SEED_PATHS = ["CLAUDE.md", "AGENTS.md", ".github/copilot-instructions.md"] as const;

const JUNK_FILES = new Set([".DS_Store", "Thumbs.db"]);
const JUNK_DIRS = new Set(["__pycache__", ".git"]);
const RULE_FIELDS = new Set(["description", "globs", "alwaysApply", "targets", ...KNOWN_ADAPTER_IDS]);

interface FoundFile {
  /** POSIX path relative to the walked directory. */
  rel: string;
  abs: string;
}

/**
 * Loads a source folder into the typed model. Collects every problem it can find; if there is any error it throws
 * a {@link SourceLoadError} carrying all of them, otherwise it returns the model (warnings in `diagnostics`).
 */
export async function loadSource(rootPath: string, options: LoadOptions = {}): Promise<SourceModel> {
  const root = resolve(rootPath);
  const sink = new DiagnosticSink();
  const cliVersion = options.cliVersion ?? VERSION;

  let rootStat;
  try {
    rootStat = await lstat(root);
    if (rootStat.isSymbolicLink()) rootStat = await (await import("node:fs/promises")).stat(root);
  } catch {
    rootStat = undefined;
  }
  if (!rootStat?.isDirectory()) {
    sink.error("E-SRC-MISSING-ROOT", `source folder not found or not a directory: ${root}`);
    throw new SourceLoadError(sink.errors, sink.warnings);
  }

  let config: SourceConfig;
  let rules: Rule[];
  let skills: Skill[];
  let agents: Agent[];
  let docs: SourceFile[];
  let seeds: Record<string, string>;
  try {
    await checkRootEntries(root, sink);
    config = await loadConfig(root, sink, cliVersion);
    rules = await loadRules(root, sink);
    skills = await loadSkills(root, sink);
    agents = await loadAgents(root, sink);
    docs = await loadDocs(root, sink);
    seeds = await loadSeeds(root, sink);
  } catch (err) {
    // A file-system failure (permissions, a file vanishing mid-walk, path too long) stays inside the error contract.
    const e = err as NodeJS.ErrnoException;
    if (err instanceof SourceLoadError || typeof e.code !== "string") throw err;
    sink.error("E-SRC-READ", `cannot read source: ${e.message}`);
    throw new SourceLoadError(sink.errors, sink.warnings);
  }

  if (sink.errors.length > 0) throw new SourceLoadError(sink.errors, sink.warnings);
  return { root, rules, skills, agents, docs, seeds, config, diagnostics: [...sink.warnings, ...sink.infos] };
}

// ---------------------------------------------------------------------------------------------------------------
// file system helpers

type DirState = { kind: "missing" } | { kind: "dir" } | { kind: "bad" };

/** Checks a top-level folder (`rules/` …): missing is fine, symlink or plain file is an error. */
async function topLevelDir(root: string, name: string, sink: DiagnosticSink): Promise<DirState> {
  let st;
  try {
    st = await lstat(join(root, name));
  } catch {
    return { kind: "missing" };
  }
  if (st.isSymbolicLink()) {
    sink.error("E-SRC-SYMLINK", `\`${name}\` is a symlink or junction; links are not allowed in a source`, { path: name });
    return { kind: "bad" };
  }
  if (!st.isDirectory()) {
    sink.error("E-SRC-UNKNOWN-FILE", `\`${name}\` must be a directory`, { path: name });
    return { kind: "bad" };
  }
  return { kind: "dir" };
}

interface WalkOptions {
  /** Skip entries (files or directories) for which this returns true. */
  skip?: (name: string, isDir: boolean) => boolean;
}

/** Recursively lists files below `dir`; reports symlinks/junctions and skips them. Result sorted by path. */
async function walkFiles(dir: string, prefix: string, sink: DiagnosticSink, opts: WalkOptions = {}): Promise<FoundFile[]> {
  const out: FoundFile[] = [];
  const visit = async (abs: string, rel: string): Promise<void> => {
    const entries = await readdir(abs, { withFileTypes: true });
    entries.sort((a, b) => compareCodePoints(a.name, b.name));
    for (const e of entries) {
      const childRel = rel === "" ? e.name : `${rel}/${e.name}`;
      const childAbs = join(abs, e.name);
      const isDir = e.isDirectory();
      if (opts.skip?.(e.name, isDir)) continue;
      if (e.isSymbolicLink()) {
        sink.error("E-SRC-SYMLINK", "symlinks and junctions are not allowed in a source", { path: `${prefix}/${childRel}` });
        continue;
      }
      if (isDir) await visit(childAbs, childRel);
      else if (e.isFile()) out.push({ rel: childRel, abs: childAbs });
      else sink.error("E-SRC-UNKNOWN-FILE", "not a regular file", { path: `${prefix}/${childRel}` });
    }
  };
  await visit(dir, "");
  return out;
}

const junkSkip = (name: string, isDir: boolean): boolean => (isDir ? JUNK_DIRS.has(name) : JUNK_FILES.has(name));

function decodeText(bytes: Uint8Array, path: string, sink: DiagnosticSink): string | undefined {
  try {
    // `fatal` rejects invalid UTF-8; a leading BOM is stripped by default.
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    sink.error("E-SRC-ENCODING", "file is not valid UTF-8", { path, origin: path });
    return undefined;
  }
}

const toLf = (text: string): string => text.replace(/\r\n?/g, "\n");

function reportFrontmatterErrors(fm: Frontmatter, path: string, sink: DiagnosticSink): boolean {
  for (const e of fm.errors) sink.error(e.code, e.message, { path, origin: path, line: e.line });
  return fm.errors.length > 0;
}

function toBytes(buf: Buffer): Uint8Array {
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

// ---------------------------------------------------------------------------------------------------------------
// root entries

const ROOT_FOLDERS = ["rules", "skills", "agents", "docs", "seed"];

/**
 * An empty source is valid and makes sync prune everything, so a misspelled folder must not pass silently:
 * a case variant of a known name is an error, any other unknown entry a warning.
 */
async function checkRootEntries(root: string, sink: DiagnosticSink): Promise<void> {
  const known = new Set([...ROOT_FOLDERS, SOURCE_CONFIG_FILE]);
  const entries = await readdir(root, { withFileTypes: true });
  entries.sort((a, b) => compareCodePoints(a.name, b.name));
  for (const e of entries) {
    if (known.has(e.name) || e.name.startsWith(".") || e.name.startsWith("_") || JUNK_FILES.has(e.name)) continue;
    const variant = [...known].find((k) => k.toLowerCase() === e.name.toLowerCase());
    if (variant) {
      sink.error("E-SRC-UNKNOWN-FILE", `\`${e.name}\` must be spelled \`${variant}\` (names are case-sensitive)`, { path: e.name });
    } else {
      sink.warn("W-SRC-UNKNOWN-ENTRY", `\`${e.name}\` is not part of a rulecast source and is ignored`, {
        path: e.name,
        hint: `known entries: ${[...known].join(", ")}; prefix with \`_\` or \`.\` to silence this`,
      });
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// config

async function loadConfig(root: string, sink: DiagnosticSink, cliVersion: string): Promise<SourceConfig> {
  let bytes: Buffer;
  try {
    const st = await lstat(join(root, SOURCE_CONFIG_FILE));
    if (st.isSymbolicLink()) {
      sink.error("E-SRC-SYMLINK", `${SOURCE_CONFIG_FILE} is a symlink; links are not allowed in a source`, { path: SOURCE_CONFIG_FILE });
      return {};
    }
    bytes = await readFile(join(root, SOURCE_CONFIG_FILE));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    sink.error("E-SRC-READ", `cannot read ${SOURCE_CONFIG_FILE}: ${(err as Error).message}`, { path: SOURCE_CONFIG_FILE });
    return {};
  }
  const text = decodeText(bytes, SOURCE_CONFIG_FILE, sink);
  return text === undefined ? {} : parseSourceConfig(text, sink, cliVersion);
}

// ---------------------------------------------------------------------------------------------------------------
// rules

async function loadRules(root: string, sink: DiagnosticSink): Promise<Rule[]> {
  if ((await topLevelDir(root, "rules", sink)).kind !== "dir") return [];
  const files = await walkFiles(join(root, "rules"), "rules", sink, {
    skip: (name) => name.startsWith(".") || name.startsWith("_"),
  });
  const rules: Rule[] = [];
  const seen = new Map<string, string>();

  for (const f of files) {
    const origin = `rules/${f.rel}`;
    if (!f.rel.endsWith(".md")) {
      sink.error("E-SRC-UNKNOWN-FILE", "only Markdown rule files (*.md) are allowed in rules/", {
        path: origin,
        hint: "rename it, prefix the name with `_` or `.` to ignore it, or move it out of rules/",
      });
      continue;
    }
    const id = f.rel.slice(0, -".md".length);
    const problem = id
      .split("/")
      .map((s) => ({ s, p: ruleSegmentProblem(s) }))
      .find((x) => x.p !== undefined);
    if (problem) {
      sink.error("E-SRC-BAD-ID", `rule id segment \`${problem.s}\` ${problem.p}`, { path: origin, origin });
      continue;
    }
    const key = id.toLowerCase();
    const prior = seen.get(key);
    if (prior !== undefined) {
      sink.error("E-SRC-DUPLICATE-ID", `rule id \`${id}\` duplicates ${prior} (ids are case-insensitive)`, { path: origin, origin });
      continue;
    }
    seen.set(key, origin);

    const bytes = await readFile(f.abs);
    const decoded = decodeText(bytes, origin, sink);
    if (decoded === undefined) continue;
    const rule = parseRule(id, origin, toLf(decoded), sink);
    if (rule) rules.push(rule);
  }
  return rules.sort((a, b) => compareCodePoints(a.id, b.id));
}

function parseRule(id: string, origin: string, text: string, sink: DiagnosticSink): Rule | undefined {
  const fm = parseFrontmatter(text);
  if (reportFrontmatterErrors(fm, origin, sink)) return undefined;
  const before = sink.errors.length;
  const ctx: FieldContext = { sink, fm, path: origin, what: "rule" };

  const description = readString(ctx, "description") || undefined;
  const globs = readGlobs(ctx);
  const alwaysApply = readBoolean(ctx, "alwaysApply") ?? false;
  const targets = readTargets(ctx);
  const passthrough = readPassthrough(ctx);
  const extra: Record<string, unknown> = {};
  for (const key of Object.keys(fm.data)) {
    if (RULE_FIELDS.has(key)) continue;
    Object.defineProperty(extra, key, { value: fm.data[key], enumerable: true, writable: true, configurable: true });
    sink.warn("W-RULE-UNKNOWN-FIELD", `unknown frontmatter key \`${key}\` (kept, not emitted)`, {
      path: origin,
      origin,
      ...(fm.keyLine(key) !== undefined ? { line: fm.keyLine(key) as number } : {}),
    });
  }

  const meta: RuleMeta = { globs, alwaysApply, targets, passthrough, extra, ...(description !== undefined ? { description } : {}) };
  const kind = ruleKind(meta);
  if (kind === "manual" && description === undefined) {
    sink.warn("W-RULE-NO-DESCRIPTION", "manual rule has no description", { path: origin, origin, line: 1 });
  }
  if (kind !== "manual" && fm.body.trim() === "") {
    sink.error("E-RULE-EMPTY-BODY", `a ${kind} rule must have a body`, {
      path: origin,
      origin,
      line: fm.bodyLine,
      hint: "only manual rules may be empty",
    });
  }
  if (sink.errors.length > before) return undefined;
  return { id, origin, meta, body: fm.body };
}

// ---------------------------------------------------------------------------------------------------------------
// skills

async function loadSkills(root: string, sink: DiagnosticSink): Promise<Skill[]> {
  if ((await topLevelDir(root, "skills", sink)).kind !== "dir") return [];
  const entries = await readdir(join(root, "skills"), { withFileTypes: true });
  entries.sort((a, b) => compareCodePoints(a.name, b.name));
  const skills: Skill[] = [];
  const declared = new Map<string, string>();

  for (const e of entries) {
    if (e.name.startsWith(".") || e.name.startsWith("_")) continue;
    const dirPath = `skills/${e.name}`;
    if (e.isSymbolicLink()) {
      sink.error("E-SRC-SYMLINK", "symlinks and junctions are not allowed in a source", { path: dirPath });
      continue;
    }
    if (!e.isDirectory()) {
      sink.error("E-SRC-UNKNOWN-FILE", "skills/ may only contain skill directories", { path: dirPath });
      continue;
    }
    const problem = nameProblem(e.name);
    if (problem) {
      sink.error("E-SRC-BAD-ID", `skill name \`${e.name}\` ${problem}`, { path: dirPath, origin: dirPath });
      continue;
    }
    const found = await walkFiles(join(root, "skills", e.name), dirPath, sink, { skip: junkSkip });
    const files: SourceFile[] = [];
    for (const f of found) files.push({ path: f.rel, bytes: toBytes(await readFile(f.abs)) });
    files.sort((a, b) => compareCodePoints(a.path, b.path));

    const skillMd = files.find((f) => f.path === "SKILL.md");
    if (!skillMd) {
      sink.error("E-SRC-SKILL-NO-SKILLMD", `skill \`${e.name}\` has no SKILL.md`, { path: dirPath, origin: dirPath });
      continue;
    }
    const origin = `${dirPath}/SKILL.md`;
    const decoded = decodeText(skillMd.bytes, origin, sink);
    if (decoded === undefined) continue;
    const fm = parseFrontmatter(toLf(decoded));
    if (reportFrontmatterErrors(fm, origin, sink)) continue;
    const before = sink.errors.length;
    const ctx: FieldContext = { sink, fm, path: origin, what: "skill" };
    const description = readString(ctx, "description") ?? "";
    const declaredName = readString(ctx, "name");
    const targets = readTargets(ctx);
    if (sink.errors.length > before) continue;

    if (description === "") sink.warn("W-SKILL-NO-DESCRIPTION", "SKILL.md has no description", { path: origin, origin, line: 1 });
    if (declaredName !== undefined && declaredName !== e.name) {
      sink.warn("W-SKILL-NAME-MISMATCH", `SKILL.md \`name: ${declaredName}\` differs from the folder name \`${e.name}\``, {
        path: origin,
        origin,
        ...(fm.valueLine("name") !== undefined ? { line: fm.valueLine("name") as number } : {}),
      });
    }
    const identity = declaredName ?? e.name;
    const prior = declared.get(identity);
    if (prior !== undefined) {
      sink.error("E-SRC-DUPLICATE-NAME", `skill name \`${identity}\` is also used by ${prior}`, {
        path: origin,
        origin,
        ...(fm.valueLine("name") !== undefined ? { line: fm.valueLine("name") as number } : {}),
      });
      continue;
    }
    declared.set(identity, dirPath);
    skills.push({ name: e.name, description, origin: dirPath, targets, files });
  }
  return skills.sort((a, b) => compareCodePoints(a.name, b.name));
}

// ---------------------------------------------------------------------------------------------------------------
// agents

async function loadAgents(root: string, sink: DiagnosticSink): Promise<Agent[]> {
  if ((await topLevelDir(root, "agents", sink)).kind !== "dir") return [];
  const files = await walkFiles(join(root, "agents"), "agents", sink, {
    skip: (name) => name.startsWith(".") || name.startsWith("_"),
  });
  const agents: Agent[] = [];

  for (const f of files) {
    const origin = `agents/${f.rel}`;
    if (f.rel.includes("/") || !f.rel.endsWith(".md")) {
      sink.error("E-SRC-UNKNOWN-FILE", "agents/ may only contain <name>.md files", { path: origin });
      continue;
    }
    const name = f.rel.slice(0, -".md".length);
    const problem = nameProblem(name);
    if (problem) {
      sink.error("E-SRC-BAD-ID", `agent name \`${name}\` ${problem}`, { path: origin, origin });
      continue;
    }
    const raw = toBytes(await readFile(f.abs));
    const decoded = decodeText(raw, origin, sink);
    if (decoded === undefined) continue;
    const fm = parseFrontmatter(toLf(decoded));
    if (reportFrontmatterErrors(fm, origin, sink)) continue;
    const before = sink.errors.length;
    const ctx: FieldContext = { sink, fm, path: origin, what: "agent" };
    const declaredName = readString(ctx, "name");
    const description = readString(ctx, "description");
    const targets = readTargets(ctx);

    const missing = (key: string): void =>
      sink.error("E-AGENT-MISSING-FIELD", `agent frontmatter needs a non-empty \`${key}\``, {
        path: origin,
        origin,
        line: fm.present ? 1 : 1,
        hint: "Claude Code skips agents without name and description",
      });
    if (!declaredName && !sink.errors.slice(before).some((d) => d.message.startsWith("`name`"))) missing("name");
    if (!description && !sink.errors.slice(before).some((d) => d.message.startsWith("`description`"))) missing("description");
    if (declaredName && declaredName !== name) {
      sink.error("E-AGENT-NAME-MISMATCH", `agent \`name: ${declaredName}\` must equal the file name \`${name}\``, {
        path: origin,
        origin,
        ...(fm.valueLine("name") !== undefined ? { line: fm.valueLine("name") as number } : {}),
      });
    }
    if (sink.errors.length > before) continue;
    agents.push({ name, description: description as string, origin, targets, raw });
  }
  return agents.sort((a, b) => compareCodePoints(a.name, b.name));
}

// ---------------------------------------------------------------------------------------------------------------
// docs and seeds

async function loadDocs(root: string, sink: DiagnosticSink): Promise<SourceFile[]> {
  if ((await topLevelDir(root, "docs", sink)).kind !== "dir") return [];
  const found = await walkFiles(join(root, "docs"), "docs", sink, { skip: junkSkip });
  const docs: SourceFile[] = [];
  for (const f of found) docs.push({ path: f.rel, bytes: toBytes(await readFile(f.abs)) });
  return docs.sort((a, b) => compareCodePoints(a.path, b.path));
}

async function loadSeeds(root: string, sink: DiagnosticSink): Promise<Record<string, string>> {
  const seeds: Record<string, string> = {};
  if ((await topLevelDir(root, "seed", sink)).kind !== "dir") return seeds;
  const found = await walkFiles(join(root, "seed"), "seed", sink, { skip: junkSkip });
  for (const f of found) {
    const origin = `seed/${f.rel}`;
    if (!(SEED_PATHS as readonly string[]).includes(f.rel)) {
      sink.error("E-SRC-UNKNOWN-FILE", `not a known seed file`, {
        path: origin,
        hint: `known seed files: ${SEED_PATHS.join(", ")}`,
      });
      continue;
    }
    const decoded = decodeText(await readFile(f.abs), origin, sink);
    if (decoded !== undefined) seeds[f.rel] = toLf(decoded);
  }
  return Object.fromEntries(Object.entries(seeds).sort(([a], [b]) => compareCodePoints(a, b)));
}

export type { Diagnostic };
