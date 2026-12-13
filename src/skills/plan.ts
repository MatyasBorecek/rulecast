// Owner: S10. Pure planners of the skills write commands (design §17.10). No node:fs, no node:http.
// `entry` is an entry id. Hashes in steps and preconditions are rawHash values.
import { createHash, randomBytes } from "node:crypto";
import { posix } from "node:path";
import type { Diagnostic } from "../diagnostics.js";
import { foldKey } from "../engine/paths.js";
import { SkillsError } from "./errors.js";
import type {
  Inventory,
  Override,
  OverrideFile,
  PlanAction,
  PlanContext,
  PlanPrecondition,
  PlanStep,
  PosixPath,
  RunJournal,
  SkillEntry,
  SkillPlan,
  SkillsEnv,
  SkillTarget,
} from "./model.js";
import { SKILLS_SCHEMA } from "./model.js";

/** Size caps of rule 8 (design §17.10). */
export const MAX_SKILL_BYTES = 50 * 1024 * 1024;
export const MAX_SKILL_FILES = 5000;
/** Windows MAX_PATH: a final path of this many characters or more is refused. */
export const WIN_PATH_LIMIT = 260;

const sev = (code: string): Diagnostic["severity"] => (code.startsWith("E-") ? "error" : code.startsWith("W-") ? "warning" : "info");

export function diag(code: string, message: string, extra: Partial<Diagnostic> = {}): Diagnostic {
  return { code, severity: sev(code), message, ...extra };
}

const same = (a: PosixPath, b: PosixPath) => foldKey(a) === foldKey(b);
const inside = (root: PosixPath, p: PosixPath) => {
  const r = foldKey(root.replace(/\/+$/, ""));
  const c = foldKey(p);
  return c === r || c.startsWith(`${r}/`);
};

/** `<state>/skills/archive`. */
export const archiveRoot = (env: SkillsEnv): PosixPath => posix.join(env.stateDir, "skills", "archive");
/** `<state>/skills/runs/<run-id>`. */
export const runDir = (env: SkillsEnv, runId: string): PosixPath => posix.join(env.stateDir, "skills", "runs", runId);
/** `<state>/skills/runs/<run-id>/backup/<entry-id>`. */
export const backupDir = (env: SkillsEnv, runId: string, entryId: string): PosixPath => posix.join(runDir(env, runId), "backup", entryId);

/** Scope base of a skill folder (`<claudeHome>` or `<repo>/.claude`): staging and trash live there. */
export const scopeBase = (dir: PosixPath): PosixPath => posix.dirname(posix.dirname(dir));

/** Repo root of a path under `<repo>/.claude/`, unless it is the Claude home itself. */
export function repoOfPath(p: PosixPath, claudeHome: PosixPath): PosixPath | undefined {
  if (inside(claudeHome, p)) return undefined;
  const i = foldKey(p).lastIndexOf("/.claude/");
  return i > 0 ? p.slice(0, i) : undefined;
}

/** `--in` default: project when the entry is in a repo, else personal. */
export function defaultIn(entry: SkillEntry): "personal" | "project" {
  return entry.repo ? "project" : "personal";
}

const isReserved = (name: string) => {
  const k = foldKey(name);
  return k === "synced" || k === "anthropic-skills" || k.startsWith("anthropic-skills:") || k.startsWith("anthropic-skills-");
};

export function computeFingerprint(steps: PlanStep[], preconditions: PlanPrecondition[]): string {
  return `sha256:${createHash("sha256").update(JSON.stringify({ steps, preconditions }), "utf8").digest("hex")}`;
}

/** Recomputes `blocked` and `fingerprint` after steps, preconditions or diagnostics changed. */
export function finalizePlan(plan: SkillPlan): SkillPlan {
  plan.blocked = plan.diagnostics.some((d) => d.severity === "error");
  plan.fingerprint = computeFingerprint(plan.steps, plan.preconditions);
  return plan;
}

function newPlan(action: PlanAction, ctx: PlanContext, entries: string[]): SkillPlan {
  return {
    schema: SKILLS_SCHEMA,
    id: randomBytes(8).toString("hex"),
    action,
    runId: ctx.runId,
    entries,
    steps: [],
    preconditions: [],
    blocked: false,
    fingerprint: "",
    diagnostics: [],
  };
}

