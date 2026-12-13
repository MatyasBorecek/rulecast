// S10: the pure planners (design §17.10). Fake POSIX paths only; nothing here touches the disk.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { PlanContext, SkillEntry, SkillPlan, SkillsEnv } from "../../src/skills/model.js";
import {
  archiveRoot,
  backupDir,
  computeFingerprint,
  isArchived,
  MAX_SKILL_BYTES,
  MAX_SKILL_FILES,
  overrideDecision,
  planCopy,
  planDisable,
  planEnable,
  planMove,
  planRestore,
} from "../../src/skills/plan.js";
import { makeEntry, makeInventory } from "../helpers/skills.js";

const HOME = "/tmp/home/.claude";
const WEB = "/work/acme-web";
const API = "/work/todo-api";

function fakeEnv(platform: NodeJS.Platform = "linux"): SkillsEnv {
  return {
    platform,
    claudeHome: HOME,
    managedDir: "/tmp/managed",
    stateDir: "/tmp/state",
    cacheDir: "/tmp/cache",
    userConfigFile: "/tmp/config/rulecast/config.json",
    now: () => new Date("2026-01-01T00:00:00.000Z"),
  };
}

const ctx = (env = fakeEnv(), replace = false): PlanContext => ({ env, runId: "r1", replace });
const hash = (c: string) => `sha256:${c.repeat(64)}`;
const personal = (name: string, extra: Partial<SkillEntry> = {}) => makeEntry({ name, root: `${HOME}/skills`, rawHash: hash("a"), ...extra });
const project = (repo: string, name: string, extra: Partial<SkillEntry> = {}) =>
  makeEntry({ name, scope: "project", repo, root: `${repo}/.claude/skills`, rawHash: hash("b"), ...extra });
const codes = (p: SkillPlan) => p.diagnostics.map((d) => d.code);

test("T-SKL-11 move plan: copy, verify, backup, delete with tree and absent preconditions", () => {
  const e = personal("deploy");
  const p = planMove(makeInventory([e]), e.id, { scope: "project", repo: WEB }, ctx());
  assert.equal(p.blocked, false, JSON.stringify(p.diagnostics));
  const target = `${WEB}/.claude/skills/deploy`;
  assert.deepEqual(
    p.steps.map((s) => s.op),
    ["copy-dir", "verify", "backup-dir", "delete-dir"],
  );
  assert.deepEqual(p.steps[0], { op: "copy-dir", from: e.dir, to: target, hash: hash("a") });
  assert.deepEqual(p.steps[2], { op: "backup-dir", from: e.dir, to: backupDir(fakeEnv(), "r1", e.id), hash: hash("a") });
  assert.deepEqual(p.preconditions, [
    { path: e.dir, kind: "tree", rawHash: hash("a") },
    { path: target, kind: "absent" },
  ]);
  assert.equal(p.fingerprint, computeFingerprint(p.steps, p.preconditions));

  const c = planCopy(makeInventory([e]), e.id, { scope: "project", repo: WEB }, ctx());
  assert.deepEqual(
    c.steps.map((s) => s.op),
    ["copy-dir", "verify"],
  );
});

