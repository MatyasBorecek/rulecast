// S10: the write commands through the CLI. `restore` needs no discovery and runs now; the rest wait for S9 (`itest`).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join, posix } from "node:path";
import { test } from "node:test";
import { applyPlan, checkPlan, scanTree, treeHash } from "../../src/skills/apply.js";
import { skillRawTreeHash } from "../../src/skills/hash.js";
import type { SkillEntry } from "../../src/skills/model.js";
import { planMove } from "../../src/skills/plan.js";
import { overrideInText } from "../../src/skills/settings-write.js";
import { itest, makeEntry, makeInventory, posixOf, runSkillsCli, skillMd, tmpSkillsEnv, type TmpSkillsEnv } from "../helpers/skills.js";

/* Helpers (duplicated on purpose: test files do not import each other). */

async function addSkill(rootN: string, folder: string, files: Record<string, string> = { "SKILL.md": skillMd(folder, `Runs ${folder}.`) }): Promise<string> {
  const dir = join(rootN, folder);
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, ...rel.split("/"));
    await mkdir(join(abs, ".."), { recursive: true });
    await writeFile(abs, content);
  }
  return dir;
}

async function entryOf(dirN: string, scope: "personal" | "project", repo?: string): Promise<SkillEntry> {
  const tree = await scanTree(dirN);
  const dir = posixOf(dirN);
  return makeEntry({
    name: basename(dirN),
    folder: basename(dirN),
    scope,
    root: posix.dirname(dir),
    dir,
    ...(repo ? { repo } : {}),
    files: (tree?.files ?? []).map((f) => ({ path: f.path, size: f.size, hash: f.rawHash, rawHash: f.rawHash })),
    bytes: tree?.bytes ?? 0,
    rawHash: tree ? skillRawTreeHash(tree.items) : null,
  });
}

async function snapshot(native: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const walk = async (dir: string, rel: string): Promise<void> => {
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      const p = join(dir, name);
      const r = rel ? `${rel}/${name}` : name;
      const st = await lstat(p);
      if (st.isDirectory()) {
        out.set(r, "dir");
        await walk(p, r);
      } else out.set(r, createHash("sha256").update(await readFile(p)).digest("hex"));
    }
  };
  await walk(native, "");
  return out;
}

const exists = (native: string) => lstat(native).then(() => true, () => false);

interface World {
  t: TmpSkillsEnv;
  repoN: string;
  personalN: string;
  projectN: string;
}

async function world(): Promise<World> {
  const t = await tmpSkillsEnv({ RULECAST_NOW: "2026-03-01T10:00:00.000Z" });
  const repoN = join(t.root, "acme-web");
  const personalN = join(t.claudeHome, "skills");
  const projectN = join(repoN, ".claude", "skills");
  await mkdir(join(repoN, ".git"), { recursive: true });
  await mkdir(projectN, { recursive: true });
  await mkdir(personalN, { recursive: true });
  return { t, repoN, personalN, projectN };
}

/** A finished move run made through the API (no discovery needed). */
async function movedRun(w: World, runId: string): Promise<{ srcN: string; entry: SkillEntry }> {
  const srcN = await addSkill(w.personalN, "deploy");
  const entry = await entryOf(srcN, "personal");
  const inv = makeInventory([entry], [], { claudeHome: w.t.skills.claudeHome });
  const plan = await checkPlan(planMove(inv, entry.id, { scope: "project", repo: posixOf(w.repoN) }, { env: w.t.skills, runId, replace: false }), inv, w.t.skills, {
    cwds: [w.t.root],
    allowTracked: false,
  });
  const res = await applyPlan(plan, w.t.skills);
  assert.ok(res.ok, JSON.stringify(res.failed));
  return { srcN, entry };
}

/* restore: runs now */

