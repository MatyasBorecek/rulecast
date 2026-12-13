// S9 resolution tests: T-SKL-03 (design §17.5).
import assert from "node:assert/strict";
import { test } from "node:test";
import { findEntry, resolve } from "../../src/skills/resolve.js";
import type { OverrideLayer } from "../../src/skills/model.js";
import { isSkillsError } from "../../src/skills/errors.js";
import { makeEntry, makeInventory } from "../helpers/skills.js";

const REPO = "/tmp/work/acme-web";
const projectRoot = `${REPO}/.claude/skills`;
const repos = [{ id: "r1", root: REPO, via: "cwd" as const, isGit: true }];
const invOf = (entries: Parameters<typeof makeInventory>[0], layers: OverrideLayer[] = []) => makeInventory(entries, layers, { repos });

test("T-SKL-03 precedence is managed > personal > project, losers are shadowed", () => {
  const managed = makeEntry({ name: "deploy", scope: "managed", root: "/tmp/managed/.claude/skills", writable: false });
  const personal = makeEntry({ name: "deploy", scope: "personal" });
  const project = makeEntry({ name: "deploy", scope: "project", root: projectRoot, repo: REPO });
  const inv = invOf([project, personal, managed]);
  const res = resolve(inv, REPO);
  const r = res.skills.find((s) => s.name === "deploy");
  assert.ok(r);
  assert.equal(r.winner, managed.id);
  assert.deepEqual(r.shadowed, [personal.id, project.id]);
  assert.ok(res.diagnostics.some((d) => d.code === "W-SKILL-SHADOWED"));
});

test("T-SKL-03 without a managed copy personal beats project", () => {
  const personal = makeEntry({ name: "lint", scope: "personal" });
  const project = makeEntry({ name: "lint", scope: "project", root: projectRoot, repo: REPO });
  const res = resolve(invOf([project, personal]), REPO);
  assert.equal(res.skills.find((s) => s.name === "lint")?.winner, personal.id);
});

test("T-SKL-03 a skill shadows a command of the same name in the same scope", () => {
  const skill = makeEntry({ name: "ship", scope: "personal" });
  const command = makeEntry({ name: "ship", scope: "personal", kind: "command", root: "/tmp/home/.claude/commands", dir: "/tmp/home/.claude/commands/ship.md" });
  const res = resolve(makeInventory([command, skill]), REPO);
  const r = res.skills.find((s) => s.name === "ship");
  assert.equal(r?.winner, skill.id);
  assert.deepEqual(r?.shadowed, [command.id]);
  assert.ok(res.diagnostics.some((d) => d.code === "I-SKILL-COMMAND-SHADOWED"));
  assert.ok(!res.diagnostics.some((d) => d.code === "W-SKILL-SHADOWED"));
});

test("T-SKL-03 a project skill of another repo is not in the view", () => {
  const other = makeEntry({ name: "only-there", scope: "project", root: "/tmp/work/todo-api/.claude/skills", repo: "/tmp/work/todo-api" });
  const res = resolve(makeInventory([other]), REPO);
  assert.ok(!res.skills.some((s) => s.name === "only-there"));
});

test("T-SKL-03 disabled plugins are excluded and nested skills keep their namespaced name", () => {
  const off = makeEntry({ name: "p:run", scope: "plugin", plugin: "p", enabled: false, root: "/tmp/p/skills" });
  const nested = makeEntry({ name: "apps/web:deploy", scope: "project", root: `${REPO}/apps/web/.claude/skills`, repo: REPO, namespace: "apps/web" });
  const res = resolve(invOf([off, nested]), REPO);
  assert.ok(!res.skills.some((s) => s.name === "p:run"));
  const n = res.skills.find((s) => s.name === "apps/web:deploy");
  assert.ok(n);
  assert.equal(n.winner, nested.id);
});

test("T-SKL-03 overrides: managed restricts, project-local beats project beats personal", () => {
  const e = makeEntry({ name: "deploy", scope: "personal" });
  const layer = (level: OverrideLayer["level"], value: string, repo?: string): OverrideLayer => ({
    file: `/tmp/${level}.json`,
    level,
    ...(repo ? { repo } : {}),
    values: { deploy: value as never },
  });
  const pick = (layers: OverrideLayer[]) => resolve(invOf([e], layers), REPO).skills[0];
  assert.equal(pick([layer("personal", "off")])?.override, "off");
  assert.equal(pick([layer("personal", "off"), layer("project", "name-only", REPO)])?.override, "name-only");
  assert.equal(pick([layer("project", "name-only", REPO), layer("project-local", "user-invocable-only", REPO)])?.override, "user-invocable-only");
  assert.equal(pick([layer("managed", "off"), layer("project-local", "on", REPO)])?.override, "off");
  assert.equal(pick([layer("managed", "off"), layer("project-local", "on", REPO)])?.visibility, "hidden");
  assert.equal(pick([layer("personal", "user-invocable-only")])?.visibility, "user-only");
  assert.equal(pick([layer("personal", "name-only")])?.visibility, "name-only");
});

test("T-SKL-03 findEntry: id, winner by name, ambiguity and not found", () => {
  const a = makeEntry({ name: "same", scope: "project", root: `${REPO}/.claude/skills`, repo: REPO });
  const b = makeEntry({ name: "same", scope: "project", root: "/tmp/work/todo-api/.claude/skills", repo: "/tmp/work/todo-api" });
  const inv = invOf([a, b]);
  const res = resolve(inv, "/tmp/elsewhere");
  assert.equal(findEntry(inv, res, a.id).id, a.id);
  try {
    findEntry(inv, res, "same");
    assert.fail("should be ambiguous");
  } catch (err) {
    assert.ok(isSkillsError(err));
    assert.equal((err as { code: string }).code, "E-SKILL-AMBIGUOUS");
  }
  try {
    findEntry(inv, res, "nope");
    assert.fail("should be missing");
  } catch (err) {
    assert.equal((err as { code: string }).code, "E-SKILL-NOT-FOUND");
  }
  const inView = resolve(inv, REPO);
  assert.equal(findEntry(inv, inView, "same").id, a.id);
});