test("T-SKL-13 disable/enable by override: steps, name-wide warning and decisions", () => {
  const e = project(WEB, "deploy");
  const other = personal("deploy");
  const inv = makeInventory([e, other], [{ file: `${WEB}/.claude/settings.local.json`, level: "project-local", repo: WEB, values: { deploy: "name-only" } }]);
  const d = planDisable(inv, e.id, { in: "project", via: "override" }, ctx());
  assert.deepEqual(d.steps, [{ op: "set-override", file: `${WEB}/.claude/settings.local.json`, name: "deploy", from: "name-only", to: "off" }]);
  assert.ok(codes(d).includes("W-SKILL-OVERRIDE-NAME-WIDE"));
  assert.equal(d.blocked, false);

  const pd = planDisable(inv, other.id, { in: "personal", via: "override" }, ctx());
  assert.equal((pd.steps[0] as { file: string }).file, `${HOME}/settings.json`);

  // Already off: nothing to do.
  const off = makeInventory([e], [{ file: `${HOME}/settings.json`, level: "personal", values: { deploy: "off" } }]);
  assert.equal(planDisable(off, e.id, { in: "personal", via: "override" }, ctx()).steps.length, 0);

  // Enable: off -> removed; set by the user to something else -> W-OVERRIDE-CHANGED and no step.
  const en = planEnable(off, e.id, { in: "personal" }, ctx());
  assert.deepEqual(en.steps, [{ op: "set-override", file: `${HOME}/settings.json`, name: "deploy", from: "off", to: null }]);
  const user = makeInventory([e], [{ file: `${HOME}/settings.json`, level: "personal", values: { deploy: "on" } }]);
  const en2 = planEnable(user, e.id, { in: "personal" }, ctx());
  assert.equal(en2.steps.length, 0);
  assert.ok(codes(en2).includes("W-OVERRIDE-CHANGED"));

  // Rule 14: the record decides what enable writes back.
  assert.deepEqual(overrideDecision("off", { previous: "name-only", wrote: "off" }), { write: true, to: "name-only" });
  assert.deepEqual(overrideDecision("off", { previous: null, wrote: "off" }), { write: true, to: null });
  assert.deepEqual(overrideDecision("on", { previous: null, wrote: "off" }), { write: false, changed: true });
  assert.deepEqual(overrideDecision("off", undefined), { write: true, to: null });
  assert.deepEqual(overrideDecision(null, undefined), { write: false, changed: false });

  // --in project without a repo is a usage error.
  assert.throws(() => planDisable(makeInventory([other]), other.id, { in: "project", via: "override" }, ctx()), /E-USAGE|not in a repo/);
});

test("T-SKL-14 disable --via archive plans archive + delete; enable of an archived entry plans unarchive", () => {
  const e = personal("deploy");
  const p = planDisable(makeInventory([e]), e.id, { in: "personal", via: "archive" }, ctx());
  const to = `${archiveRoot(fakeEnv())}/${e.id}`;
  assert.deepEqual(p.steps, [
    { op: "archive", from: e.dir, to, hash: hash("a") },
    { op: "delete-dir", path: e.dir, hash: hash("a") },
  ]);
  const archived = makeEntry({ id: e.id, name: "deploy", root: `${HOME}/skills`, dir: to, rawHash: hash("a") });
  assert.ok(isArchived(archived, fakeEnv()));
  const en = planEnable(makeInventory([archived]), archived.id, { in: "personal" }, ctx());
  assert.deepEqual(en.steps, [{ op: "unarchive", from: to, to: e.dir, hash: hash("a") }]);
  assert.deepEqual(en.preconditions, [
    { path: to, kind: "tree", rawHash: hash("a") },
    { path: e.dir, kind: "absent" },
  ]);
});

test("T-SKL-15 restore plan puts backups back through staging and overrides back in reverse", () => {
  const e = personal("deploy");
  const move = planMove(makeInventory([e]), e.id, { scope: "project", repo: WEB }, ctx());
  const r = planRestore({ schema: 1, runId: "r1", action: "move", state: "done", startedAt: "x", plan: move, done: 4 }, { ...ctx(), runId: "r2" });
  const bk = backupDir(fakeEnv(), "r1", e.id);
  assert.deepEqual(r.steps, [
    { op: "copy-dir", from: bk, to: e.dir, hash: hash("a") },
    { op: "verify", path: e.dir, hash: hash("a") },
  ]);
  assert.deepEqual(r.preconditions, [
    { path: bk, kind: "tree", rawHash: hash("a") },
    { path: e.dir, kind: "absent" },
  ]);
  const dis = planDisable(makeInventory([e], [{ file: `${HOME}/settings.json`, level: "personal", values: { deploy: "name-only" } }]), e.id, { in: "personal", via: "override" }, ctx());
  const r2 = planRestore({ schema: 1, runId: "r1", action: "disable", state: "done", startedAt: "x", plan: dis, done: 1 }, { ...ctx(), runId: "r2" });
  assert.deepEqual(r2.steps, [{ op: "set-override", file: `${HOME}/settings.json`, name: "deploy", from: "off", to: "name-only" }]);
});

