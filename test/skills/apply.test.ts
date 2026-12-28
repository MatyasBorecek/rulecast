// S10: crash-safe apply on real temp folders (design §17.9, §17.10). Never touches the real ~/.claude.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, open, readdir, readFile, rename, stat, symlink, writeFile } from "node:fs/promises";
import { basename, join, posix } from "node:path";
import { test, type TestContext } from "node:test";
import { TMP_PREFIX } from "../../src/engine/fsx.js";
import { journalFile } from "../../src/skills/env.js";
import { isSkillsError } from "../../src/skills/errors.js";
import { skillRawTreeHash } from "../../src/skills/hash.js";
import { listRuns, readJournal } from "../../src/skills/journal.js";
import type { Inventory, OverrideLayer, PlanContext, SkillEntry, SkillPlan } from "../../src/skills/model.js";
import { toNative } from "../../src/skills/paths.js";
import {
  applyPlan,
  applyTestHooks,
  archivedEntry,
  checkPlan,
  findArchived,
  recoverRuns,
  scanTree,
  SimulatedCrash,
  treeHash,
} from "../../src/skills/apply.js";
import { backupDir, planCopy, planDisable, planEnable, planMove, planRestore } from "../../src/skills/plan.js";
import { overrideInText, readOverrideRecord } from "../../src/skills/settings-write.js";
import { makeEntry, makeInventory, posixOf, skillMd, tmpSkillsEnv, type TmpSkillsEnv } from "../helpers/skills.js";

/* Helpers (duplicated here on purpose: test files do not import each other). */

interface Setup {
  t: TmpSkillsEnv;
  repoN: string;
  repo: string;
  personalN: string;
  projectN: string;
}

async function setup(): Promise<Setup> {
  const t = await tmpSkillsEnv();
  const repoN = join(t.root, "acme-web");
  const projectN = join(repoN, ".claude", "skills");
  const personalN = join(t.claudeHome, "skills");
  await mkdir(projectN, { recursive: true });
  await mkdir(personalN, { recursive: true });
  return { t, repoN, repo: posixOf(repoN), personalN, projectN };
}

async function addSkill(rootN: string, folder: string, files: Record<string, string | Uint8Array> = { "SKILL.md": skillMd(folder, `Runs ${folder}.`) }): Promise<string> {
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
  const folder = basename(dirN);
  const linked = tree?.links.includes(".") ?? false;
  return makeEntry({
    name: folder,
    folder,
    scope,
    root: posix.dirname(dir),
    dir,
    ...(repo ? { repo } : {}),
    files: (tree?.files ?? []).map((f) => ({ path: f.path, size: f.size, hash: f.rawHash, rawHash: f.rawHash })),
    bytes: tree?.bytes ?? 0,
    rawHash: tree && !tree.links.length ? skillRawTreeHash(tree.items) : null,
    hasLinks: (tree?.links.length ?? 0) > 0,
    ...(linked ? { linkedTo: "elsewhere" } : {}),
  });
}

const inventory = (s: Setup, entries: SkillEntry[], overrides: OverrideLayer[] = []): Inventory => makeInventory(entries, overrides, { claudeHome: s.t.skills.claudeHome });
const ctx = (s: Setup, runId: string, replace = false): PlanContext => ({ env: s.t.skills, runId, replace });
const check = (s: Setup, plan: SkillPlan, inv: Inventory, extra: { cwds?: string[]; allowTracked?: boolean } = {}) =>
  checkPlan(plan, inv, s.t.skills, { cwds: extra.cwds ?? [s.t.root], allowTracked: extra.allowTracked ?? false });
const codes = (p: SkillPlan) => p.diagnostics.map((d) => d.code);
const exists = (native: string) => lstat(native).then(() => true, () => false);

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
      } else if (st.isFile()) out.set(r, createHash("sha256").update(await readFile(p)).digest("hex"));
      else out.set(r, "other");
    }
  };
  await walk(native, "");
  return out;
}

async function leftovers(native: string): Promise<string[]> {
  return [...(await snapshot(native)).keys()].filter((k) => k.split("/").some((part) => part.startsWith(TMP_PREFIX)));
}