function entryById(inv: Inventory, id: string): SkillEntry {
  const e = inv.entries.find((x) => x.id === id);
  if (!e) throw new SkillsError("E-SKILL-NOT-FOUND", `no skill entry with id ${id}`);
  return e;
}

const frontName = (e: SkillEntry): string | undefined => (typeof e.frontmatter?.["name"] === "string" ? (e.frontmatter["name"] as string) : undefined);

/** Refusals shared by every plan that copies the folder's bytes (move, copy, archive). */
function contentRefusals(e: SkillEntry, verb: string): Diagnostic[] {
  const out: Diagnostic[] = [];
  if (e.kind === "command") {
    out.push(diag("E-SKILL-READONLY", `${e.name} is a command file, not a skill folder; it cannot be ${verb}`, { path: e.dir }));
    return out;
  }
  if (e.linkedTo || e.hasLinks) {
    const where = [e.linkedTo ? `${e.dir} -> ${e.linkedTo}` : undefined, ...e.diagnostics.filter((d) => d.code === "E-SKILL-LINK").map((d) => d.path ?? d.message)]
      .filter((x): x is string => typeof x === "string");
    out.push(
      diag("E-SKILL-LINK", `${e.name} ${e.linkedTo ? "is a link" : "contains a link, junction or special file"}; it cannot be ${verb}${where.length ? `: ${where.join(", ")}` : ""}`, {
        path: e.dir,
        hint: "replace links with real files first; disabling by override still works",
      }),
    );
  }
  if (e.rawHash === null || e.bytes > MAX_SKILL_BYTES || e.files.length > MAX_SKILL_FILES) {
    out.push(diag("E-SKILL-TOO-LARGE", `${e.name} is over 50 MB or 5,000 files (or was not hashed); it cannot be ${verb}`, { path: e.dir }));
  }
  return out;
}

/** Refusals for a folder that would be removed (move source, archive source, `--replace` target). */
function removalRefusals(e: SkillEntry, verb: string): Diagnostic[] {
  if (e.managedBy) {
    return [diag("E-SKILL-MANAGED", `${e.name} is managed by rulecast (${e.managedBy.manifest}); change the rulecast source instead`, { path: e.dir, hint: "disabling by override is still allowed" })];
  }
  if (!e.writable || e.scope === "managed" || e.scope === "plugin" || inside(`${e.root}/synced`, e.dir) || foldKey(e.dir).includes("/.git/")) {
    return [diag("E-SKILL-READONLY", `${e.name} is in ${e.scope} scope and read-only; it cannot be ${verb}`, { path: e.dir })];
  }
  return [];
}

function longPaths(env: SkillsEnv, base: PosixPath, e: SkillEntry): Diagnostic[] {
  if (env.platform !== "win32") return [];
  const long = (e.files.length ? e.files.map((f) => `${base}/${f.path}`) : [base]).filter((p) => p.length >= WIN_PATH_LIMIT);
  return long.length
    ? [diag("E-SKILL-LONG-PATH", `${long.length} path(s) would be ${WIN_PATH_LIMIT} characters or longer, e.g. ${long[0]}`, { path: base, hint: "use a shorter folder name or location" })]
    : [];
}

function targetRoot(env: SkillsEnv, to: SkillTarget): PosixPath {
  return to.scope === "personal" ? posix.join(env.claudeHome, "skills") : posix.join(to.repo, ".claude", "skills");
}

