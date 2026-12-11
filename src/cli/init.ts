import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { CliIo } from "./main.js";
import type { ParsedCommandLine } from "./options.js";

type Run = Extract<ParsedCommandLine, { kind: "run" }>;

const DEFAULT_DIR = "rulecast-source";
const CONSUMER_CONFIG = "rulecast.config.json";

/** The example source. Neutral, fictional content; every file is valid input for `loadSource`. */
export const EXAMPLE_SOURCE: ReadonlyArray<readonly [string, string]> = [
  [
    "rulecast.source.json",
    `${JSON.stringify({ schema: 1, name: "acme-ai-rules", description: "Example rulecast source: edit or replace everything here", adapters: ["claude", "cursor"] }, null, 2)}\n`,
  ],
  [
    "rules/general.md",
    `---
description: Working agreements that apply to every task
alwaysApply: true
---

# Working agreements

- Keep changes small and focused; mention anything you noticed but did not change.
- Prefer the existing patterns of the repository over new ones.
- Run the test suite before declaring a task done, and say what was not run.
`,
  ],
  [
    "rules/style/naming.md",
    `---
description: Naming conventions for TypeScript code
globs:
  - "src/**/*.ts"
---

# Naming

- Files use \`kebab-case.ts\`; types and classes use \`PascalCase\`; everything else \`camelCase\`.
- Name a function after what it returns or does, not after how it does it.
`,
  ],
  [
    "skills/release-notes/SKILL.md",
    `---
name: release-notes
description: Draft release notes from merged changes. Use when asked to summarise a release.
---

# Release notes

1. List the changes merged since the last tag.
2. Group them under Added, Changed and Fixed, one short line each.
3. Put breaking changes first and call them out explicitly.
`,
  ],
  [
    "agents/reviewer.md",
    `---
name: reviewer
description: Reviews a diff for correctness and clarity. Use after finishing a change.
---

You review code changes. Read the diff, look for bugs, missing tests and unclear names, and report findings
ordered by severity. Do not rewrite the code unless asked.
`,
  ],
  [
    "docs/README.md",
    `# Team documentation

Files in this folder are copied to \`.rulecast/docs/\` in every repo. Rules, skills and agents can link to them.
`,
  ],
];

interface Written {
  created: string[];
  skipped: string[];
}

async function writeNew(base: string, rel: string, text: string, out: Written, display: (abs: string) => string): Promise<void> {
  const abs = join(base, ...rel.split("/"));
  await mkdir(dirname(abs), { recursive: true });
  try {
    await writeFile(abs, text, { flag: "wx" });
    out.created.push(display(abs));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    out.skipped.push(display(abs));
  }
}

async function siblingRepos(cwd: string): Promise<string[]> {
  const parent = dirname(cwd);
  const found: string[] = [];
  for (const e of await readdir(parent, { withFileTypes: true }).catch(() => [])) {
    if (!e.isDirectory()) continue;
    const abs = join(parent, e.name);
    if (abs === cwd) continue;
    if (await stat(join(abs, ".git")).then(() => true, () => false)) found.push(`../${e.name}`);
  }
  return found.sort();
}

export async function runInit(parsed: Run, io: CliIo): Promise<number> {
  const { global: g, options, positionals } = parsed;
  const cwd = g.cwd ? resolve(io.cwd, g.cwd) : io.cwd;
  const configOnly = options["config-only"] === true;
  const sourceOpt = typeof options["source"] === "string" ? options["source"] : undefined;
  const dirArg = positionals[0] ?? DEFAULT_DIR;
  const sourceDir = resolve(cwd, dirArg);
  const display = (abs: string): string => relative(cwd, abs).replace(/\\/g, "/") || ".";
  const out: Written = { created: [], skipped: [] };
  /** A source spec for the config: relative when that stays on the drive, absolute otherwise (a relative path across drives is impossible). */
  const specFor = (abs: string): string => {
    const rel = relative(cwd, abs);
    if (isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) return abs.replace(/\\/g, "/");
    const posix = rel.replace(/\\/g, "/");
    return posix === "" ? "./" : posix.startsWith("..") ? posix : `./${posix}`;
  };
  let discovered: string[] = [];

  try {
    if (!configOnly) {
      for (const [rel, text] of EXAMPLE_SOURCE) await writeNew(sourceDir, rel, text, out, display);
    }
    const sourceSpec = sourceOpt ?? (configOnly ? `./${DEFAULT_DIR}` : specFor(sourceDir));
    const config: Record<string, unknown> = { schema: 1, source: sourceSpec, adapters: ["claude", "cursor"] };
    if (options["workspace"] === true) {
      discovered = await siblingRepos(cwd);
      config["targets"] = discovered;
    }
    await writeNew(cwd, CONSUMER_CONFIG, `${JSON.stringify(config, null, 2)}\n`, out, display);
  } catch (err) {
    const message = (err as Error).message;
    if (g.json) io.stdout(`${JSON.stringify({ schema: 1, ok: false, error: { code: "E-APPLY", message } })}\n`);
    io.stderr(`E-APPLY: ${message}\n`);
    return 2;
  }

  const human = (t: string) => (g.json ? io.stderr(t) : io.stdout(t));
  for (const f of out.created) human(`+ created ${f}\n`);
  for (const f of out.skipped) human(`! skipped ${f} (already exists, left untouched)\n`);
  if (options["workspace"] === true) {
    human(`\nDiscovered ${discovered.length} sibling repo(s) for \`targets\` (review and edit ${CONSUMER_CONFIG}):\n`);
    for (const r of discovered) human(`  ${r}\n`);
  }
  human(`\nNext steps:\n  1. Edit the example source in ${display(sourceDir)}/ (or run with --config-only to skip it).\n  2. Cast it into your repos:  rulecast sync${options["workspace"] === true ? "" : " <repo>"}\n`);
  if (g.json) io.stdout(`${JSON.stringify({ schema: 1, ok: true, created: out.created, skipped: out.skipped })}\n`);
  return 0;
}