const settingsValue = async (fileN: string, name: string) => overrideInText(await readFile(fileN, "utf8"), name);

/* Tests */

test("T-SKL-11 move personal -> project and back: journal done, backup kept, source gone", async () => {
  const s = await setup();
  try {
    const srcN = await addSkill(s.personalN, "deploy", { "SKILL.md": skillMd("deploy", "Deploys acme-web."), "scripts/run.sh": "echo run\n" });
    const e = await entryOf(srcN, "personal");
    const inv = inventory(s, [e]);
    const plan = await check(s, planMove(inv, e.id, { scope: "project", repo: s.repo }, ctx(s, "r1")), inv);
    assert.equal(plan.blocked, false, JSON.stringify(plan.diagnostics));
    const res = await applyPlan(plan, s.t.skills);
    assert.ok(res.ok, JSON.stringify(res.failed));
    const targetN = join(s.projectN, "deploy");
    assert.equal(await treeHash(targetN), e.rawHash);
    assert.equal(await exists(srcN), false);
    assert.equal((await readJournal(s.t.skills, "r1")).state, "done");
    assert.equal(await treeHash(toNative(backupDir(s.t.skills, "r1", e.id))), e.rawHash);
    assert.deepEqual(await leftovers(s.t.root), []);

    const back = await entryOf(targetN, "project", s.repo);
    const inv2 = inventory(s, [back]);
    const plan2 = await check(s, planMove(inv2, back.id, { scope: "personal" }, ctx(s, "r2")), inv2);
    assert.equal(plan2.blocked, false, JSON.stringify(plan2.diagnostics));
    assert.ok((await applyPlan(plan2, s.t.skills)).ok);
    assert.equal(await treeHash(srcN), e.rawHash);
    assert.equal(await exists(targetN), false);
    assert.deepEqual(await leftovers(s.t.root), []);
  } finally {
    await s.t.cleanup();
  }
});

test("T-SKL-12 copy keeps raw bytes and the exec bit; a tampered staging copy fails with E-SKILL-VERIFY", async () => {
  const s = await setup();
  try {
    const crlf = "---\r\nname: deploy\r\ndescription: Deploys.\r\n---\r\n\r\nStep one.\r\n";
    const srcN = await addSkill(s.personalN, "deploy", { "SKILL.md": crlf, "run.sh": "#!/bin/sh\necho run\n", "data.bin": new Uint8Array([0, 255, 13, 10, 13]) });
    if (process.platform !== "win32") await chmod(join(srcN, "run.sh"), 0o755);
    const e = await entryOf(srcN, "personal");
    const inv = inventory(s, [e]);
    const plan = await check(s, planCopy(inv, e.id, { scope: "project", repo: s.repo }, ctx(s, "r1")), inv);
    assert.ok((await applyPlan(plan, s.t.skills)).ok);
    const targetN = join(s.projectN, "deploy");
    assert.equal(await readFile(join(targetN, "SKILL.md"), "utf8"), crlf);
    assert.deepEqual(await readFile(join(targetN, "data.bin")), Buffer.from([0, 255, 13, 10, 13]));
    if (process.platform !== "win32") assert.ok(((await stat(join(targetN, "run.sh"))).mode & 0o111) !== 0, "exec bit kept");
    assert.equal(await treeHash(srcN), e.rawHash, "source kept on copy");

    const s2 = await setup();
    try {
      const src2 = await addSkill(s2.personalN, "deploy", { "SKILL.md": crlf });
      const e2 = await entryOf(src2, "personal");
      const inv2 = inventory(s2, [e2]);
      const p2 = await check(s2, planCopy(inv2, e2.id, { scope: "project", repo: s2.repo }, ctx(s2, "r1")), inv2);
      applyTestHooks.afterStage = async (staging) => writeFile(join(staging, "SKILL.md"), "tampered\n");
      const res = await applyPlan(p2, s2.t.skills);
      assert.equal(res.ok, false);
      assert.equal(res.failed?.code, "E-SKILL-VERIFY");
      assert.equal((await readJournal(s2.t.skills, "r1")).state, "rolled-back");
      assert.equal(await exists(join(s2.projectN, "deploy")), false);
      assert.deepEqual(await leftovers(s2.t.root), []);
    } finally {
      delete applyTestHooks.afterStage;
      await s2.t.cleanup();
    }
  } finally {
    await s.t.cleanup();
  }
});

