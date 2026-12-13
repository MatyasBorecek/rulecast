// S10: strict, minimal, byte-preserving edits of skillOverrides.<name> (design §17.10 rules 13-15).
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { applyPlan, checkPlan } from "../../src/skills/apply.js";
import { isSkillsError } from "../../src/skills/errors.js";
import { planDisable } from "../../src/skills/plan.js";
import {
  editSettingsText,
  newSettingsText,
  overrideInText,
  readOverrideRecord,
  settingsTestHooks,
  writeSettingsOverride,
} from "../../src/skills/settings-write.js";
import { makeEntry, makeInventory, posixOf, tmpSkillsEnv } from "../helpers/skills.js";

const BOM = "﻿";

const throwsCode = (fn: () => unknown, code: string) =>
  assert.throws(fn, (err: unknown) => isSkillsError(err) && err.code === code, `expected ${code}`);

test("editSettingsText sets, replaces and removes one key, keeping the rest", () => {
  const src = '{\n  "model": "x",\n  "skillOverrides": {\n    "lint": "on"\n  }\n}\n';
  assert.equal(
    editSettingsText(src, "deploy", "off"),
    '{\n  "model": "x",\n  "skillOverrides": {\n    "lint": "on",\n    "deploy": "off"\n  }\n}\n',
  );
  assert.equal(editSettingsText(src, "lint", "name-only"), src.replace('"lint": "on"', '"lint": "name-only"'));
  assert.equal(editSettingsText(src, "lint", null), '{\n  "model": "x",\n  "skillOverrides": {}\n}\n');
  assert.equal(editSettingsText(src, "lint", "on"), src, "same value: text unchanged");
  assert.equal(editSettingsText(src, "deploy", null), src, "removing an absent key: unchanged");
  assert.equal(editSettingsText('{"a":1}', "deploy", "off"), '{"a":1,"skillOverrides":{"deploy":"off"}}');
  assert.equal(editSettingsText("{}", "deploy", "off"), '{"skillOverrides":{"deploy":"off"}}');
  assert.equal(editSettingsText("{}\n", "deploy", "off"), '{\n  "skillOverrides": {\n    "deploy": "off"\n  }\n}\n');
  const two = '{\n  "skillOverrides": {\n    "a": "on",\n    "b": "off",\n    "c": "on"\n  }\n}\n';
  assert.equal(editSettingsText(two, "b", null), '{\n  "skillOverrides": {\n    "a": "on",\n    "c": "on"\n  }\n}\n');
  assert.equal(editSettingsText(two, "c", null), '{\n  "skillOverrides": {\n    "a": "on",\n    "b": "off"\n  }\n}\n');
  assert.equal(overrideInText(two, "b"), "off");
  assert.equal(overrideInText(two, "zzz"), null);
  assert.deepEqual(JSON.parse(newSettingsText("deploy", "off")), { skillOverrides: { deploy: "off" } });
});

test("T-SKL-17 a CRLF + BOM + 4-space file changes in one key only", () => {
  const src = `${BOM}{\r\n    "model": "x",\r\n    "skillOverrides": {\r\n        "lint": "on"\r\n    }\r\n}\r\n`;
  const out = editSettingsText(src, "deploy", "off");
  assert.equal(out, src.replace('"lint": "on"', '"lint": "on",\r\n        "deploy": "off"'));
  assert.ok(out.startsWith(BOM));
  const bare = `${BOM}{\r\n    "model": "x"\r\n}\r\n`;
  assert.equal(
    editSettingsText(bare, "deploy", "off"),
    `${BOM}{\r\n    "model": "x",\r\n    "skillOverrides": {\r\n        "deploy": "off"\r\n    }\r\n}\r\n`,
  );
  assert.equal(overrideInText(out, "deploy"), "off");
});