test("T-SKL-16 refusals: exists (fold key, frontmatter name), managed, read-only, reserved name, override unsupported", () => {
  const e = personal("deploy");
  const fold = project(WEB, "Deploy", { folder: "Deploy" });
  let p = planMove(makeInventory([e, fold]), e.id, { scope: "project", repo: WEB }, ctx());
  assert.ok(p.blocked);
  assert.ok(codes(p).includes("E-SKILL-EXISTS"));

  const byFront = project(WEB, "release", { folder: "release", frontmatter: { name: "deploy" } });
  p = planCopy(makeInventory([e, byFront]), e.id, { scope: "project", repo: WEB }, ctx());
  assert.ok(codes(p).includes("E-SKILL-EXISTS"), "frontmatter name collides");

  const managed = project(WEB, "lint", { managedBy: { tool: "rulecast", manifest: ".git/rulecast/manifest.json", origin: "skills/lint", modified: false }, writable: false });
  p = planMove(makeInventory([managed]), managed.id, { scope: "personal" }, ctx());
  assert.ok(codes(p).includes("E-SKILL-MANAGED"));
  assert.equal(planDisable(makeInventory([managed]), managed.id, { in: "project", via: "override" }, ctx()).blocked, false, "override still allowed");

  const policy = makeEntry({ name: "audit", scope: "managed", root: "/tmp/managed/.claude/skills", writable: false, rawHash: hash("c") });
  p = planMove(makeInventory([policy]), policy.id, { scope: "personal" }, ctx());
  assert.ok(codes(p).includes("E-SKILL-READONLY"));
  const synced = personal("notes", { root: `${HOME}/skills`, dir: `${HOME}/skills/synced/notes` });
  assert.ok(codes(planMove(makeInventory([synced]), synced.id, { scope: "project", repo: WEB }, ctx())).includes("E-SKILL-READONLY"));
  const cmd = personal("build", { kind: "command", dir: `${HOME}/commands/build.md`, root: `${HOME}/commands` });
  assert.ok(codes(planCopy(makeInventory([cmd]), cmd.id, { scope: "project", repo: WEB }, ctx())).includes("E-SKILL-READONLY"));

  const reserved = personal("anthropic-skills-pdf", { folder: "anthropic-skills-pdf" });
  assert.ok(codes(planCopy(makeInventory([reserved]), reserved.id, { scope: "project", repo: WEB }, ctx())).includes("E-SKILL-RESERVED-NAME"));
  const syncedName = project(WEB, "synced", { folder: "synced" });
  assert.ok(codes(planCopy(makeInventory([syncedName]), syncedName.id, { scope: "personal" }, ctx())).includes("E-SKILL-RESERVED-NAME"));

  const plug = makeEntry({ name: "fmt:check", scope: "plugin", plugin: "fmt", root: "/tmp/plugins/fmt/skills", writable: false });
  assert.ok(codes(planDisable(makeInventory([plug]), plug.id, { in: "personal", via: "override" }, ctx())).includes("E-SKILL-OVERRIDE-UNSUPPORTED"));
  assert.ok(codes(planEnable(makeInventory([plug]), plug.id, { in: "personal" }, ctx())).includes("E-SKILL-OVERRIDE-UNSUPPORTED"));

  // Same place: nothing to move.
  const here = project(WEB, "deploy");
  assert.ok(codes(planMove(makeInventory([here]), here.id, { scope: "project", repo: WEB }, ctx())).includes("E-SKILL-EXISTS"));
});

test("T-SKL-31 a linked skill folder or one holding a link cannot be moved; disable by override still works", () => {
  const linked = personal("deploy", { linkedTo: "/elsewhere/deploy" });
  assert.ok(codes(planMove(makeInventory([linked]), linked.id, { scope: "project", repo: WEB }, ctx())).includes("E-SKILL-LINK"));
  const inner = personal("lint", { hasLinks: true });
  assert.ok(codes(planCopy(makeInventory([inner]), inner.id, { scope: "project", repo: WEB }, ctx())).includes("E-SKILL-LINK"));
  assert.ok(codes(planDisable(makeInventory([inner]), inner.id, { in: "personal", via: "archive" }, ctx())).includes("E-SKILL-LINK"));
  const d = planDisable(makeInventory([linked]), linked.id, { in: "personal", via: "override" }, ctx());
  assert.equal(d.blocked, false);
  assert.equal(d.steps.length, 1);
});