test("T-SKL-13 disable/enable by override in settings.json and settings.local.json; a user edit is kept", async () => {
  const s = await setup();
  try {
    const settingsN = join(s.t.claudeHome, "settings.json");
    const settings = posixOf(settingsN);
    await writeFile(settingsN, '{\n  "skillOverrides": {\n    "deploy": "name-only"\n  }\n}\n');
    const srcN = await addSkill(s.personalN, "deploy");
    const e = await entryOf(srcN, "personal");

    let inv = inventory(s, [e], [{ file: settings, level: "personal", values: { deploy: "name-only" } }]);
    let plan = await check(s, planDisable(inv, e.id, { in: "personal", via: "override" }, ctx(s, "r1")), inv);
    assert.ok((await applyPlan(plan, s.t.skills)).ok);
    assert.equal(await settingsValue(settingsN, "deploy"), "off");

    inv = inventory(s, [e], [{ file: settings, level: "personal", values: { deploy: "off" } }]);
    plan = await check(s, planEnable(inv, e.id, { in: "personal" }, ctx(s, "r2")), inv);
    assert.ok((await applyPlan(plan, s.t.skills)).ok);
    assert.equal(await settingsValue(settingsN, "deploy"), "name-only", "the previous value is restored");
    assert.equal(await readOverrideRecord(s.t.skills, settings, "deploy"), undefined);

    // Project: settings.local.json is created, then the key is removed again.
    const projN = await addSkill(s.projectN, "lint");
    const pe = await entryOf(projN, "project", s.repo);
    const localN = join(s.repoN, ".claude", "settings.local.json");
    inv = inventory(s, [pe]);
    plan = await check(s, planDisable(inv, pe.id, { in: "project", via: "override" }, ctx(s, "r3")), inv);
    assert.ok((await applyPlan(plan, s.t.skills)).ok);
    assert.equal(await settingsValue(localN, "lint"), "off");
    inv = inventory(s, [pe], [{ file: posixOf(localN), level: "project-local", repo: s.repo, values: { lint: "off" } }]);
    plan = await check(s, planEnable(inv, pe.id, { in: "project" }, ctx(s, "r4")), inv);
    assert.ok((await applyPlan(plan, s.t.skills)).ok);
    assert.equal(await settingsValue(localN, "lint"), null);

    // A user edit between disable and enable wins: W-OVERRIDE-CHANGED, nothing written.
    inv = inventory(s, [e], [{ file: settings, level: "personal", values: { deploy: "name-only" } }]);
    plan = await check(s, planDisable(inv, e.id, { in: "personal", via: "override" }, ctx(s, "r5")), inv);
    assert.ok((await applyPlan(plan, s.t.skills)).ok);
    const edited = '{\n  "skillOverrides": {\n    "deploy": "on"\n  }\n}\n';
    await writeFile(settingsN, edited);
    inv = inventory(s, [e], [{ file: settings, level: "personal", values: { deploy: "off" } }]);
    plan = await check(s, planEnable(inv, e.id, { in: "personal" }, ctx(s, "r6")), inv);
    assert.ok(codes(plan).includes("W-OVERRIDE-CHANGED"));
    assert.equal(plan.steps.length, 0);
    assert.equal(await readFile(settingsN, "utf8"), edited);

    // Name-wide warning when another entry shares the name.
    const twin = await entryOf(await addSkill(s.projectN, "deploy"), "project", s.repo);
    inv = inventory(s, [e, twin]);
    assert.ok(codes(planDisable(inv, e.id, { in: "personal", via: "override" }, ctx(s, "r7"))).includes("W-SKILL-OVERRIDE-NAME-WIDE"));
  } finally {
    await s.t.cleanup();
  }
});

