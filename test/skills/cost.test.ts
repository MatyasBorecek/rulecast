// S9 cost tests: T-SKL-09 (design §17.7).
import assert from "node:assert/strict";
import { test } from "node:test";
import { cost } from "../../src/skills/cost.js";
import { resolve } from "../../src/skills/resolve.js";
import { readBudget } from "../../src/skills/settings.js";
import { makeClaudeHome, makeEntry, makeInventory, tmpSkillsEnv } from "../helpers/skills.js";

const REPO = "/tmp/work/acme-web";
const DEF = { fraction: 0.01, maxDescChars: 1536, budgetSource: "default" as const };

test("T-SKL-09 budget is fraction x context x 4 by default and marked estimated", () => {
  const inv = makeInventory([makeEntry({ name: "ab", description: "cdef" })]);
  const r = cost(inv, resolve(inv, REPO), 200_000, DEF);
  assert.equal(r.budgetChars, 8000);
  assert.equal(r.budgetSource, "default");
  assert.equal(r.budgetEstimated, true);
  assert.equal(r.usedChars, 4);
  assert.equal(r.usedTokens, 1);
  assert.equal(r.overBudget, false);
  assert.equal(r.lines[0]?.tokens, 1);
});

test("T-SKL-09 an env char budget is exact and replaces the fraction", () => {
  const inv = makeInventory([makeEntry({ name: "ab", description: "x".repeat(50) })]);
  const r = cost(inv, resolve(inv, REPO), 200_000, { ...DEF, charBudget: 40, budgetSource: "env" });
  assert.equal(r.budgetChars, 40);
  assert.equal(r.budgetEstimated, false);
  assert.equal(r.overBudget, true);
});

test("T-SKL-09 capped entries are counted at the cap", () => {
  const e = makeEntry({ name: "long", description: "y".repeat(3000), listingChars: 1536, listingCapped: true, frontmatter: { name: "long", description: "y".repeat(3000) } });
  const inv = makeInventory([e]);
  const r = cost(inv, resolve(inv, REPO), 200_000, DEF);
  assert.equal(r.lines[0]?.listingChars, 1536);
  assert.equal(r.lines[0]?.capped, true);
  const r2 = cost(inv, resolve(inv, REPO), 200_000, { ...DEF, maxDescChars: 100 });
  assert.equal(r2.lines[0]?.listingChars, 100);
});

test("T-SKL-09 hidden and user-only entries cost nothing; lines are sorted by size", () => {
  const small = makeEntry({ name: "a", description: "x" });
  const big = makeEntry({ name: "b", description: "x".repeat(40) });
  const userOnly = makeEntry({ name: "c", description: "x".repeat(99), userInvocable: true, modelInvocable: false });
  const inv = makeInventory([small, big, userOnly]);
  const r = cost(inv, resolve(inv, REPO), 200_000, DEF);
  assert.deepEqual(r.lines.map((l) => l.name).slice(0, 2), ["b", "a"]);
  assert.equal(r.lines.find((l) => l.name === "c")?.listingChars ?? 0, 0);
});

test("T-SKL-09 readBudget: defaults, settings fraction and cap, env budget", async (t) => {
  const e = await tmpSkillsEnv();
  t.after(() => e.cleanup());
  const d = await readBudget(e.skills, {});
  assert.deepEqual([d.fraction, d.maxDescChars, d.budgetSource, d.charBudget], [0.01, 1536, "default", undefined]);
  await makeClaudeHome(e, { "settings.json": JSON.stringify({ skillListingBudgetFraction: 0.02, skillListingMaxDescChars: 300 }) });
  const s = await readBudget(e.skills, {});
  assert.deepEqual([s.fraction, s.maxDescChars, s.budgetSource], [0.02, 300, "settings"]);
  const v = await readBudget(e.skills, { SLASH_COMMAND_TOOL_CHAR_BUDGET: "5000" });
  assert.deepEqual([v.charBudget, v.budgetSource], [5000, "env"]);
});

test("T-SKL-09 nested skills below the cwd are not part of the listing", () => {
  const nested = makeEntry({ name: "apps/web:deploy", scope: "project", root: `${REPO}/apps/web/.claude/skills`, repo: REPO, namespace: "apps/web", description: "x".repeat(30) });
  const inv = makeInventory([nested], [], { repos: [{ id: "r1", root: REPO, via: "cwd", isGit: true }] });
  const r = cost(inv, resolve(inv, REPO), 200_000, DEF);
  assert.equal(r.usedChars, 0);
});