function planTransfer(action: "move" | "copy", inv: Inventory, id: string, to: SkillTarget, ctx: PlanContext): SkillPlan {
  const e = entryById(inv, id);
  const plan = newPlan(action, ctx, [e.id]);
  const d = plan.diagnostics;
  const verb = action === "move" ? "moved" : "copied";
  d.push(...contentRefusals(e, verb));
  if (action === "move") d.push(...removalRefusals(e, verb));
  const root = targetRoot(ctx.env, to);
  const target = posix.join(root, e.folder);
  if (foldKey(root).includes("/.git/")) d.push(diag("E-SKILL-READONLY", `target ${root} is inside .git/`, { path: root }));
  if (same(target, e.dir)) {
    d.push(diag("E-SKILL-EXISTS", `${e.name} is already at ${target}`, { path: target }));
    return finalizePlan(plan);
  }
  for (const n of [e.folder, frontName(e), e.name]) {
    if (n !== undefined && isReserved(n)) {
      d.push(diag("E-SKILL-RESERVED-NAME", `target name ${n} is reserved (synced, anthropic-skills*)`, { path: target }));
      break;
    }
  }
  const names = new Set([e.folder, e.name, frontName(e)].filter((x): x is string => !!x).map(foldKey));
  const existing = inv.entries.filter(
    (x) => x.kind === "skill" && same(x.root, root) && x.id !== e.id && (names.has(foldKey(x.folder)) || names.has(foldKey(x.name)) || (frontName(x) !== undefined && names.has(foldKey(frontName(x) as string)))),
  );
  let replaced: SkillEntry | undefined;
  if (existing.length > 0) {
    const ex = existing[0] as SkillEntry;
    if (!ctx.replace) {
      d.push(diag("E-SKILL-EXISTS", `a skill named ${ex.name} already exists at ${ex.dir}`, { path: ex.dir, hint: "pass --replace to replace that folder (it is backed up first)" }));
    } else if (existing.length > 1 || !same(ex.dir, target)) {
      d.push(diag("E-SKILL-EXISTS", `--replace only replaces the folder ${target}; ${existing.map((x) => x.dir).join(", ")} use the same name`, { path: ex.dir }));
    } else {
      d.push(...removalRefusals(ex, "replaced"));
      d.push(...contentRefusals(ex, "replaced").filter((x) => x.code !== "E-SKILL-READONLY"));
      replaced = ex;
    }
  }
  d.push(...longPaths(ctx.env, target, e));
  if (action === "move") d.push(...longPaths(ctx.env, backupDir(ctx.env, ctx.runId, e.id), e));
  if (replaced) d.push(...longPaths(ctx.env, backupDir(ctx.env, ctx.runId, replaced.id), replaced));

  if (to.scope === "personal") {
    const repos = [
      ...new Set(inv.entries.filter((x) => x.scope === "project" && x.id !== e.id && x.repo && names.has(foldKey(x.name)) && !(e.repo && same(x.repo, e.repo) && action === "move")).map((x) => x.repo as string)),
    ];
    if (repos.length) {
      d.push(diag("W-SKILL-PROMOTE-SHADOWS", `the personal copy of ${e.name} will shadow the project skill of that name in: ${repos.join(", ")}`, { path: target }));
    }
  }

  const hash = e.rawHash ?? "";
  plan.preconditions.push({ path: e.dir, kind: "tree", rawHash: hash });
  if (replaced) {
    plan.preconditions.push({ path: replaced.dir, kind: "tree", rawHash: replaced.rawHash ?? "" });
    plan.steps.push({ op: "backup-dir", from: replaced.dir, to: backupDir(ctx.env, ctx.runId, replaced.id), hash: replaced.rawHash ?? "" });
    plan.steps.push({ op: "copy-dir", from: e.dir, to: target, hash });
    plan.steps.push({ op: "delete-dir", path: replaced.dir, hash: replaced.rawHash ?? "" });
    plan.entries.push(replaced.id);
  } else {
    plan.preconditions.push({ path: target, kind: "absent" });
    plan.steps.push({ op: "copy-dir", from: e.dir, to: target, hash });
  }
  plan.steps.push({ op: "verify", path: target, hash });
  if (action === "move") {
    plan.steps.push({ op: "backup-dir", from: e.dir, to: backupDir(ctx.env, ctx.runId, e.id), hash });
    plan.steps.push({ op: "delete-dir", path: e.dir, hash });
  }
  return finalizePlan(plan);
}

export function planMove(inv: Inventory, entry: string, to: SkillTarget, ctx: PlanContext): SkillPlan {
  return planTransfer("move", inv, entry, to, ctx);
}