test("T-SKL-15 skills restore lists no runs on a fresh state", async () => {
  const w = await world();
  try {
    const json = await runSkillsCli(["skills", "restore", "--json"], { cwd: w.t.root, env: w.t.env });
    assert.equal(json.code, 0, json.stderr);
    assert.deepEqual(json.json, { schema: 1, ok: true, command: "skills restore", data: { runs: [] } });
    const human = await runSkillsCli(["skills", "restore"], { cwd: w.t.root, env: w.t.env });
    assert.equal(human.code, 0);
    assert.match(human.stdout, /no runs recorded/);
  } finally {
    await w.t.cleanup();
  }
});

test("T-SKL-15 skills restore <unknown> exits 2 with E-RESTORE-UNKNOWN-RUN", async () => {
  const w = await world();
  try {
    const r = await runSkillsCli(["skills", "restore", "nope", "--json"], { cwd: w.t.root, env: w.t.env });
    assert.equal(r.code, 2);
    const doc = r.json as { ok: boolean; error: { code: string } };
    assert.equal(doc.ok, false);
    assert.equal(doc.error.code, "E-RESTORE-UNKNOWN-RUN");
  } finally {
    await w.t.cleanup();
  }
});

test("T-SKL-15 T-SKL-19 skills restore <run> --dry-run writes nothing; restore puts the backup back; a second restore is refused", async () => {
  const w = await world();
  try {
    const { srcN, entry } = await movedRun(w, "r1");
    const list = await runSkillsCli(["skills", "restore", "--json"], { cwd: w.t.root, env: w.t.env });
    const runs = (list.json as { data: { runs: Array<{ runId: string; action: string; state: string }> } }).data.runs;
    assert.deepEqual(runs.map((r) => [r.runId, r.action, r.state]), [["r1", "move", "done"]]);
    const human = await runSkillsCli(["skills", "restore"], { cwd: w.t.root, env: w.t.env });
    assert.match(human.stdout, /r1\s+move\s+done/);

    const before = await snapshot(w.t.root);
    const dry = await runSkillsCli(["skills", "restore", "r1", "--dry-run", "--json"], { cwd: w.t.root, env: w.t.env });
    assert.equal(dry.code, 0, dry.stderr);
    const dryDoc = dry.json as { ok: boolean; data: { dryRun: boolean; plan: { action: string; steps: unknown[] } } };
    assert.equal(dryDoc.data.dryRun, true);
    assert.equal(dryDoc.data.plan.action, "restore");
    assert.ok(dryDoc.data.plan.steps.length > 0);
    assert.deepEqual(await snapshot(w.t.root), before, "dry run wrote nothing");

    const run = await runSkillsCli(["skills", "restore", "r1"], { cwd: w.t.root, env: w.t.env });
    assert.equal(run.code, 0, run.stderr);
    assert.match(run.stdout, /done: run /);
    assert.equal(await treeHash(srcN), entry.rawHash);

    const again = await runSkillsCli(["skills", "restore", "r1", "--json"], { cwd: w.t.root, env: w.t.env });
    assert.equal(again.code, 2);
    assert.equal((again.json as { error: { code: string } }).error.code, "E-SKILL-EXISTS");
  } finally {
    await w.t.cleanup();
  }
});

/* move, copy, disable, enable: need S9 discovery */

itest("T-SKL-11 skills move <name> --to project moves the folder and prints the undo hint", async () => {
  const w = await world();
  try {
    const srcN = await addSkill(w.personalN, "deploy");
    const r = await runSkillsCli(["skills", "move", "deploy", "--to", "project"], { cwd: w.repoN, env: w.t.env });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /rulecast skills restore /);
    assert.equal(await exists(srcN), false);
    assert.ok(await exists(join(w.projectN, "deploy", "SKILL.md")));
  } finally {
    await w.t.cleanup();
  }
});