test("T-SKL-34 E-SKILL-LONG-PATH on win32 and E-SKILL-TOO-LARGE", () => {
  const deep = `${"x".repeat(120)}/${"y".repeat(120)}.md`;
  const e = personal("deploy", { files: [{ path: deep, size: 1, hash: hash("1"), rawHash: hash("1") }] });
  const win = planCopy(makeInventory([e]), e.id, { scope: "project", repo: WEB }, ctx(fakeEnv("win32")));
  assert.ok(codes(win).includes("E-SKILL-LONG-PATH"));
  const lin = planCopy(makeInventory([e]), e.id, { scope: "project", repo: WEB }, ctx(fakeEnv("linux")));
  assert.ok(!codes(lin).includes("E-SKILL-LONG-PATH"));

  const big = personal("big", { bytes: MAX_SKILL_BYTES + 1 });
  assert.ok(codes(planCopy(makeInventory([big]), big.id, { scope: "project", repo: WEB }, ctx())).includes("E-SKILL-TOO-LARGE"));
  const many = personal("many", { files: Array.from({ length: MAX_SKILL_FILES + 1 }, (_, i) => ({ path: `f${i}`, size: 1, hash: hash("1"), rawHash: hash("1") })) });
  assert.ok(codes(planMove(makeInventory([many]), many.id, { scope: "project", repo: WEB }, ctx())).includes("E-SKILL-TOO-LARGE"));
  const unhashed = personal("raw", { rawHash: null, hash: null });
  assert.ok(codes(planDisable(makeInventory([unhashed]), unhashed.id, { in: "personal", via: "archive" }, ctx())).includes("E-SKILL-TOO-LARGE"));
});

test("T-SKL-35 --replace plans a full backup of the replaced folder; refused when that folder is not writable", () => {
  const e = personal("deploy");
  const old = project(WEB, "deploy");
  const p = planMove(makeInventory([e, old]), e.id, { scope: "project", repo: WEB }, ctx(fakeEnv(), true));
  assert.equal(p.blocked, false, JSON.stringify(p.diagnostics));
  assert.deepEqual(
    p.steps.map((s) => s.op),
    ["backup-dir", "copy-dir", "delete-dir", "verify", "backup-dir", "delete-dir"],
  );
  assert.deepEqual(p.steps[0], { op: "backup-dir", from: old.dir, to: backupDir(fakeEnv(), "r1", old.id), hash: hash("b") });
  assert.ok(p.entries.includes(old.id));

  const without = planMove(makeInventory([e, old]), e.id, { scope: "project", repo: WEB }, ctx());
  assert.ok(codes(without).includes("E-SKILL-EXISTS"));

  const ro = project(WEB, "deploy", { writable: false });
  assert.ok(codes(planCopy(makeInventory([e, ro]), e.id, { scope: "project", repo: WEB }, ctx(fakeEnv(), true))).includes("E-SKILL-READONLY"));
  const otherFolder = project(WEB, "deploy", { folder: "deploy-old", dir: `${WEB}/.claude/skills/deploy-old` });
  assert.ok(codes(planCopy(makeInventory([e, otherFolder]), e.id, { scope: "project", repo: WEB }, ctx(fakeEnv(), true))).includes("E-SKILL-EXISTS"), "--replace only replaces the same folder");
});

test("T-SKL-36 W-SKILL-OVERRIDE-MASKED and W-SKILL-PROMOTE-SHADOWS", () => {
  const e = project(WEB, "deploy");
  const inv = makeInventory([e], [{ file: `${WEB}/.claude/settings.local.json`, level: "project-local", repo: WEB, values: { deploy: "on" } }]);
  const p = planDisable(inv, e.id, { in: "personal", via: "override" }, ctx());
  assert.ok(codes(p).includes("W-SKILL-OVERRIDE-MASKED"));
  assert.equal(p.blocked, false);
  const managed = makeInventory([e], [{ file: "/tmp/managed/managed-settings.json", level: "managed", values: { deploy: "on" } }]);
  assert.ok(codes(planDisable(managed, e.id, { in: "project", via: "override" }, ctx())).includes("W-SKILL-OVERRIDE-MASKED"));

  const sibling = project(API, "deploy");
  const promote = planCopy(makeInventory([e, sibling]), e.id, { scope: "personal" }, ctx());
  assert.ok(codes(promote).includes("W-SKILL-PROMOTE-SHADOWS"));
  assert.match(promote.diagnostics.find((d) => d.code === "W-SKILL-PROMOTE-SHADOWS")?.message ?? "", /todo-api/);
});
