import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { claudeSeedStub } from "../adapters/claude.js";
import { copilotSeedStub } from "../adapters/copilot.js";
import { MANAGED_MARKER } from "../adapters/common.js";
import type { Diagnostic } from "../diagnostics.js";
import { BlockMarkersError, DEFAULT_BLOCK_ID, removeBlock } from "../engine/block.js";
import { hashBytes } from "../engine/hash.js";
import { readManifest } from "../engine/manifest.js";
import { discoverRepo, manifestLocations } from "../engine/repo.js";
import { parseFrontmatter } from "../frontmatter.js";
import { compareCodePoints, nameProblem, ruleSegmentProblem } from "../source/ids.js";
import { ruleKind } from "../source/model.js";
import type { RuleKind } from "../source/model.js";

/** What `import` produced: files to write below the source folder (design §11.4). Pure data; nothing is written here. */
export interface ImportedFile {
  /** POSIX path relative to the source folder. */
  path: string;
  content: string | Uint8Array;
  kind: "rule" | "skill" | "agent" | "seed" | "config";
  /** Repo-relative files this came from (several when duplicates were merged). */
  from: string[];
}

export interface ImportSkipped {
  path: string;
  reason: string;
}

export interface ImportResult {
  files: ImportedFile[];
  skipped: ImportSkipped[];
  diagnostics: Diagnostic[];
  /** Files that were read and understood (including those merged or already present in the source). */
  read: number;
  /** Adapters whose native files were found; written into `rulecast.source.json` for a new source. */
  adapters: string[];
}

/** The part of an existing source that import must not duplicate or overwrite. */
export interface ExistingSource {
  rules: Array<{ id: string; tuple: string }>;
  skills: string[];
  agents: string[];
  /** Raw bytes (hex) of the existing agents; a byte-identical agent is not imported again. */
  agentContents?: string[];
  seeds: string[];
  hasConfig: boolean;
  empty: boolean;
}

export interface ImportOptions {
  namespace: string;
  existing?: ExistingSource;
}

const MAX_FILE_BYTES = 1024 * 1024;
const STRICTNESS: Record<RuleKind, number> = { scoped: 3, requestable: 2, manual: 1, always: 0 };

interface Candidate {
  /** Repo-relative path the rule was read from. */
  from: string;
  adapter: string;
  id: string;
  kind: RuleKind;
  globs: string[];
  description: string | undefined;
  body: string;
}

const warn = (code: string, message: string, path?: string, hint?: string): Diagnostic => ({
  code,
  severity: "warning",
  message,
  ...(path !== undefined ? { path } : {}),
  ...(hint !== undefined ? { hint } : {}),
});

const info = (code: string, message: string, path?: string): Diagnostic => ({ code, severity: "info", message, ...(path !== undefined ? { path } : {}) });

/** Canonical body: LF, no leading blank lines, trailing space collapsed per file end. */
export function normaliseBody(body: string): string {
  return body.replace(/\r\n/g, "\n").replace(/^\n+/, "").replace(/\s+$/, "");
}

/** Canonical identity of a rule for dedupe (design §11.4): kind, sorted globs, description, normalised body. */
export function ruleTuple(kind: RuleKind, globs: readonly string[], description: string | undefined, body: string): string {
  return JSON.stringify([kind, [...globs].sort(compareCodePoints), description?.trim() ?? "", normaliseBody(body)]);
}