itest("T-SKL-12 skills copy <name> --to personal --json returns a WriteDoc", async () => {
  const w = await world();
  try {
    await addSkill(w.projectN, "lint");
    const r = await runSkillsCli(["skills", "copy", "lint", "--to", "personal", "--json"], { cwd: w.repoN, env: w.t.env });
    assert.equal(r.code, 0, r.stderr);
    const doc = r.json as { ok: boolean; data: { dryRun: boolean; result: { ok: boolean } } };
    assert.equal(doc.data.dryRun, false);
    assert.equal(doc.data.result.ok, true);
    assert.ok(await exists(join(w.personalN, "lint", "SKILL.md")));
    assert.ok(await exists(join(w.projectN, "lint", "SKILL.md")));
  } finally {
    await w.t.cleanup();
  }
});

itest("T-SKL-13 skills disable then enable round-trips settings.json", async () => {
  const w = await world();
  try {
    await addSkill(w.personalN, "deploy");
    const settingsN = join(w.t.claudeHome, "settings.json");
    await writeFile(settingsN, '{\n  "skillOverrides": {\n    "deploy": "name-only"\n  }\n}\n');
    const d = await runSkillsCli(["skills", "disable", "deploy"], { cwd: w.t.root, env: w.t.env });
    assert.equal(d.code, 0, d.stderr);
    assert.equal(overrideInText(await readFile(settingsN, "utf8"), "deploy"), "off");
    const e = await runSkillsCli(["skills", "enable", "deploy"], { cwd: w.t.root, env: w.t.env });
    assert.equal(e.code, 0, e.stderr);
    assert.equal(overrideInText(await readFile(settingsN, "utf8"), "deploy"), "name-only");
  } finally {
    await w.t.cleanup();
  }
});

itest("T-SKL-14 skills disable --via archive then enable brings the folder back", async () => {
  const w = await world();
  try {
    const srcN = await addSkill(w.personalN, "deploy");
    const hash = await treeHash(srcN);
    assert.equal((await runSkillsCli(["skills", "disable", "deploy", "--via", "archive"], { cwd: w.t.root, env: w.t.env })).code, 0);
    assert.equal(await exists(srcN), false);
    assert.equal((await runSkillsCli(["skills", "enable", "deploy"], { cwd: w.t.root, env: w.t.env })).code, 0);
    assert.equal(await treeHash(srcN), hash);
  } finally {
    await w.t.cleanup();
  }
});

itest("T-SKL-19 every write command with --dry-run writes nothing", async () => {
  const w = await world();
  try {
    await addSkill(w.personalN, "deploy");
    await addSkill(w.projectN, "lint");
    const before = await snapshot(w.t.root);
    for (const argv of [
      ["skills", "move", "deploy", "--to", "project", "--dry-run"],
      ["skills", "copy", "lint", "--to", "personal", "--dry-run", "--json"],
      ["skills", "disable", "deploy", "--dry-run"],
      ["skills", "disable", "lint", "--via", "archive", "--dry-run"],
      ["skills", "enable", "deploy", "--dry-run"],
    ]) {
      const r = await runSkillsCli(argv, { cwd: w.repoN, env: w.t.env });
      assert.equal(r.code, 0, `${argv.join(" ")}: ${r.stderr}`);
    }
    assert.deepEqual(await snapshot(w.t.root), before);
  } finally {
    await w.t.cleanup();
  }
});

itest("T-SKL-16 skills move onto an existing name exits 2 with E-SKILL-EXISTS and writes nothing", async () => {
  const w = await world();
  try {
    await addSkill(w.personalN, "deploy");
    await addSkill(w.projectN, "deploy");
    const before = await snapshot(w.t.root);
    const r = await runSkillsCli(["skills", "move", "deploy", "--to", "project", "--json"], { cwd: w.repoN, env: w.t.env });
    assert.equal(r.code, 2);
    assert.equal((r.json as { error: { code: string } }).error.code, "E-SKILL-EXISTS");
    assert.deepEqual(await snapshot(w.t.root), before);
  } finally {
    await w.t.cleanup();
  }
});