test("T-SKL-17 comments, duplicate keys and big ints are refused", () => {
  throwsCode(() => editSettingsText('{\n  // note\n  "a": 1\n}\n', "deploy", "off"), "E-SETTINGS-PARSE");
  throwsCode(() => editSettingsText('{"a": 1,}', "deploy", "off"), "E-SETTINGS-PARSE");
  throwsCode(() => editSettingsText('{"a": 1, "a": 2}', "deploy", "off"), "E-SETTINGS-DUPLICATE-KEY");
  throwsCode(() => editSettingsText('{"x": {"skillOverrides": {"d": "on", "d": "off"}}}', "deploy", "off"), "E-SETTINGS-DUPLICATE-KEY");
  throwsCode(() => editSettingsText('{"id": 12345678901234567890}', "deploy", "off"), "E-SETTINGS-ROUNDTRIP");
  throwsCode(() => editSettingsText('{"v": 1.0}', "deploy", "off"), "E-SETTINGS-ROUNDTRIP");
  throwsCode(() => editSettingsText('{"s": "\\u0041"}', "deploy", "off"), "E-SETTINGS-ROUNDTRIP");
  throwsCode(() => editSettingsText('{"skillOverrides": []}', "deploy", "off"), "E-SETTINGS-ROUNDTRIP");
  throwsCode(() => editSettingsText("[]", "deploy", "off"), "E-SETTINGS-PARSE");
});

test("T-SKL-17 a refused settings file is left byte-identical by the write and by apply", async () => {
  const t = await tmpSkillsEnv();
  try {
    const cases = {
      comments: '{\n  // keep me\n  "model": "x"\n}\n',
      duplicate: '{\n  "model": "x",\n  "model": "y"\n}\n',
      bigint: '{\n  "id": 12345678901234567890\n}\n',
    };
    for (const [label, text] of Object.entries(cases)) {
      const dir = join(t.root, label);
      await mkdir(dir, { recursive: true });
      const file = join(dir, "settings.json");
      await writeFile(file, text);
      await assert.rejects(
        writeSettingsOverride(posixOf(file), "deploy", "off", { platform: process.platform, backupNative: join(dir, "backup.json"), tempNative: join(dir, "settings.json.tmp") }),
        (err: unknown) => isSkillsError(err) && err.code.startsWith("E-SETTINGS-"),
      );
      assert.equal(await readFile(file, "utf8"), text, `${label}: unchanged`);
      assert.deepEqual((await readdir(dir)).sort(), ["settings.json"], `${label}: no temp or backup left`);
    }

    // Through the plan: checkPlan blocks, apply refuses, the file stays as it was.
    const settings = join(t.claudeHome, "settings.json");
    await writeFile(settings, cases.comments);
    const e = makeEntry({ name: "deploy", root: `${t.skills.claudeHome}/skills` });
    const inv = makeInventory([e], [], { claudeHome: t.skills.claudeHome });
    const plan = await checkPlan(planDisable(inv, e.id, { in: "personal", via: "override" }, { env: t.skills, runId: "r1", replace: false }), inv, t.skills, {
      cwds: [t.root],
      allowTracked: false,
    });
    assert.ok(plan.blocked);
    assert.ok(plan.diagnostics.some((d) => d.code === "E-SETTINGS-PARSE"));
    const res = await applyPlan(plan, t.skills);
    assert.equal(res.ok, false);
    assert.equal(await readFile(settings, "utf8"), cases.comments);
  } finally {
    await t.cleanup();
  }
});