/** Splits a glob string on commas outside braces, like the source loader does. */
export function splitGlobs(value: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of value) {
    if (ch === "{") depth++;
    else if (ch === "}") depth = Math.max(0, depth - 1);
    if (ch === "," && depth === 0) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out.map((g) => g.trim().replace(/^\.\//, "")).filter((g) => g !== "");
}

function globsOf(value: unknown): string[] | undefined {
  if (typeof value === "string") return splitGlobs(value);
  if (Array.isArray(value) && value.every((v) => typeof v === "string")) return (value as string[]).flatMap((v) => splitGlobs(v));
  return undefined;
}

interface Walked {
  rel: string;
  abs: string;
}

async function walk(root: string, dirRel: string, diagnostics: Diagnostic[]): Promise<Walked[]> {
  const out: Walked[] = [];
  const visit = async (rel: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(join(root, rel), { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => compareCodePoints(a.name, b.name));
    for (const e of entries) {
      const childRel = `${rel}/${e.name}`;
      if (e.isSymbolicLink()) {
        diagnostics.push(warn("W-IMPORT-SKIPPED-FILE", "symbolic links are not followed", childRel));
        continue;
      }
      if (e.isDirectory()) {
        if (e.name === ".git" || e.name === "node_modules") continue;
        await visit(childRel);
      } else if (e.isFile()) out.push({ rel: childRel, abs: join(root, childRel) });
    }
  };
  const st = await lstat(join(root, dirRel)).catch(() => undefined);
  if (!st) return out;
  if (st.isSymbolicLink()) {
    diagnostics.push(warn("W-IMPORT-SKIPPED-FILE", "symbolic links are not followed", dirRel));
    return out;
  }
  if (st.isDirectory()) await visit(dirRel);
  return out;
}

async function readBytes(f: Walked, diagnostics: Diagnostic[]): Promise<Buffer | undefined> {
  try {
    const st = await lstat(f.abs);
    if (st.size > MAX_FILE_BYTES) {
      diagnostics.push(warn("W-IMPORT-SKIPPED-FILE", `file is larger than ${MAX_FILE_BYTES} bytes`, f.rel));
      return undefined;
    }
    return await readFile(f.abs);
  } catch (err) {
    diagnostics.push(warn("W-IMPORT-SKIPPED-FILE", `cannot read file: ${(err as Error).message}`, f.rel));
    return undefined;
  }
}

function decode(bytes: Uint8Array, rel: string, diagnostics: Diagnostic[]): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/\r\n/g, "\n");
  } catch {
    diagnostics.push(warn("W-IMPORT-SKIPPED-FILE", "file is not valid UTF-8", rel));
    return undefined;
  }
}

/** Lowercases and replaces characters a rule id segment cannot hold; returns the usable segment. */
function sanitiseSegment(segment: string): string {
  let s = segment.normalize("NFC").toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+/, "").replace(/\.+$/, "");
  if (s === "") s = "rule";
  if (ruleSegmentProblem(s) !== undefined) s = `${s}-rule`;
  return s;
}

function sanitiseId(raw: string, from: string, diagnostics: Diagnostic[]): string {
  const id = raw.split("/").map(sanitiseSegment).join("/");
  if (id !== raw) diagnostics.push(warn("W-IMPORT-ID-ADJUSTED", `rule id \`${raw}\` is not valid in a source; using \`${id}\``, from));
  return id;
}

interface RuleReaders {
  /** Native frontmatter keys this reader understands. */
  known: readonly string[];
  /** Maps parsed frontmatter to rule fields; returns undefined for an unusable value. */
  map(fm: Record<string, unknown>, from: string, diagnostics: Diagnostic[]): { kind: RuleKind; globs: string[]; description: string | undefined } | undefined;
}

function dropped(fm: Record<string, unknown>, known: readonly string[], from: string, diagnostics: Diagnostic[]): void {
  for (const key of Object.keys(fm)) {
    if (!known.includes(key)) diagnostics.push(warn("W-IMPORT-DROPPED-FIELD", `frontmatter key \`${key}\` has no equivalent in a source and was dropped`, from));
  }
}

function descriptionOf(fm: Record<string, unknown>, from: string, diagnostics: Diagnostic[]): string | undefined {
  const d = fm["description"];
  if (d === undefined || d === null) return undefined;
  if (typeof d !== "string") {
    diagnostics.push(warn("W-IMPORT-DROPPED-FIELD", "`description` is not a string and was dropped", from));
    return undefined;
  }
  const t = d.trim();
  return t === "" ? undefined : t;
}

const CLAUDE_READER: RuleReaders = {
  known: ["description", "paths"],
  map(fm, from, diagnostics) {
    const description = descriptionOf(fm, from, diagnostics);
    let globs: string[] = [];
    if (fm["paths"] !== undefined) {
      const g = globsOf(fm["paths"]);
      if (g === undefined) {
        diagnostics.push(warn("W-IMPORT-DROPPED-FIELD", "`paths` is not a string or a list of strings and was dropped", from));
      } else globs = g;
    }
    return { kind: globs.length > 0 ? "scoped" : "always", globs, description };
  },
};

