import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { formatDiagnostic } from "../diagnostics.js";
import type { Diagnostic } from "../diagnostics.js";
import { importRepo, ruleTuple } from "../import/import.js";
import type { ExistingSource, ImportedFile } from "../import/import.js";
import { loadSource } from "../source/load.js";
import { SourceLoadError, ruleKind } from "../source/model.js";
import type { CliIo } from "./main.js";
import type { ParsedCommandLine } from "./options.js";

type Run = Extract<ParsedCommandLine, { kind: "run" }>;

const OK = 0;
const ERROR = 2;

function fatal(io: CliIo, json: boolean, code: string, message: string, hint?: string): number {
  if (json) io.stdout(`${JSON.stringify({ schema: 1, ok: false, error: { code, message, ...(hint ? { hint } : {}) } })}\n`);
  io.stderr(`${code}: ${message}${hint ? `\n  hint: ${hint}` : ""}\n`);
  return ERROR;
}

async function isDir(p: string): Promise<boolean> {
  return (await stat(p).catch(() => undefined))?.isDirectory() === true;
}

async function describeExisting(to: string): Promise<ExistingSource | undefined> {
  const entries = await readdir(to).catch(() => undefined);
  if (!entries) return undefined;
  const model = await loadSource(to);
  return {
    rules: model.rules.map((r) => ({ id: r.id, tuple: ruleTuple(ruleKind(r.meta), r.meta.globs, r.meta.description, r.body) })),
    skills: model.skills.map((s) => s.name),
    agents: model.agents.map((a) => a.name),
    agentContents: model.agents.map((a) => Buffer.from(a.raw).toString("hex")),
    seeds: Object.keys(model.seeds),
    hasConfig: entries.includes("rulecast.source.json"),
    empty: entries.length === 0,
  };
}

export async function runImport(parsed: Run, io: CliIo): Promise<number> {
  const { global: g, options, positionals } = parsed;
  const json = g.json;
  const cwd = g.cwd ? resolve(io.cwd, g.cwd) : io.cwd;
  const dryRun = options["dry-run"] === true;
  const human = (t: string) => (json ? io.stderr(t) : io.stdout(t));
  const repo = resolve(cwd, positionals[0] ?? ".");
  const to = resolve(cwd, String(options["to"]));

  if (!(await isDir(repo))) return fatal(io, json, "E-TARGET-MISSING", `repo is not a directory: ${repo}`);

  let existing: ExistingSource | undefined;
  try {
    existing = await describeExisting(to);
  } catch (err) {
    if (err instanceof SourceLoadError) {
      for (const d of [...err.errors, ...err.warnings]) io.stderr(`${formatDiagnostic(d)}\n`);
      return fatal(io, json, "E-SRC-INVALID", `\`--to\` folder is not a valid source (${err.errors.length} error(s)); nothing was written`);
    }
    throw err;
  }

  const namespace = "rulecast";
  const result = await importRepo(repo, { namespace, ...(existing ? { existing } : {}) });

  const files: ImportedFile[] = [...result.files];
  const needsConfig = existing === undefined || !existing.hasConfig;
  if (needsConfig && (existing === undefined || existing.empty) && result.adapters.length > 0) {
    files.unshift({
      path: "rulecast.source.json",
      content: `${JSON.stringify({ schema: 1, name: "imported-rules", adapters: result.adapters }, null, 2)}\n`,
      kind: "config",
      from: [],
    });
  }

  const diagnostics: Diagnostic[] = [...result.diagnostics];
  const written: string[] = [];
  if (!dryRun) {
    for (const f of files) {
      const abs = join(to, ...f.path.split("/"));
      try {
        await mkdir(dirname(abs), { recursive: true });
        await writeFile(abs, f.content, { flag: "wx" });
        written.push(f.path);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        diagnostics.push({
          code: code === "EEXIST" ? "W-IMPORT-EXISTS" : "W-IMPORT-WRITE-FAILED",
          severity: "warning",
          message: code === "EEXIST" ? "file already exists in the source and was left alone" : `cannot write: ${(err as Error).message}`,
          origin: f.path,
        });
      }
    }
  } else {
    written.push(...files.map((f) => f.path));
  }

  const nothing = result.read === 0;
  if (nothing) {
    return fatal(io, json, "E-IMPORT-NOTHING", `no importable rulecast inputs found in ${repo}`, "looked for .claude/, .cursor/rules, AGENTS.md and .github/ instruction files that rulecast did not write itself");
  }

  if (json) {
    io.stdout(`${JSON.stringify({
      schema: 1,
      ok: true,
      dryRun,
      repo,
      to,
      files: files.map((f) => ({ path: f.path, kind: f.kind, from: f.from, written: written.includes(f.path) })),
      skipped: result.skipped,
      diagnostics,
      summary: { read: result.read, written: written.length, skipped: result.skipped.length },
    })}\n`);
  }
  if (!g.quiet) {
    human(`import ${repo} -> ${to}${dryRun ? " (dry run)" : ""}\n`);
    for (const f of files) human(`  ${dryRun ? "would write" : written.includes(f.path) ? "+ write" : "! kept"} ${f.path}${f.from.length > 0 ? `  <- ${f.from.join(", ")}` : ""}\n`);
    if (g.verbose) for (const s of result.skipped) human(`  = skip ${s.path}: ${s.reason}\n`);
  }
  for (const d of diagnostics) if (d.severity !== "info" || g.verbose) human(`  ${formatDiagnostic(d).replace(/\n/g, "\n  ")}\n`);
  if (!g.quiet) human(`${written.length} file(s) ${dryRun ? "to write" : "written"}, ${result.skipped.length} skipped, ${diagnostics.filter((d) => d.severity === "warning").length} warning(s)\n`);
  return OK;
}