test("writeSettingsOverride backs up, writes via temp + rename, and reports the previous value", async () => {
  const t = await tmpSkillsEnv();
  try {
    const file = join(t.claudeHome, "settings.json");
    const before = '{\n  "skillOverrides": {\n    "deploy": "name-only"\n  }\n}\n';
    await writeFile(file, before);
    const backup = join(t.root, "b", "0.json");
    const res = await writeSettingsOverride(posixOf(file), "deploy", "off", { platform: process.platform, backupNative: backup, tempNative: `${file}.tmp` });
    assert.equal(res.previous, "name-only");
    assert.equal(res.changed, true);
    assert.equal(await readFile(backup, "utf8"), before);
    assert.equal(overrideInText(await readFile(file, "utf8"), "deploy"), "off");
    const again = await writeSettingsOverride(posixOf(file), "deploy", "off", { platform: process.platform, backupNative: backup, tempNative: `${file}.tmp` });
    assert.equal(again.changed, false);

    // A missing file is created with only the override.
    const local = join(t.root, "acme-web", ".claude", "settings.local.json");
    const created = await writeSettingsOverride(posixOf(local), "deploy", "off", { platform: process.platform, backupNative: join(t.root, "b", "1.json"), tempNative: `${local}.tmp` });
    assert.equal(created.previous, null);
    assert.deepEqual(JSON.parse(await readFile(local, "utf8")), { skillOverrides: { deploy: "off" } });
  } finally {
    await t.cleanup();
  }
});

test("T-SKL-36 E-SETTINGS-BUSY after 3 changing re-hashes; a single change is retried", async () => {
  const t = await tmpSkillsEnv();
  try {
    const file = join(t.claudeHome, "settings.json");
    await writeFile(file, '{\n  "model": "x"\n}\n');
    let n = 0;
    settingsTestHooks.beforeRehash = async (native) => {
      n++;
      await writeFile(native, `{\n  "model": "edit-${n}"\n}\n`);
    };
    await assert.rejects(
      writeSettingsOverride(posixOf(file), "deploy", "off", { platform: process.platform, backupNative: join(t.root, "b.json"), tempNative: `${file}.tmp` }),
      (err: unknown) => isSkillsError(err) && err.code === "E-SETTINGS-BUSY",
    );
    assert.equal(n, 3);
    assert.equal(await readFile(file, "utf8"), '{\n  "model": "edit-3"\n}\n', "the other writer's content is kept");
    assert.deepEqual((await readdir(t.claudeHome)).sort(), ["settings.json"], "no temp file left");

    n = 0;
    settingsTestHooks.beforeRehash = async (native, attempt) => {
      if (attempt === 0) await writeFile(native, '{\n  "model": "changed"\n}\n');
    };
    const res = await writeSettingsOverride(posixOf(file), "deploy", "off", { platform: process.platform, backupNative: join(t.root, "b.json"), tempNative: `${file}.tmp` });
    assert.equal(res.changed, true);
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { model: "changed", skillOverrides: { deploy: "off" } });
  } finally {
    delete settingsTestHooks.beforeRehash;
    await t.cleanup();
  }
});

test("disable by override records the previous value in overrides.json", async () => {
  const t = await tmpSkillsEnv();
  try {
    const settings = join(t.claudeHome, "settings.json");
    await writeFile(settings, '{\n  "skillOverrides": {\n    "deploy": "name-only"\n  }\n}\n');
    const e = makeEntry({ name: "deploy", root: `${t.skills.claudeHome}/skills` });
    const inv = makeInventory([e], [{ file: posixOf(settings), level: "personal", values: { deploy: "name-only" } }], { claudeHome: t.skills.claudeHome });
    const plan = await checkPlan(planDisable(inv, e.id, { in: "personal", via: "override" }, { env: t.skills, runId: "r1", replace: false }), inv, t.skills, {
      cwds: [t.root],
      allowTracked: false,
    });
    assert.equal(plan.blocked, false);
    const res = await applyPlan(plan, t.skills);
    assert.ok(res.ok, JSON.stringify(res.failed));
    const rec = await readOverrideRecord(t.skills, posixOf(settings), "deploy");
    assert.equal(rec?.previous, "name-only");
    assert.equal(rec?.wrote, "off");
    assert.equal(rec?.runId, "r1");
  } finally {
    await t.cleanup();
  }
});