const CURSOR_READER: RuleReaders = {
  known: ["description", "globs", "alwaysApply"],
  map(fm, from, diagnostics) {
    const description = descriptionOf(fm, from, diagnostics);
    let globs: string[] = [];
    if (fm["globs"] !== undefined && fm["globs"] !== null) {
      const g = globsOf(fm["globs"]);
      if (g === undefined) diagnostics.push(warn("W-IMPORT-DROPPED-FIELD", "`globs` is not a string or a list of strings and was dropped", from));
      else globs = g;
    }
    const always = fm["alwaysApply"] === true;
    if (always && globs.length > 0) {
      diagnostics.push(warn("W-IMPORT-DROPPED-FIELD", "`globs` was dropped because `alwaysApply` is true", from));
      globs = [];
    }
    const kind = ruleKind({ alwaysApply: always, globs, description });
    return { kind, globs, description };
  },
};

const COPILOT_READER: RuleReaders = {
  known: ["applyTo", "excludeAgent", "description"],
  map(fm, from, diagnostics) {
    const description = descriptionOf(fm, from, diagnostics);
    if (fm["excludeAgent"] !== undefined) diagnostics.push(warn("W-IMPORT-DROPPED-FIELD", "`excludeAgent` has no equivalent in a source and was dropped", from));
    const applyTo = fm["applyTo"];
    let globs: string[] = [];
    if (applyTo !== undefined && applyTo !== null) {
      const g = globsOf(applyTo);
      if (g === undefined) diagnostics.push(warn("W-IMPORT-DROPPED-FIELD", "`applyTo` is not a string and was dropped", from));
      else globs = g;
    }
    if (globs.length === 0 || globs.some((g) => g === "**" || g === "**/*" || g === "*")) return { kind: "always", globs: [], description };
    return { kind: "scoped", globs, description };
  },
};

interface Layout {
  adapter: string;
  dir: string;
  accept: (name: string) => string | undefined;
  reader: RuleReaders;
  /** True for files that belong to the rulecast namespace (outputs, not inputs). */
  managed: (rel: string, ns: string) => boolean;
}

const LAYOUTS: readonly Layout[] = [
  {
    adapter: "claude",
    dir: ".claude/rules",
    accept: (n) => (n.endsWith(".md") ? n.slice(0, -3) : undefined),
    reader: CLAUDE_READER,
    managed: (rel, ns) => rel.startsWith(`.claude/rules/${ns}/`),
  },
  {
    adapter: "cursor",
    dir: ".cursor/rules",
    accept: (n) => (n.endsWith(".mdc") ? n.slice(0, -4) : n.endsWith(".md") ? n.slice(0, -3) : undefined),
    reader: CURSOR_READER,
    managed: (rel, ns) => rel.startsWith(`.cursor/rules/${ns}--`) || rel.startsWith(`.cursor/rules/${ns}/`),
  },
  {
    adapter: "copilot",
    dir: ".github/instructions",
    accept: (n) => (n.endsWith(".instructions.md") ? n.slice(0, -".instructions.md".length) : undefined),
    reader: COPILOT_READER,
    managed: (rel, ns) => rel.startsWith(`.github/instructions/${ns}/`),
  },
];

/** Repo-relative paths a rulecast manifest of this repo lists (outputs, never inputs), per kind. */
async function manifestPaths(repoRoot: string): Promise<Map<string, { kind: "managed" | "seed" | "block"; hash?: string }>> {
  const out = new Map<string, { kind: "managed" | "seed" | "block"; hash?: string }>();
  try {
    const repo = await discoverRepo(repoRoot);
    const loc = manifestLocations(repo);
    for (const file of [loc.stealth, loc.commit]) {
      if (!file) continue;
      const m = await readManifest(file).catch(() => undefined);
      if (!m) continue;
      for (const [p, e] of Object.entries(m.files)) if (e.deleted !== true) out.set(p, { kind: e.kind, ...(e.hash !== undefined ? { hash: e.hash } : {}) });
    }
  } catch {
    // not a usable repo for manifest lookup: only the namespace rules apply
  }
  return out;
}

function stubHashes(ns: string): Set<string> {
  const norm = (t: string) => t.replace(/\r\n/g, "\n").trim();
  return new Set([norm(claudeSeedStub(ns, true)), norm(claudeSeedStub(ns, false)), norm(copilotSeedStub(ns))]);
}

/**
 * Editors write an unquoted `globs:` or `applyTo:` value that starts with a star, which is not valid YAML (`*` starts an alias). Quotes such
 * a bare scalar in the frontmatter so the file can be read; already quoted, list and block forms are left alone.
 */
