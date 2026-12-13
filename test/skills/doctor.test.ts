// S9 doctor tests (design §17.7, §17.8): duplicate/drift grouping, entry diagnostics, budget finding.
import assert from "node:assert/strict";
import { test } from "node:test";
import { cost } from "../../src/skills/cost.js";
import { addBudgetFinding, doctor } from "../../src/skills/doctor.js";
import { resolve } from "../../src/skills/resolve.js";
import { makeEntry, makeInventory } from "../helpers/skills.js";

const REPO = "/tmp/work/acme-web";
const H1 = `sha256:${"1".repeat(64)}`;
const H2 = `sha256:${"2".repeat(64)}`;

test("doctor reports identical copies as I-SKILL-DUPLICATE and different ones as W-SKILL-DRIFT", () => {
  const a = makeEntry({ name: "deploy", scope: "personal", hash: H1 });
  const b = makeEntry({ name: "deploy", scope: "project", root: `${REPO}/.claude/skills`, repo: REPO, hash: H1 });
  const c = makeEntry({ name: "lint", scope: "personal", hash: H1 });
  const d = makeEntry({ name: "lint", scope: "project", root: `${REPO}/.claude/skills`, repo: REPO, hash: H2 });
  const inv = makeInventory([a, b, c, d], [], { repos: [{ id: "r1", root: REPO, via: "cwd", isGit: true }] });
  const rep = doctor(inv, resolve(inv, REPO));
  const codes = rep.findings.map((f) => f.code);
  assert.ok(codes.includes("I-SKILL-DUPLICATE"));
  assert.ok(codes.includes("W-SKILL-DRIFT"));
  assert.equal(rep.counts.warning, rep.findings.filter((f) => f.severity === "warning").length);
  assert.equal(rep.counts.info, rep.findings.filter((f) => f.severity === "info").length);
  assert.equal(rep.counts.error, 0);
});

test("doctor carries entry diagnostics with the entry id", () => {
  const e = makeEntry({
    name: "odd",
    diagnostics: [{ code: "W-SKILL-NO-DESCRIPTION", severity: "warning", message: "no description" }],
  });
  const inv = makeInventory([e]);
  const rep = doctor(inv, resolve(inv, REPO));
  const f = rep.findings.find((x) => x.code === "W-SKILL-NO-DESCRIPTION");
  assert.equal(f?.entry, e.id);
});

test("doctor adds W-SKILL-BUDGET only over the budget", () => {
  const e = makeEntry({ name: "big", description: "x".repeat(900) });
  const inv = makeInventory([e]);
  const res = resolve(inv, REPO);
  const small = cost(inv, res, 200_000, { fraction: 0.01, maxDescChars: 1536, budgetSource: "default" });
  assert.ok(!addBudgetFinding(doctor(inv, res), small).findings.some((f) => f.code === "W-SKILL-BUDGET"));
  const tight = cost(inv, res, 200_000, { fraction: 0.01, charBudget: 100, maxDescChars: 1536, budgetSource: "env" });
  assert.ok(addBudgetFinding(doctor(inv, res), tight).findings.some((f) => f.code === "W-SKILL-BUDGET"));
});