test("T-SKL-14 disable --via archive, then enable from the archive", async () => {
  const s = await setup();
  try {
    const srcN = await addSkill(s.personalN, "deploy");
    const e = await entryOf(srcN, "personal");
    const inv = inventory(s, [e]);
    const plan = await check(s, planDisable(inv, e.id, { in: "personal", via: "archive" }, ctx(s, "r1")), inv);
    assert.ok((await applyPlan(plan, s.t.skills)).ok);
    assert.equal(await exists(srcN), false);
    const recs = await findArchived(s.t.skills, "DEPLOY");
    assert.equal(recs.length, 1);
    const ae = await archivedEntry(s.t.skills, recs[0] as (typeof recs)[number]);
    assert.equal(ae.rawHash, e.rawHash);

    const inv2 = inventory(s, [ae]);
    const en = await check(s, planEnable(inv2, ae.id, { in: "personal" }, ctx(s, "r2")), inv2);
    assert.equal(en.blocked, false, JSON.stringify(en.diagnostics));
    assert.ok((await applyPlan(en, s.t.skills)).ok);
    assert.equal(await treeHash(srcN), e.rawHash);
    assert.deepEqual(await findArchived(s.t.skills, "deploy"), []);
    assert.deepEqual(await leftovers(s.t.root), []);
  } finally {
    await s.t.cleanup();
  }
});

test("T-SKL-15 restore lists runs, puts a backup back, never overwrites; unknown run is refused", async () => {
  const s = await setup();
  try {
    const srcN = await addSkill(s.personalN, "deploy");
    const e = await entryOf(srcN, "personal");
    const inv = inventory(s, [e]);
    assert.ok((await applyPlan(await check(s, planMove(inv, e.id, { scope: "project", repo: s.repo }, ctx(s, "r1")), inv), s.t.skills)).ok);

    const r1 = await readJournal(s.t.skills, "r1");
    const restore = await check(s, planRestore(r1, ctx(s, "r2")), inv);
    assert.equal(restore.blocked, false, JSON.stringify(restore.diagnostics));
    assert.ok((await applyPlan(restore, s.t.skills)).ok);
    assert.equal(await treeHash(srcN), e.rawHash);
    assert.equal(await treeHash(join(s.projectN, "deploy")), e.rawHash, "the moved copy is left alone");

    const again = await check(s, planRestore(r1, ctx(s, "r3")), inv);
    assert.ok(again.blocked);
    assert.ok(codes(again).includes("E-SKILL-EXISTS"));

    const runs = await listRuns(s.t.skills);
    assert.deepEqual(runs.runs.map((r) => r.runId).sort(), ["r1", "r2"]);
    assert.ok(runs.runs.every((r) => r.state === "done"));
    await assert.rejects(readJournal(s.t.skills, "nope"), (err: unknown) => isSkillsError(err) && err.code === "E-RESTORE-UNKNOWN-RUN");
  } finally {
    await s.t.cleanup();
  }
});

test("T-SKL-16 E-SKILL-EXISTS from an on-disk fold-case folder and from the target repo's manifest", async () => {
  const s = await setup();
  try {
    const srcN = await addSkill(s.personalN, "deploy");
    const e = await entryOf(srcN, "personal");
    const inv = inventory(s, [e]);
    await mkdir(join(s.projectN, "DEPLOY"), { recursive: true });
    const p = await check(s, planCopy(inv, e.id, { scope: "project", repo: s.repo }, ctx(s, "r1")), inv);
    assert.ok(p.blocked);
    assert.ok(codes(p).includes("E-SKILL-EXISTS"));
    const res = await applyPlan(p, s.t.skills);
    assert.equal(res.ok, false);

    const s2 = await setup();
    try {
      const src2 = await addSkill(s2.personalN, "deploy");
      const e2 = await entryOf(src2, "personal");
      await mkdir(join(s2.repoN, ".rulecast"), { recursive: true });
      await writeFile(
        join(s2.repoN, ".rulecast", "manifest.json"),
        JSON.stringify({
          schema: 1,
          generation: 1,
          mode: "commit",
          source: { spec: "../rules", kind: "path", resolved: null, treeHash: "" },
          files: { ".claude/skills/deploy/SKILL.md": { kind: "managed", hash: `sha256:${"1".repeat(64)}`, origin: "skills/deploy/SKILL.md" } },
        }),
      );
      const inv2 = inventory(s2, [e2]);
      const p2 = await check(s2, planCopy(inv2, e2.id, { scope: "project", repo: s2.repo }, ctx(s2, "r1")), inv2);
      assert.ok(codes(p2).includes("E-SKILL-EXISTS"), JSON.stringify(p2.diagnostics));
    } finally {
      await s2.t.cleanup();
    }
  } finally {
    await s.t.cleanup();
  }
});