export function planCopy(inv: Inventory, entry: string, to: SkillTarget, ctx: PlanContext): SkillPlan {
  return planTransfer("copy", inv, entry, to, ctx);
}

/** The settings file an override for `e` is written to (`--in`, design §17.5). */
export function overrideTarget(inv: Inventory, e: SkillEntry, where: "personal" | "project", env: SkillsEnv): { file: PosixPath; level: OverrideFile; repo?: PosixPath } {
  if (where === "personal") return { file: posix.join(env.claudeHome, "settings.json"), level: "personal" };
  const repo = e.repo ?? inv.repos.find((r) => r.via === "cwd")?.root;
  if (!repo) {
    throw new SkillsError("E-USAGE", `${e.name} is not in a repo and --cwd is not inside one; --in project needs a repo`, "use --in personal, or --cwd <repo>");
  }
  return { file: posix.join(repo, ".claude", "settings.local.json"), level: "project-local", repo };
}

/** Current value of `name` in the layer read from `file`, as the inventory saw it. */
function layerValue(inv: Inventory, file: PosixPath, name: string): Override | null {
  const layer = inv.overrides.find((l) => same(l.file, file));
  return layer?.values[name] ?? null;
}

const LEVEL_RANK: Record<OverrideFile, number> = { managed: 3, "project-local": 2, project: 1, personal: 0 };

function overrideWarnings(inv: Inventory, e: SkillEntry, target: { file: PosixPath; level: OverrideFile; repo?: PosixPath }): Diagnostic[] {
  const out: Diagnostic[] = [];
  const sameName = inv.entries.filter((x) => x.scope !== "plugin" && foldKey(x.name) === foldKey(e.name));
  if (sameName.length > 1) {
    out.push(diag("W-SKILL-OVERRIDE-NAME-WIDE", `the override of ${e.name} applies by name to ${sameName.length} entries: ${sameName.map((x) => x.id).join(", ")}`));
  }
  const rank = LEVEL_RANK[target.level];
  const masking = inv.overrides.filter(
    (l) =>
      !same(l.file, target.file) &&
      LEVEL_RANK[l.level] > rank &&
      Object.prototype.hasOwnProperty.call(l.values, e.name) &&
      (l.level === "managed" || target.level === "personal" || (l.repo !== undefined && target.repo !== undefined && same(l.repo, target.repo))),
  );
  if (masking.length) {
    out.push(
      diag("W-SKILL-OVERRIDE-MASKED", `${masking.map((l) => `${l.file} (${l.level}: ${l.values[e.name]})`).join(", ")} also set${masking.length === 1 ? "s" : ""} ${e.name} and may decide the result`, {
        path: target.file,
      }),
    );
  }
  return out;
}

export function planDisable(
  inv: Inventory,
  entry: string,
  how: { in: "personal" | "project"; via: "override" | "archive" },
  ctx: PlanContext,
): SkillPlan {
  const e = entryById(inv, entry);
  const plan = newPlan("disable", ctx, [e.id]);
  const d = plan.diagnostics;
  if (how.via === "archive") {
    d.push(...contentRefusals(e, "archived"));
    d.push(...removalRefusals(e, "archived"));
    const to = posix.join(archiveRoot(ctx.env), e.id);
    d.push(...longPaths(ctx.env, to, e));
    const hash = e.rawHash ?? "";
    plan.preconditions.push({ path: e.dir, kind: "tree", rawHash: hash }, { path: to, kind: "absent" });
    plan.steps.push({ op: "archive", from: e.dir, to, hash }, { op: "delete-dir", path: e.dir, hash });
    return finalizePlan(plan);
  }
  if (e.scope === "plugin" || e.plugin) {
    d.push(diag("E-SKILL-OVERRIDE-UNSUPPORTED", `${e.name} is a plugin skill; skillOverrides do not apply to it`, { hint: "disable the plugin with `/plugin`" }));
    return finalizePlan(plan);
  }
  const target = overrideTarget(inv, e, how.in, ctx.env);
  const current = layerValue(inv, target.file, e.name);
  if (current === "off") return finalizePlan(plan);
  d.push(...overrideWarnings(inv, e, target));
  plan.steps.push({ op: "set-override", file: target.file, name: e.name, from: current, to: "off" });
  return finalizePlan(plan);
}

