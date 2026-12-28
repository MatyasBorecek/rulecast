// Owner: S10. Shared parts of the skills write commands (move, copy, disable, enable, restore).
import { resolve } from "node:path";
import type { Diagnostic } from "../../diagnostics.js";
import { formatDiagnostic } from "../../diagnostics.js";
import { discoverRepo, TargetError } from "../../engine/repo.js";
import { runId as newRunId } from "../../engine/runid.js";
import { foldKey } from "../../engine/paths.js";
import { applyPlan, checkPlan, recoverUnderLock } from "../../skills/apply.js";
import { errDoc, jsonLine, okDoc } from "../../skills/envelope.js";
import { SkillsError } from "../../skills/errors.js";
import type { PlanContext, PlanStep, SkillPlan, SkillsEnv, SkillTarget, WriteDoc } from "../../skills/model.js";
import { toNative, toPosix } from "../../skills/paths.js";
import { realPosix } from "../../skills/repos.js";
import { sanitizeText } from "../../skills/text.js";
import type { SkillsContext } from "./context.js";
import type { CliIo } from "../main.js";
import { ERROR, OK } from "../run-context.js";
import type { Run } from "../run-context.js";

export const commandName = (parsed: Run): string => `skills ${parsed.sub ?? ""}`.trim();
export const isDryRun = (parsed: Run): boolean => parsed.options["dry-run"] === true;

/** Human text goes to stderr under `--json` (stdout carries the one JSON line), else to stdout. */
const humanOut = (parsed: Run, io: CliIo) => (parsed.global.json ? io.stderr : io.stdout);

export function printDiagnostics(io: CliIo, diagnostics: Diagnostic[]): void {
  for (const d of diagnostics) io.stderr(`${sanitizeText(formatDiagnostic(d))}\n`);
}

/**
 * Journal recovery at the start of a write command, under the skills lock. Skipped under `--dry-run`, which writes
 * nothing anywhere (design §17.10 rule 10); `applyPlan` runs it again under the lock in any case.
 */
export async function startWrite(parsed: Run, io: CliIo, env: SkillsEnv): Promise<void> {
  if (isDryRun(parsed)) return;
  printDiagnostics(io, await recoverUnderLock(env));
}

export function planContext(env: SkillsEnv, replace = false): PlanContext {
  return { env, runId: newRunId(env.now()), replace };
}

/** Directories that must not lie inside a source or target (`E-SKILL-CWD`). */
export function checkOptions(parsed: Run, io: CliIo): { cwds: string[]; allowTracked: boolean } {
  return { cwds: [...new Set([resolve(io.cwd), process.cwd()])], allowTracked: parsed.options["allow-tracked"] === true };
}

/** `--to personal | project | <repo path>` (design §17.6). */
export async function resolveTarget(value: string, ctx: SkillsContext, io: CliIo): Promise<SkillTarget> {
  if (value === "personal") return { scope: "personal" };
  const P = ctx.env.platform;
  if (value === "project") {
    const repo = ctx.res.repo ?? ctx.inv.repos.find((r) => r.via === "cwd")?.root;
    if (!repo) throw new SkillsError("E-TARGET-MISSING", `${toNative(ctx.opts.cwd, P)} is not inside a repo`, "run from inside a repo, or pass --cwd <repo>");
    return { scope: "project", repo };
  }
  const dirNative = resolve(io.cwd, value);
  const real = foldKey(await realPosix(toPosix(dirNative, P)));
  const known = ctx.inv.repos.find((r) => foldKey(r.root) === real);
  if (known) return { scope: "project", repo: known.root };
  let info;
  try {
    info = await discoverRepo(dirNative);
  } catch (err) {
    if (err instanceof TargetError) throw new SkillsError(err.code, err.message);
    throw err;
  }
  if (!info.isGit) throw new SkillsError("E-TARGET-NOT-ROOT", `${dirNative} is neither a known repo nor the top level of a git repository`);
  return { scope: "project", repo: toPosix(info.root, P) };
}

function stepLine(s: PlanStep): string {
  switch (s.op) {
    case "copy-dir":
      return `copy      ${s.from} -> ${s.to}`;
    case "verify":
      return `verify    ${s.path}`;
    case "backup-dir":
      return `backup    ${s.from} -> ${s.to}`;
    case "delete-dir":
      return `remove    ${s.path}`;
    case "archive":
      return `archive   ${s.from} -> ${s.to}`;
    case "unarchive":
      return `unarchive ${s.from} -> ${s.to}`;
    case "set-override": {
      const show = (v: string | null) => (v === null ? "(unset)" : `"${v}"`);
      return `override  ${s.file}: skillOverrides.${s.name} ${show(s.from)} -> ${show(s.to)}`;
    }
  }
}

/** Plan as text; every path and name came from disk, so all of it is sanitized. */
export function printPlan(out: (s: string) => void, plan: SkillPlan, dryRun: boolean): void {
  const head = `${plan.action} (run ${plan.runId})${dryRun ? ", dry run" : ""}${plan.blocked ? ", blocked" : ""}`;
  out(`${head}\n`);
  for (const s of plan.steps) out(`  ${sanitizeText(stepLine(s))}\n`);
  if (plan.steps.length === 0) out("  (no steps)\n");
}

/**
 * Shared tail of the write commands: print the plan (human or WriteDoc), stop on `--dry-run` or a blocked plan
 * (exit 2, `ok:false` envelope carrying the WriteDoc), else take the lock, recover, apply and print the result.
 */
export async function finishWrite(parsed: Run, io: CliIo, ctx: SkillsContext, plan: SkillPlan): Promise<number> {
  const name = commandName(parsed);
  const dryRun = isDryRun(parsed);
  const json = parsed.global.json;
  const out = humanOut(parsed, io);
  const checked = await checkPlan(plan, ctx.inv, ctx.env, checkOptions(parsed, io));
  printPlan(out, checked, dryRun);
  printDiagnostics(io, checked.diagnostics);

  if (checked.blocked) {
    const first = checked.diagnostics.find((d) => d.severity === "error") as Diagnostic;
    const doc: WriteDoc = { dryRun, plan: checked };
    if (json) io.stdout(jsonLine(errDoc(name, first.code, first.message, first.hint, doc)));
    io.stderr(`${first.code}: plan blocked; nothing was written\n`);
    return ERROR;
  }
  if (dryRun || checked.steps.length === 0) {
    if (json) io.stdout(jsonLine(okDoc(name, { dryRun, plan: checked } satisfies WriteDoc)));
    out(dryRun ? "dry run: nothing was written\n" : "nothing to do\n");
    return OK;
  }

  const result = await applyPlan(checked, ctx.env);
  printDiagnostics(io, result.diagnostics);
  const doc: WriteDoc = { dryRun: false, plan: checked, result };
  if (!result.ok) {
    const failed = result.failed ?? { step: -1, code: "E-SKILL-JOURNAL", message: "apply failed" };
    const hint = failed.step >= 0 ? `journal: ${result.journal}` : "run the command again";
    if (json) io.stdout(jsonLine(errDoc(name, failed.code, failed.message, hint, doc)));
    io.stderr(`${failed.code}: ${sanitizeText(failed.message)}\n  hint: ${sanitizeText(hint)}\n`);
    return ERROR;
  }
  if (json) io.stdout(jsonLine(okDoc(name, doc)));
  const undo = checked.action === "restore" ? "" : `; undo with \`rulecast skills restore ${checked.runId}\``;
  out(`done: run ${checked.runId}${undo}\n`);
  return OK;
}