interface CrashCase {
  label: string;
  points: string[];
  run: (s: Setup) => Promise<{ plan: SkillPlan; verify: (s: Setup, state: string) => Promise<void> }>;
}

const crashCases: CrashCase[] = [
  {
    label: "move",
    points: ["state:planned", "state:staged", "rename:verify", "state:committed", "state:backed-up", "rename:delete-dir", "state:source-trashed", "finalize"],
    run: async (s) => {
      const srcN = await addSkill(s.personalN, "deploy", { "SKILL.md": skillMd("deploy"), "notes/a.txt": "a\r\n" });
      const e = await entryOf(srcN, "personal");
      const inv = inventory(s, [e]);
      const plan = await check(s, planMove(inv, e.id, { scope: "project", repo: s.repo }, ctx(s, "r1")), inv);
      return {
        plan,
        verify: async (s2, state) => {
          const targetN = join(s2.projectN, "deploy");
          const atSource = await exists(srcN);
          const atTarget = await exists(targetN);
          assert.equal(atSource !== atTarget, true, `exactly one copy (source ${atSource}, target ${atTarget})`);
          if (state === "done") {
            assert.equal(await treeHash(targetN), e.rawHash);
            assert.equal(await treeHash(toNative(backupDir(s2.t.skills, "r1", e.id))), e.rawHash, "backup kept");
          } else assert.equal(await treeHash(srcN), e.rawHash);
        },
      };
    },
  },
  {
    label: "archive",
    points: ["state:planned", "rename:archive", "state:backed-up", "rename:delete-dir", "state:source-trashed", "finalize"],
    run: async (s) => {
      const srcN = await addSkill(s.personalN, "deploy");
      const e = await entryOf(srcN, "personal");
      const inv = inventory(s, [e]);
      const plan = await check(s, planDisable(inv, e.id, { in: "personal", via: "archive" }, ctx(s, "r1")), inv);
      return {
        plan,
        verify: async (s2, state) => {
          const archived = await findArchived(s2.t.skills, "deploy");
          if (state === "done") {
            assert.equal(await exists(srcN), false);
            assert.equal(archived.length, 1);
          } else {
            assert.equal(await treeHash(srcN), e.rawHash);
            assert.equal(archived.length, 0);
          }
        },
      };
    },
  },
  {
    label: "set-override",
    points: ["state:planned", "state:committed", "finalize"],
    run: async (s) => {
      const settingsN = join(s.t.claudeHome, "settings.json");
      await writeFile(settingsN, '{\n  "skillOverrides": {\n    "deploy": "name-only"\n  }\n}\n');
      const e = await entryOf(await addSkill(s.personalN, "deploy"), "personal");
      const inv = inventory(s, [e], [{ file: posixOf(settingsN), level: "personal", values: { deploy: "name-only" } }]);
      const plan = await check(s, planDisable(inv, e.id, { in: "personal", via: "override" }, ctx(s, "r1")), inv);
      return {
        plan,
        verify: async (s2, state) => {
          assert.equal(await settingsValue(settingsN, "deploy"), state === "done" ? "off" : "name-only");
          if (state === "done") assert.equal((await readOverrideRecord(s2.t.skills, posixOf(settingsN), "deploy"))?.previous, "name-only");
        },
      };
    },
  },
];

