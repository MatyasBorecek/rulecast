// Shared fixtures for the skills tests (S9-S12). Everything lives under os.tmpdir(); the real home is never touched.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { main } from "../../src/cli/main.js";
import { skillsEnv } from "../../src/skills/env.js";
import type { Inventory, OverrideLayer, SkillEntry, SkillsEnv } from "../../src/skills/model.js";
import { SKILLS_SCHEMA } from "../../src/skills/model.js";
import { entryId, toPosix } from "../../src/skills/paths.js";

/**
 * Flip to true once the phase that makes a scenario real has landed; `itest` cases run then (or with
 * `RULECAST_SKILLS_IT=1`). Until then they are reported as skipped.
 */
export const INTEGRATED = false;

/** Integration test: skipped until `INTEGRATED` or `RULECAST_SKILLS_IT=1`. */
export function itest(name: string, fn: (t: TestContext) => Promise<void> | void): void {
  const on = INTEGRATED || process.env["RULECAST_SKILLS_IT"] === "1";
  if (on) test(name, fn);
  else test(name, { skip: "skills integration not landed yet" }, () => {});
}

export interface TmpSkillsEnv {
  /** Temp root holding every seam dir. */
  root: string;
  /** Native path of the fake `~/.claude`. */
  claudeHome: string;
  /** Process env to pass to `main` / `skillsEnv` (seams set, `RULECAST_TEST_GUARD=1`). */
  env: Record<string, string>;
  skills: SkillsEnv;
  cleanup(): Promise<void>;
}

/** A temp home with every env seam pointing inside it, and the test guard on. */
export async function tmpSkillsEnv(extra: Record<string, string> = {}): Promise<TmpSkillsEnv> {
  const root = await mkdtemp(join(tmpdir(), "rulecast-skills-"));
  const d = (...p: string[]) => join(root, ...p);
  const env: Record<string, string> = {
    RULECAST_CLAUDE_HOME: d("home", ".claude"),
    RULECAST_CLAUDE_MANAGED: d("managed"),
    RULECAST_STATE: d("state"),
    RULECAST_CACHE: d("cache"),
    APPDATA: d("appdata"),
    LOCALAPPDATA: d("localappdata"),
    XDG_CONFIG_HOME: d("config"),
    XDG_CACHE_HOME: d("cache-xdg"),
    XDG_STATE_HOME: d("state-xdg"),
    HOME: d("home"),
    USERPROFILE: d("home"),
    RULECAST_TEST_GUARD: "1",
    ...extra,
  };
  await mkdir(env["RULECAST_CLAUDE_HOME"] as string, { recursive: true });
  return {
    root,
    claudeHome: env["RULECAST_CLAUDE_HOME"] as string,
    env,
    skills: skillsEnv(env),
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

async function writeTree(base: string, files: Record<string, string | Uint8Array>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(base, ...rel.split("/"));
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content);
  }
}

/** Writes `tree` (POSIX path relative to `~/.claude` -> content) into the fake Claude home. */
export async function makeClaudeHome(t: TmpSkillsEnv, tree: Record<string, string | Uint8Array>): Promise<void> {
  await writeTree(t.claudeHome, tree);
}

/** A standalone skill folder in a fresh temp dir; returns its native path plus a cleanup. */
export async function makeSkillTree(files: Record<string, string | Uint8Array>): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "rulecast-skill-"));
  await writeTree(dir, files);
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

/** A `SKILL.md` body with frontmatter. */
export function skillMd(name: string, description?: string, body = "Body.\n"): string {
  return `---\nname: ${name}\n${description !== undefined ? `description: ${description}\n` : ""}---\n\n${body}`;
}

/** A plausible personal skill entry; override any field. `id` follows `scope` and `dir` unless given. */
export function makeEntry(partial: Partial<SkillEntry> = {}): SkillEntry {
  const name = partial.name ?? "deploy";
  const scope = partial.scope ?? "personal";
  const root = partial.root ?? "/tmp/home/.claude/skills";
  const dir = partial.dir ?? `${root}/${partial.folder ?? name}`;
  const description = "description" in partial ? partial.description : `Deploys the ${name} service.`;
  const base: SkillEntry = {
    id: entryId(scope, dir),
    name,
    folder: name,
    kind: "skill",
    scope,
    root,
    dir,
    ...(description !== undefined ? { description } : {}),
    frontmatter: { name, ...(description !== undefined ? { description } : {}) },
    userInvocable: true,
    modelInvocable: true,
    listingChars: name.length + (description?.length ?? 0),
    listingCapped: false,
    files: [],
    bytes: 0,
    hash: `sha256:${"0".repeat(64)}`,
    rawHash: `sha256:${"0".repeat(64)}`,
    hasLinks: false,
    writable: scope === "personal" || scope === "project",
    diagnostics: [],
  };
  return { ...base, ...partial, id: partial.id ?? base.id };
}

/** An inventory over `entries` (no repos unless given). */
export function makeInventory(entries: SkillEntry[], overrides: OverrideLayer[] = [], extra: Partial<Inventory> = {}): Inventory {
  return {
    schema: SKILLS_SCHEMA,
    generatedAt: "2026-01-01T00:00:00.000Z",
    claudeHome: "/tmp/home/.claude",
    repos: [],
    entries,
    overrides,
    diagnostics: [],
    ...extra,
  };
}

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
  /** Parsed stdout when it is one JSON document, else undefined. */
  json: unknown;
}

/** Runs `rulecast <argv>` in-process. `env` should come from `tmpSkillsEnv()`. */
export async function runSkillsCli(argv: string[], opts: { cwd: string; env: Record<string, string> }): Promise<CliResult> {
  let stdout = "";
  let stderr = "";
  const code = await main(argv, { stdout: (s) => (stdout += s), stderr: (s) => (stderr += s), cwd: opts.cwd, env: opts.env });
  let json: unknown;
  try {
    json = JSON.parse(stdout);
  } catch {
    json = undefined;
  }
  return { code, stdout, stderr, json };
}

/** POSIX form of a native temp path, for comparing with `SkillEntry` paths. */
export const posixOf = (native: string): string => toPosix(native);