export function quoteBareGlobs(text: string): string {
  const m = /^(---[ \t]*\r?\n)([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n|$))/.exec(text);
  if (!m) return text;
  const fixed = (m[2] as string).replace(/^(globs|applyTo|paths)([ \t]*:[ \t]*)([^\r\n]*?)([ \t]*)(\r?)$/gm, (all, key: string, sep: string, val: string, _t: string, cr: string) => {
    if (val === "" || /^["'\[|>&!{]/.test(val) || /^-\s/.test(val)) return all;
    if (!/^[*\w.\/{]/.test(val) || /\s#/.test(val)) return all;
    return `${key}${sep}${JSON.stringify(val)}${cr}`;
  });
  return text.slice(0, m.index) + (m[1] as string) + fixed + (m[3] as string) + text.slice(m.index + m[0].length);
}

/** Reads a repo's native files into the files of a source (design §11.4). Never writes and never touches the repo. */
export async function importRepo(repoRoot: string, opts: ImportOptions): Promise<ImportResult> {
  const diagnostics: Diagnostic[] = [];
  const skipped: ImportSkipped[] = [];
  const ns = opts.namespace;
  const existing = opts.existing;
  const managedPaths = await manifestPaths(repoRoot);
  const isOutput = (rel: string): boolean => {
    return managedPaths.get(rel)?.kind === "managed";
  };
  const adapters = new Set<string>();
  let read = 0;

  // ---- rules -------------------------------------------------------------------------------------------------
  const candidates: Candidate[] = [];
  for (const layout of LAYOUTS) {
    for (const f of await walk(repoRoot, layout.dir, diagnostics)) {
      const stem = layout.accept(f.rel.slice(layout.dir.length + 1));
      if (stem === undefined) continue;
      if (layout.managed(f.rel, ns) || isOutput(f.rel)) {
        skipped.push({ path: f.rel, reason: "managed by rulecast (an output, not an input)" });
        continue;
      }
      const bytes = await readBytes(f, diagnostics);
      if (!bytes) continue;
      const text = decode(bytes, f.rel, diagnostics);
      if (text === undefined) continue;
      if (text.includes(MANAGED_MARKER)) {
        skipped.push({ path: f.rel, reason: "carries the rulecast managed marker" });
        continue;
      }
      const fm = parseFrontmatter(quoteBareGlobs(text.replace(/^\uFEFF/, "")));
      if (fm.errors.length > 0) {
        diagnostics.push(warn("W-IMPORT-SKIPPED-FILE", `invalid frontmatter: ${fm.errors.map((e) => e.message).join("; ")}`, f.rel));
        skipped.push({ path: f.rel, reason: "invalid frontmatter" });
        continue;
      }
      dropped(fm.data, layout.reader.known, f.rel, diagnostics);
      const mapped = layout.reader.map(fm.data, f.rel, diagnostics);
      if (!mapped) continue;
      read++;
      adapters.add(layout.adapter);
      const body = normaliseBody(fm.body);
      if (body === "" && mapped.kind !== "manual") {
        diagnostics.push(warn("W-IMPORT-EMPTY-RULE", "rule has no body and was skipped", f.rel));
        skipped.push({ path: f.rel, reason: "empty body" });
        continue;
      }
      candidates.push({ from: f.rel, adapter: layout.adapter, id: sanitiseId(stem.replace(/\\/g, "/"), f.rel, diagnostics), ...mapped, body });
    }
  }

  const files: ImportedFile[] = [];
  const usedIds = new Set<string>((existing?.rules ?? []).map((r) => r.id));
  const existingTuples = new Map((existing?.rules ?? []).map((r) => [r.tuple, r.id] as const));

  // group by body first (conflict detection), then by full tuple (plain duplicates)
  const byBody = new Map<string, Candidate[]>();
  for (const c of candidates) {
    const list = byBody.get(c.body) ?? [];
    list.push(c);
    byBody.set(c.body, list);
  }
  const winners: Array<{ c: Candidate; from: string[] }> = [];
  for (const group of byBody.values()) {
    const tuples = new Map<string, Candidate[]>();
    for (const c of group) {
      const key = ruleTuple(c.kind, c.globs, c.description, c.body);
      const list = tuples.get(key) ?? [];
      list.push(c);
      tuples.set(key, list);
    }
    let chosen: Candidate[] = [...tuples.values()][0] as Candidate[];
    if (tuples.size > 1) {
      for (const list of tuples.values()) {
        const strict = STRICTNESS[(list[0] as Candidate).kind] > STRICTNESS[(chosen[0] as Candidate).kind];
        if (strict) chosen = list;
      }
      const c0 = chosen[0] as Candidate;
      diagnostics.push(warn(
        "W-IMPORT-CONFLICT",
        `the same rule text is configured differently in ${[...tuples.values()].map((l) => `\`${(l[0] as Candidate).from}\``).join(" and ")}; kept the stricter one (${c0.kind}${c0.globs.length > 0 ? `: ${c0.globs.join(", ")}` : ""}) from \`${c0.from}\``,
        c0.from,
        "check the imported rule's frontmatter",
      ));
    }
    const all = group.map((g) => g.from);
    const first = chosen[0] as Candidate;
    const dupes = all.filter((p) => p !== first.from);
    if (dupes.length > 0 && tuples.size === 1) diagnostics.push(info("I-IMPORT-DEDUPED", `identical rule found in ${all.map((p) => `\`${p}\``).join(", ")}; imported once`, first.from));
    winners.push({ c: first, from: all });
  }
  winners.sort((a, b) => compareCodePoints(a.c.from, b.c.from));

  for (const { c, from } of winners) {
    const tuple = ruleTuple(c.kind, c.globs, c.description, c.body);
    const have = existingTuples.get(tuple);
    if (have !== undefined) {
      skipped.push({ path: c.from, reason: `already in the source as \`${have}\`` });
      continue;
    }
    let id = c.id;
    if (usedIds.has(id)) {
      let n = 2;
      while (usedIds.has(`${c.id}-${n}`)) n++;
      id = `${c.id}-${n}`;
      diagnostics.push(warn("W-IMPORT-ID-COLLISION", `rule id \`${c.id}\` is already taken by a rule with different content; imported as \`${id}\``, c.from));
    }
    usedIds.add(id);
    files.push({ path: `rules/${id}.md`, content: ruleSource(c), kind: "rule", from });
  }

  // ---- skills and agents (Claude Code layout, verbatim) -------------------------------------------------------------
  const skillFiles = await walk(repoRoot, ".claude/skills", diagnostics);
  const skillNames = new Map<string, Walked[]>();
  for (const f of skillFiles) {
    const name = f.rel.split("/")[2];
    if (name === undefined || f.rel.split("/").length < 4) continue;
    const list = skillNames.get(name) ?? [];
    list.push(f);
    skillNames.set(name, list);
  }
  for (const [name, list] of [...skillNames].sort((a, b) => compareCodePoints(a[0], b[0]))) {
    const dir = `.claude/skills/${name}`;
    if (list.some((f) => isOutput(f.rel))) {
      skipped.push({ path: dir, reason: "managed by rulecast (an output, not an input)" });
      continue;
    }
    if (!list.some((f) => f.rel === `${dir}/SKILL.md`)) {
      skipped.push({ path: dir, reason: "no SKILL.md" });
      diagnostics.push(warn("W-IMPORT-SKIPPED-FILE", "skill folder has no SKILL.md", dir));
      continue;
    }
    const problem = nameProblem(name);
    if (problem !== undefined) {
      skipped.push({ path: dir, reason: `skill name ${problem}` });
      diagnostics.push(warn("W-IMPORT-SKIPPED-FILE", `skill name \`${name}\` ${problem}`, dir));
      continue;
    }
    if (existing?.skills.includes(name)) {
      skipped.push({ path: dir, reason: "a skill with this name is already in the source" });
      read++;
      continue;
    }
    const parts: ImportedFile[] = [];
    let ok = true;
    for (const f of list) {
      const bytes = await readBytes(f, diagnostics);
      if (!bytes) {
        ok = false;
        break;
      }
      parts.push({ path: `skills/${name}/${f.rel.slice(dir.length + 1)}`, content: bytes, kind: "skill", from: [f.rel] });
    }
    if (!ok) {
      skipped.push({ path: dir, reason: "a file of the skill could not be read" });
      continue;
    }
    read++;
    adapters.add("claude");
    files.push(...parts);
  }

  const usedAgents = new Set<string>(existing?.agents ?? []);
  const existingAgentBytes = new Set<string>(existing?.agentContents ?? []);
  for (const f of await walk(repoRoot, ".claude/agents", diagnostics)) {
    if (!f.rel.endsWith(".md")) continue;
    if (f.rel.startsWith(`.claude/agents/${ns}/`) || isOutput(f.rel)) {
      skipped.push({ path: f.rel, reason: "managed by rulecast (an output, not an input)" });
      continue;
    }
    const stem = (f.rel.split("/").pop() as string).slice(0, -3);
    const base = stem.normalize("NFC").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "agent";
    const name = nameProblem(base) === undefined ? base : `${base}-agent`;
    const bytes = await readBytes(f, diagnostics);
    if (!bytes) continue;
    read++;
    adapters.add("claude");
    if (name !== stem) diagnostics.push(warn("W-IMPORT-ID-ADJUSTED", `agent name \`${stem}\` is not valid in a source; using \`${name}\``, f.rel));
    if (existingAgentBytes.has(Buffer.from(bytes).toString("hex"))) {
      diagnostics.push({ code: "I-IMPORT-DEDUPED", severity: "info", message: `agent \`${name}\` is already in the source`, origin: f.rel });
      continue;
    }
    let final = name;
    if (usedAgents.has(final)) {
      let n = 2;
      while (usedAgents.has(`${name}-${n}`)) n++;
      final = `${name}-${n}`;
      diagnostics.push(warn("W-IMPORT-ID-COLLISION", `agent \`${name}\` already exists; imported as \`${final}\``, f.rel));
    }
    usedAgents.add(final);
    files.push({ path: `agents/${final}.md`, content: bytes, kind: "agent", from: [f.rel] });
  }

  // ---- seeds (kept whole) ---------------------------------------------------------------------------------------
  const stubs = stubHashes(ns);
  for (const [rel, adapter] of [["CLAUDE.md", "claude"], ["AGENTS.md", "agentsmd"], [".github/copilot-instructions.md", "copilot"]] as const) {
    const abs = join(repoRoot, rel);
    const st = await lstat(abs).catch(() => undefined);
    if (!st) continue;
    if (!st.isFile()) {
      diagnostics.push(warn("W-IMPORT-SKIPPED-FILE", "not a regular file", rel));
      continue;
    }
    const bytes = await readBytes({ rel, abs }, diagnostics);
    if (!bytes) continue;
    let text = decode(bytes, rel, diagnostics);
    if (text === undefined) continue;
    text = text.replace(/^\uFEFF/, "");
    const tracked = managedPaths.get(rel);
    if (tracked?.kind === "seed" && tracked.hash !== undefined && tracked.hash === hashBytes(rel, bytes)) {
      skipped.push({ path: rel, reason: "generated by rulecast and not edited since (an output, not an input)" });
      continue;
    }
    if (rel === "AGENTS.md") {
      try {
        const stripped = removeBlock(text, DEFAULT_BLOCK_ID);
        if (stripped !== text) {
          diagnostics.push(info("I-IMPORT-BLOCK-STRIPPED", "the rulecast block of AGENTS.md is an output and was left out", rel));
          text = stripped;
        }
      } catch (err) {
        if (!(err instanceof BlockMarkersError)) throw err;
        diagnostics.push(warn("W-BLOCK-MARKERS", `${err.message}; AGENTS.md is imported as it is`, rel));
      }
    }
    if (text.trim() === "") {
      skipped.push({ path: rel, reason: "empty" });
      continue;
    }
    read++;
    adapters.add(adapter);
    if (stubs.has(text.trim())) {
      skipped.push({ path: rel, reason: "equals the generated stub" });
      continue;
    }
    if (existing?.seeds.includes(rel)) {
      skipped.push({ path: rel, reason: "a seed for this file is already in the source" });
      continue;
    }
    files.push({ path: `seed/${rel}`, content: text, kind: "seed", from: [rel] });
  }

  files.sort((a, b) => compareCodePoints(a.path, b.path));
  return { files, skipped, diagnostics, read, adapters: [...adapters].sort() };
}

function ruleSource(c: Candidate): string {
  const lines = ["---"];
  if (c.description !== undefined) lines.push(`description: ${JSON.stringify(c.description)}`);
  if (c.globs.length > 0) lines.push(`globs: [${c.globs.map((g) => JSON.stringify(g)).join(", ")}]`);
  if (c.kind === "always") lines.push("alwaysApply: true");
  lines.push("---", "", c.body, "");
  return lines.join("\n");
}