test("T-SKL-18 a crash after each journal state converges to one copy plus a backup, with no temp folders left", async () => {
  for (const c of crashCases) {
    for (const at of c.points) {
      const s = await setup();
      try {
        const { plan, verify } = await c.run(s);
        assert.equal(plan.blocked, false, `${c.label}: ${JSON.stringify(plan.diagnostics)}`);
        applyTestHooks.crashAt = at;
        await assert.rejects(applyPlan(plan, s.t.skills), (err: unknown) => err instanceof SimulatedCrash, `${c.label} reaches ${at}`);
        delete applyTestHooks.crashAt;
        const diags = await recoverRuns(s.t.skills);
        assert.ok(diags.some((d) => d.code === "I-SKILL-RECOVERED"), `${c.label}@${at}: recovered`);
        const state = (await readJournal(s.t.skills, "r1")).state;
        assert.ok(state === "done" || state === "rolled-back", `${c.label}@${at}: ${state}`);
        const expectForward = !["state:planned", "state:staged"].includes(at);
        assert.equal(state, expectForward ? "done" : "rolled-back", `${c.label}@${at}`);
        await verify(s, state);
        assert.deepEqual(await leftovers(s.t.root), [], `${c.label}@${at}: no temp folders`);
        assert.deepEqual(await recoverRuns(s.t.skills), [], "a second recovery has nothing to do");
      } finally {
        delete applyTestHooks.crashAt;
        await s.t.cleanup();
      }
    }
  }
});

test("T-SKL-19 planning and checking write nothing (dry run)", async () => {
  const s = await setup();
  try {
    const settingsN = join(s.t.claudeHome, "settings.json");
    await writeFile(settingsN, '{\n  "model": "x"\n}\n');
    const e = await entryOf(await addSkill(s.personalN, "deploy"), "personal");
    const pe = await entryOf(await addSkill(s.projectN, "lint"), "project", s.repo);
    const inv = inventory(s, [e, pe]);
    const before = await snapshot(s.t.root);
    await check(s, planMove(inv, e.id, { scope: "project", repo: s.repo }, ctx(s, "r1")), inv);
    await check(s, planCopy(inv, pe.id, { scope: "personal" }, ctx(s, "r2")), inv);
    await check(s, planDisable(inv, e.id, { in: "personal", via: "archive" }, ctx(s, "r3")), inv);
    await check(s, planDisable(inv, pe.id, { in: "project", via: "override" }, ctx(s, "r4")), inv);
    await check(s, planEnable(inv, e.id, { in: "personal" }, ctx(s, "r5")), inv);
    assert.deepEqual(await snapshot(s.t.root), before);
  } finally {
    await s.t.cleanup();
  }
});

test("T-SKL-20 a source changed after planning, or a tampered plan, is E-SKILL-PLAN-STALE", async () => {
  const s = await setup();
  try {
    const srcN = await addSkill(s.personalN, "deploy");
    const e = await entryOf(srcN, "personal");
    const inv = inventory(s, [e]);
    const plan = await check(s, planMove(inv, e.id, { scope: "project", repo: s.repo }, ctx(s, "r1")), inv);
    await writeFile(join(srcN, "SKILL.md"), skillMd("deploy", "Edited meanwhile."));
    const res = await applyPlan(plan, s.t.skills);
    assert.equal(res.ok, false);
    assert.equal(res.failed?.code, "E-SKILL-PLAN-STALE");
    assert.equal(await exists(toNative(journalFile(s.t.skills, "r1"))), false, "no journal");
    assert.equal(await exists(join(s.projectN, "deploy")), false);

    const e2 = await entryOf(srcN, "personal");
    const inv2 = inventory(s, [e2]);
    const plan2 = await check(s, planMove(inv2, e2.id, { scope: "project", repo: s.repo }, ctx(s, "r2")), inv2);
    const first = plan2.steps[0];
    if (first?.op === "copy-dir") first.to = posixOf(join(s.projectN, "elsewhere"));
    const res2 = await applyPlan(plan2, s.t.skills);
    assert.equal(res2.failed?.code, "E-SKILL-PLAN-STALE");
    assert.match(res2.failed?.message ?? "", /fingerprint/);
    assert.equal(await treeHash(srcN), e2.rawHash);
  } finally {
    await s.t.cleanup();
  }
});