/** True when `e` is a synthetic entry for an archived folder (its `dir` is under `<state>/skills/archive/`). */
export function isArchived(e: SkillEntry, env: SkillsEnv): boolean {
  return inside(archiveRoot(env), e.dir) && !same(archiveRoot(env), e.dir);
}

/**
 * What `enable` does with an override, given the current value and the record of what `disable` wrote (rule 14).
 * Returns the value to write (null removes the key), or `skip` with a reason.
 */
export function overrideDecision(
  current: Override | null,
  record: { previous: Override | null; wrote: Override | null } | undefined,
): { write: true; to: Override | null } | { write: false; changed: boolean } {
  if (record) {
    if (current === record.wrote) return current === record.previous ? { write: false, changed: false } : { write: true, to: record.previous };
    return { write: false, changed: true };
  }
  if (current === "off") return { write: true, to: null };
  if (current === null) return { write: false, changed: false };
  return { write: false, changed: true };
}

export function planEnable(inv: Inventory, entry: string, how: { in: "personal" | "project" }, ctx: PlanContext): SkillPlan {
  const e = entryById(inv, entry);
  const plan = newPlan("enable", ctx, [e.id]);
  const d = plan.diagnostics;
  if (isArchived(e, ctx.env)) {
    const original = posix.join(e.root, e.folder);
    const hash = e.rawHash ?? "";
    if (e.rawHash === null) d.push(diag("E-SKILL-TOO-LARGE", `archived ${e.name} has no hash`, { path: e.dir }));
    d.push(...longPaths(ctx.env, original, e));
    plan.preconditions.push({ path: e.dir, kind: "tree", rawHash: hash }, { path: original, kind: "absent" });
    plan.steps.push({ op: "unarchive", from: e.dir, to: original, hash });
    return finalizePlan(plan);
  }
  if (e.scope === "plugin" || e.plugin) {
    d.push(diag("E-SKILL-OVERRIDE-UNSUPPORTED", `${e.name} is a plugin skill; skillOverrides do not apply to it`, { hint: "enable the plugin with `/plugin`" }));
    return finalizePlan(plan);
  }
  const target = overrideTarget(inv, e, how.in, ctx.env);
  const current = layerValue(inv, target.file, e.name);
  const decision = overrideDecision(current, undefined);
  if (decision.write) {
    plan.steps.push({ op: "set-override", file: target.file, name: e.name, from: current, to: decision.to });
    d.push(...overrideWarnings(inv, e, target).filter((x) => x.code === "W-SKILL-OVERRIDE-MASKED"));
  } else if (decision.changed) {
    d.push(diag("W-OVERRIDE-CHANGED", `${e.name} is set to "${current}" in ${target.file}, not by rulecast; nothing changed`, { path: target.file }));
  }
  return finalizePlan(plan);
}

/**
 * Puts back what a run removed or changed: every backup goes back to its original place through staging (never
 * overwriting), an archive goes back out of the archive, and overrides are set back in reverse order.
 */
export function planRestore(journal: RunJournal, ctx: PlanContext): SkillPlan {
  const plan = newPlan("restore", ctx, [...journal.plan.entries]);
  const back: PlanStep[] = [];
  for (const s of journal.plan.steps) {
    if (s.op === "backup-dir") {
      plan.preconditions.push({ path: s.to, kind: "tree", rawHash: s.hash }, { path: s.from, kind: "absent" });
      plan.steps.push({ op: "copy-dir", from: s.to, to: s.from, hash: s.hash }, { op: "verify", path: s.from, hash: s.hash });
    } else if (s.op === "archive") {
      plan.preconditions.push({ path: s.to, kind: "tree", rawHash: s.hash }, { path: s.from, kind: "absent" });
      plan.steps.push({ op: "unarchive", from: s.to, to: s.from, hash: s.hash });
    } else if (s.op === "set-override") {
      back.unshift({ op: "set-override", file: s.file, name: s.name, from: s.to, to: s.from });
    }
  }
  plan.steps.push(...back);
  return finalizePlan(plan);
}