async function tryLink(t: TestContext, target: string, path: string): Promise<boolean> {
  try {
    await symlink(target, path, process.platform === "win32" ? "junction" : "dir");
    return true;
  } catch (err) {
    t.skip(`links not allowed here (${(err as NodeJS.ErrnoException).code})`);
    return false;
  }
}

test("T-SKL-31 a linked skill folder or one holding a link is E-SKILL-LINK; disable by override still works", async (t) => {
  const s = await setup();
  try {
    const real = await addSkill(join(s.t.root, "elsewhere"), "deploy");
    const linkN = join(s.personalN, "deploy");
    if (!(await tryLink(t, real, linkN))) return;
    const e = await entryOf(linkN, "personal");
    const inv = inventory(s, [e]);
    const mv = await check(s, planMove(inv, e.id, { scope: "project", repo: s.repo }, ctx(s, "r1")), inv);
    assert.ok(codes(mv).includes("E-SKILL-LINK"));
    assert.equal((await applyPlan(mv, s.t.skills)).ok, false);
    assert.equal(await exists(join(s.projectN, "deploy")), false);

    const holder = await addSkill(s.personalN, "lint");
    await symlink(real, join(holder, "shared"), process.platform === "win32" ? "junction" : "dir");
    const le = await entryOf(holder, "personal");
    const inv2 = inventory(s, [le]);
    assert.ok(codes(await check(s, planCopy(inv2, le.id, { scope: "project", repo: s.repo }, ctx(s, "r2")), inv2)).includes("E-SKILL-LINK"));

    const settingsN = join(s.t.claudeHome, "settings.json");
    const d = await check(s, planDisable(inv, e.id, { in: "personal", via: "override" }, ctx(s, "r3")), inv);
    assert.equal(d.blocked, false, JSON.stringify(d.diagnostics));
    assert.ok((await applyPlan(d, s.t.skills)).ok);
    assert.equal(await settingsValue(settingsN, "deploy"), "off");
  } finally {
    await s.t.cleanup();
  }
});

test("T-SKL-32 a source file held open is E-SKILL-SOURCE-BUSY and the copy is rolled back", { skip: process.platform !== "win32" && "win32 only" }, async (t) => {
  const s = await setup();
  try {
    // Probe: some Windows setups allow renaming a folder with an open file; then there is nothing to test.
    const probe = await addSkill(join(s.t.root, "probe"), "x");
    const ph = await open(join(probe, "SKILL.md"), "r");
    let renamed = false;
    try {
      await rename(probe, `${probe}-2`);
      renamed = true;
    } catch {
      renamed = false;
    } finally {
      await ph.close();
    }
    if (renamed) {
      t.skip("this system renames folders with open files");
      return;
    }

    const srcN = await addSkill(s.personalN, "deploy");
    const e = await entryOf(srcN, "personal");
    const inv = inventory(s, [e]);
    const plan = await check(s, planMove(inv, e.id, { scope: "project", repo: s.repo }, ctx(s, "r1")), inv);
    const fh = await open(join(srcN, "SKILL.md"), "r");
    let res;
    try {
      res = await applyPlan(plan, s.t.skills);
    } finally {
      await fh.close();
    }
    assert.equal(res.ok, false);
    assert.equal(res.failed?.code, "E-SKILL-SOURCE-BUSY");
    assert.equal(await exists(join(s.projectN, "deploy")), false, "target removed");
    assert.equal(await treeHash(srcN), e.rawHash, "source intact");
    assert.equal((await readJournal(s.t.skills, "r1")).state, "rolled-back");
    assert.deepEqual(await leftovers(s.t.root), []);
  } finally {
    await s.t.cleanup();
  }
});

const hasGit = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

test("T-SKL-33 a tracked folder or settings.local.json is E-SKILL-TRACKED; --allow-tracked downgrades to W-SKILL-TRACKED", { skip: !hasGit && "git not available" }, async () => {
  const s = await setup();
  try {
    const srcN = await addSkill(s.projectN, "deploy");
    const localN = join(s.repoN, ".claude", "settings.local.json");
    await writeFile(localN, "{}\n");
    execFileSync("git", ["init", "-q"], { cwd: s.repoN, stdio: "ignore" });
    execFileSync("git", ["add", "."], { cwd: s.repoN, stdio: "ignore" });
    const e = await entryOf(srcN, "project", s.repo);
    const inv = inventory(s, [e]);
    const mv = await check(s, planMove(inv, e.id, { scope: "personal" }, ctx(s, "r1")), inv);
    assert.ok(mv.blocked);
    assert.ok(codes(mv).includes("E-SKILL-TRACKED"));
    const allowed = await check(s, planMove(inv, e.id, { scope: "personal" }, ctx(s, "r2")), inv, { allowTracked: true });
    assert.equal(allowed.blocked, false, JSON.stringify(allowed.diagnostics));
    assert.ok(codes(allowed).includes("W-SKILL-TRACKED"));

    const d = await check(s, planDisable(inv, e.id, { in: "project", via: "override" }, ctx(s, "r3")), inv);
    assert.ok(codes(d).includes("E-SKILL-TRACKED"));
  } finally {
    await s.t.cleanup();
  }
});

test("T-SKL-34 a working directory inside the source is E-SKILL-CWD", async () => {
  const s = await setup();
  try {
    const srcN = await addSkill(s.personalN, "deploy", { "SKILL.md": skillMd("deploy"), "sub/x.txt": "x" });
    const e = await entryOf(srcN, "personal");
    const inv = inventory(s, [e]);
    const p = await check(s, planMove(inv, e.id, { scope: "project", repo: s.repo }, ctx(s, "r1")), inv, { cwds: [join(srcN, "sub")] });
    assert.ok(p.blocked);
    assert.ok(codes(p).includes("E-SKILL-CWD"));
    // The same directory reached through a link is protected too.
    const link = join(s.t.root, "link");
    await symlink(srcN, link, "junction");
    const q = await check(s, planMove(inv, e.id, { scope: "project", repo: s.repo }, ctx(s, "r2")), inv, { cwds: [join(link, "sub")] });
    assert.ok(codes(q).includes("E-SKILL-CWD"));
  } finally {
    await s.t.cleanup();
  }
});

test("T-SKL-35 --replace backs up both folders before replacing", async () => {
  const s = await setup();
  try {
    const srcN = await addSkill(s.personalN, "deploy", { "SKILL.md": skillMd("deploy", "New version.") });
    const oldN = await addSkill(s.projectN, "deploy", { "SKILL.md": skillMd("deploy", "Old version."), "extra.txt": "old" });
    const e = await entryOf(srcN, "personal");
    const old = await entryOf(oldN, "project", s.repo);
    const inv = inventory(s, [e, old]);
    const refused = await check(s, planMove(inv, e.id, { scope: "project", repo: s.repo }, ctx(s, "r0")), inv);
    assert.ok(codes(refused).includes("E-SKILL-EXISTS"));
    const plan = await check(s, planMove(inv, e.id, { scope: "project", repo: s.repo }, ctx(s, "r1", true)), inv);
    assert.equal(plan.blocked, false, JSON.stringify(plan.diagnostics));
    assert.ok((await applyPlan(plan, s.t.skills)).ok);
    assert.equal(await treeHash(oldN), e.rawHash);
    assert.equal(await exists(srcN), false);
    assert.equal(await treeHash(toNative(backupDir(s.t.skills, "r1", old.id))), old.rawHash, "replaced folder backed up");
    assert.equal(await treeHash(toNative(backupDir(s.t.skills, "r1", e.id))), e.rawHash, "moved folder backed up");
    assert.deepEqual(await leftovers(s.t.root), []);
  } finally {
    await s.t.cleanup();
  }
});
