import assert from "node:assert/strict";
import { symlink } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SourceLoadError, loadSource } from "../src/index.js";
import type { Diagnostic, SourceModel } from "../src/index.js";
import { expectGoldenJson } from "./helpers/golden.js";
import { makeTree } from "./helpers/tmp.js";

const VALID = fileURLToPath(new URL("./fixtures/valid-source", import.meta.url));

const RULE = "---\ndescription: d\n---\nbody\n";

async function errorsOf(files: Record<string, string | Uint8Array>, cliVersion?: string): Promise<Diagnostic[]> {
  const { dir, cleanup } = await makeTree(files);
  try {
    await loadSource(dir, cliVersion ? { cliVersion } : {});
  } catch (err) {
    assert.ok(err instanceof SourceLoadError, `expected SourceLoadError, got ${String(err)}`);
    return err.errors;
  } finally {
    await cleanup();
  }
  assert.fail("expected the source to fail loading");
}

async function loadOk(files: Record<string, string | Uint8Array>): Promise<SourceModel> {
  const { dir, cleanup } = await makeTree(files);
  try {
    return await loadSource(dir);
  } finally {
    await cleanup();
  }
}

const codes = (ds: Diagnostic[]): string[] => ds.map((d) => d.code);

/** Model without absolute paths and with binary bytes summarised, for golden comparison. */
function snapshot(m: SourceModel): unknown {
  const file = (f: { path: string; bytes: Uint8Array }) => ({ path: f.path, size: f.bytes.length });
  return {
    rules: m.rules,
    skills: m.skills.map((s) => ({ ...s, files: s.files.map(file) })),
    agents: m.agents.map((a) => ({ ...a, raw: a.raw.length })),
    docs: m.docs.map(file),
    seeds: m.seeds,
    config: m.config,
    diagnostics: m.diagnostics,
  };
}

test("H1 valid source loads into the golden model", async () => {
  const m = await loadSource(VALID);
  await expectGoldenJson("valid-source.model.json", snapshot(m));
  assert.deepEqual(m.rules.map((r) => r.id), ["general", "style/comments", "style/naming", "testing/manual-checklist"]);
});

test("H1 rule kinds, globs and targets are derived", async () => {
  const m = await loadSource(VALID);
  const byId = Object.fromEntries(m.rules.map((r) => [r.id, r]));
  assert.deepEqual(byId["style/naming"]?.meta.globs, ["src/**/*.ts", "test/**/*.ts"]);
  assert.deepEqual(byId["style/comments"]?.meta.targets, { include: ["claude"], exclude: [] });
  assert.equal(byId["general"]?.meta.alwaysApply, true);
  assert.deepEqual(byId["testing/manual-checklist"]?.meta.passthrough, { claude: { paths: ["tests/**"] } });
  assert.deepEqual(codes(m.diagnostics), ["W-RULE-NO-DESCRIPTION"]);
});

test("H1 skill keeps every file, binary bytes untouched", async () => {
  const m = await loadSource(VALID);
  const skill = m.skills[0];
  assert.equal(skill?.name, "release-notes");
  assert.deepEqual(skill?.files.map((f) => f.path), ["SKILL.md", "logo.png", "templates/notes.md"]);
  const png = skill?.files.find((f) => f.path === "logo.png");
  assert.equal(png?.bytes[0], 0x89);
  assert.ok(png?.bytes.includes(0));
});

test("H2 empty source is valid", async () => {
  const m = await loadOk({ "README.txt": "x" });
  assert.deepEqual([m.rules, m.skills, m.agents, m.docs], [[], [], [], []]);
  assert.deepEqual(m.seeds, {});
  assert.deepEqual(m.config, {});
});

test("H3 nested rule ids use POSIX separators", async () => {
  const m = await loadOk({ "rules/a/b/c.md": RULE, "rules/a/b.md": RULE });
  assert.deepEqual(m.rules.map((r) => r.id), ["a/b", "a/b/c"]);
  assert.equal(m.rules[1]?.origin, "rules/a/b/c.md");
});

test("H4 CRLF and BOM normalise to the same model as LF", async () => {
  const lf = await loadOk({ "rules/x.md": "---\ndescription: d\nglobs: src/**\n---\nline1\nline2\n" });
  const crlf = await loadOk({
    "rules/x.md": "﻿---\r\ndescription: d\r\nglobs: src/**\r\n---\r\nline1\r\nline2\r\n",
  });
  assert.deepEqual(crlf.rules[0]?.meta, lf.rules[0]?.meta);
  assert.equal(crlf.rules[0]?.body, lf.rules[0]?.body);
  assert.equal(crlf.rules[0]?.body, "line1\nline2\n");
});

test("H5 files and dirs starting with _ or . in rules/ are ignored", async () => {
  const m = await loadOk({ "rules/_draft.md": "garbage", "rules/.hidden/x.txt": "x", "rules/ok.md": RULE });
  assert.deepEqual(m.rules.map((r) => r.id), ["ok"]);
});

test("H6 seeds are LF-normalised and BOM-stripped", async () => {
  const m = await loadOk({ "seed/CLAUDE.md": "﻿a\r\nb\r\n", "seed/.github/copilot-instructions.md": "c\n" });
  assert.deepEqual(m.seeds, { ".github/copilot-instructions.md": "c\n", "CLAUDE.md": "a\nb\n" });
});

test("H7 skill junk files are skipped", async () => {
  const m = await loadOk({
    "skills/s/SKILL.md": "---\nname: s\ndescription: d\n---\nx",
    "skills/s/.DS_Store": "junk",
    "skills/s/__pycache__/a.pyc": "junk",
  });
  assert.deepEqual(m.skills[0]?.files.map((f) => f.path), ["SKILL.md"]);
});

test("H8 manual rule may have an empty body", async () => {
  const m = await loadOk({ "rules/m.md": "---\ndescription: \"\"\n---\n" });
  assert.equal(m.rules[0]?.body, "");
});

test("missing source root is E-SRC-MISSING-ROOT", async () => {
  await assert.rejects(loadSource(join(VALID, "does-not-exist")), (err: unknown) => {
    assert.ok(err instanceof SourceLoadError);
    assert.deepEqual(codes(err.errors), ["E-SRC-MISSING-ROOT"]);
    return true;
  });
});

test("A1 agent without name or description", async () => {
  const errs = await errorsOf({ "agents/a.md": "---\nfoo: 1\n---\nbody" });
  assert.deepEqual(codes(errs), ["E-AGENT-MISSING-FIELD", "E-AGENT-MISSING-FIELD"]);
  assert.ok(errs.every((e) => e.origin === "agents/a.md"));
});

test("A1 agent name must equal the file name", async () => {
  const errs = await errorsOf({ "agents/a.md": "---\nname: b\ndescription: d\n---\nbody" });
  assert.deepEqual(codes(errs), ["E-AGENT-NAME-MISMATCH"]);
  assert.equal(errs[0]?.line, 2);
});

test("A2 skill directory without SKILL.md", async () => {
  const errs = await errorsOf({ "skills/s/notes.txt": "x" });
  assert.deepEqual(codes(errs), ["E-SRC-SKILL-NO-SKILLMD"]);
});

test("A3 unknown file in rules/, skills/, agents/ and seed/", async () => {
  const errs = await errorsOf({
    "rules/notes.txt": "x",
    "skills/loose.md": "x",
    "agents/sub/a.md": "x",
    "seed/OTHER.md": "x",
  });
  assert.deepEqual(codes(errs), ["E-SRC-UNKNOWN-FILE", "E-SRC-UNKNOWN-FILE", "E-SRC-UNKNOWN-FILE", "E-SRC-UNKNOWN-FILE"]);
});

test("A4 uppercase ids are rejected, so case-only duplicates cannot exist", async () => {
  const errs = await errorsOf({ "rules/Foo.md": RULE, "rules/foo.md": RULE });
  assert.deepEqual(codes(errs), ["E-SRC-BAD-ID"]);
  assert.equal(errs[0]?.origin, "rules/Foo.md");
});

test("A5 bad YAML reports file and line", async () => {
  const errs = await errorsOf({ "rules/x.md": "---\ndescription: [unclosed\n---\nbody" });
  assert.deepEqual(codes(errs), ["E-FM-YAML"]);
  assert.equal(errs[0]?.origin, "rules/x.md");
  assert.ok((errs[0]?.line ?? 0) >= 2);
});

test("A6 alwaysApply must be a boolean", async () => {
  const errs = await errorsOf({ "rules/x.md": "---\nalwaysApply: \"yes\"\n---\nbody" });
  assert.deepEqual(codes(errs), ["E-FM-BAD-TYPE"]);
  assert.equal(errs[0]?.line, 2);
});

test("A7 unknown id in targets", async () => {
  const errs = await errorsOf({ "rules/x.md": "---\ndescription: d\ntargets: [claud]\n---\nbody" });
  assert.deepEqual(codes(errs), ["E-RULE-UNKNOWN-TARGET"]);
  assert.match(errs[0]?.hint ?? errs[0]?.message ?? "", /claude/);
});

test("A8 unknown frontmatter key is a warning and kept in extra", async () => {
  const m = await loadOk({ "rules/x.md": "---\ndescription: d\nowner: team-a\n---\nbody" });
  assert.deepEqual(m.rules[0]?.meta.extra, { owner: "team-a" });
  assert.deepEqual(codes(m.diagnostics), ["W-RULE-UNKNOWN-FIELD"]);
  assert.equal(m.diagnostics[0]?.line, 3);
});

test("A9 globs: parent traversal, absolute and negated are rejected", async () => {
  for (const glob of ["../secret/**", "/etc/**", "!src/**"]) {
    const errs = await errorsOf({ "rules/x.md": `---\nglobs: "${glob}"\n---\nbody` });
    assert.deepEqual(codes(errs), ["E-RULE-BAD-GLOB"], glob);
  }
});

test("A10 symlink in the source is rejected", async (t) => {
  const { dir, cleanup } = await makeTree({ "rules/real.md": RULE, "target.md": RULE });
  try {
    try {
      await symlink(join(dir, "target.md"), join(dir, "rules", "link.md"));
    } catch {
      t.skip("cannot create symlinks on this machine");
      return;
    }
    await assert.rejects(loadSource(dir), (err: unknown) => {
      assert.ok(err instanceof SourceLoadError);
      assert.deepEqual(codes(err.errors), ["E-SRC-SYMLINK"]);
      assert.equal(err.errors[0]?.origin, "rules/link.md");
      return true;
    });
  } finally {
    await cleanup();
  }
});

test("A11 invalid UTF-8 in a rule is an error; binary assets are untouched", async () => {
  const errs = await errorsOf({ "rules/x.md": new Uint8Array([0x2d, 0x2d, 0x2d, 0xff, 0xfe, 0x0a]) });
  assert.deepEqual(codes(errs), ["E-SRC-ENCODING"]);
  const bom = new Uint8Array([0xef, 0xbb, 0xbf, 0xff, 0x00]);
  const m = await loadOk({ "skills/s/SKILL.md": "---\nname: s\ndescription: d\n---\nx", "skills/s/data.bin": bom });
  assert.deepEqual([...(m.skills[0]?.files.find((f) => f.path === "data.bin")?.bytes ?? [])], [...bom]);
});

test("A12 missing closing --- is reported at the opening line", async () => {
  const errs = await errorsOf({ "rules/x.md": "---\ndescription: d\nbody forever" });
  assert.deepEqual(codes(errs), ["E-FM-UNCLOSED"]);
  assert.equal(errs[0]?.line, 1);
});

test("A13 YAML alias bomb fails fast", async () => {
  const lines = ["a: &a [x, x, x, x, x, x, x, x, x]"];
  for (let i = 0; i < 12; i++) lines.push(`${String.fromCharCode(98 + i)}: &${String.fromCharCode(98 + i)} [${Array(9).fill(`*${String.fromCharCode(97 + i)}`).join(", ")}]`);
  const started = Date.now();
  const errs = await errorsOf({ "rules/x.md": `---\n${lines.join("\n")}\n---\nbody` });
  assert.ok(Date.now() - started < 5000, "must not hang");
  assert.deepEqual(codes(errs), ["E-FM-YAML"]);
});

test("A14 duplicate skill names", async () => {
  const skill = (n: string) => `---\nname: ${n}\ndescription: d\n---\nx`;
  const errs = await errorsOf({ "skills/one/SKILL.md": skill("shared"), "skills/two/SKILL.md": skill("shared") });
  assert.ok(codes(errs).includes("E-SRC-DUPLICATE-NAME"));
});

test("A14 skill name differing from the folder is a warning", async () => {
  const m = await loadOk({ "skills/one/SKILL.md": "---\nname: other\ndescription: d\n---\nx" });
  assert.deepEqual(codes(m.diagnostics), ["W-SKILL-NAME-MISMATCH"]);
  assert.equal(m.skills[0]?.name, "one");
});

test("A15 reserved Windows names and bad characters in ids", async () => {
  for (const file of ["rules/con.md", "rules/aux.txt.md", "rules/Upper.md", "rules/sp ace.md", "rules/trail..md"]) {
    const errs = await errorsOf({ [file]: RULE });
    assert.deepEqual(codes(errs), ["E-SRC-BAD-ID"], file);
  }
  const bad = await errorsOf({ "skills/Bad_Name/SKILL.md": "---\ndescription: d\n---\nx" });
  assert.deepEqual(codes(bad), ["E-SRC-BAD-ID"]);
});

test("A16 non-manual rule with empty body", async () => {
  const errs = await errorsOf({ "rules/x.md": "---\nalwaysApply: true\n---\n\n" });
  assert.deepEqual(codes(errs), ["E-RULE-EMPTY-BODY"]);
});

test("A17 frontmatter that is not a mapping", async () => {
  const errs = await errorsOf({ "rules/x.md": "---\n- a\n- b\n---\nbody" });
  assert.deepEqual(codes(errs), ["E-FM-NOT-MAPPING"]);
});

test("A18 all errors are collected, not just the first", async () => {
  const errs = await errorsOf({
    "rules/a.md": "---\nalwaysApply: 3\n---\nx",
    "rules/b.md": "---\n---\nx\n---oops",
    "skills/s/notes.txt": "x",
  });
  assert.ok(errs.length >= 2);
});

test("config: valid source config is parsed", async () => {
  const m = await loadOk({ "rulecast.source.json": JSON.stringify({ schema: 1, name: "n", adapters: ["claude"], onUnsupported: "error" }) });
  assert.deepEqual(m.config, { schema: 1, name: "n", adapters: ["claude"], onUnsupported: "error" });
});

test("config: invalid JSON reports a position", async () => {
  const errs = await errorsOf({ "rulecast.source.json": "{\n  \"name\": \n}" });
  assert.deepEqual(codes(errs), ["E-CONFIG-BAD-JSON"]);
  assert.equal(errs[0]?.origin, "rulecast.source.json");
});

test("config: unknown key suggests the close match", async () => {
  const errs = await errorsOf({ "rulecast.source.json": JSON.stringify({ namespaces: "x" }) });
  assert.deepEqual(codes(errs), ["E-CONFIG-UNKNOWN-KEY"]);
  assert.match(`${errs[0]?.message} ${errs[0]?.hint ?? ""}`, /namespace/);
});

test("config: consumer-only keys are warnings", async () => {
  const m = await loadOk({ "rulecast.source.json": JSON.stringify({ mode: "commit", targets: [] }) });
  assert.deepEqual(codes(m.diagnostics), ["W-CONFIG-IGNORED-KEY", "W-CONFIG-IGNORED-KEY"]);
});

test("config: bad value types", async () => {
  const errs = await errorsOf({ "rulecast.source.json": JSON.stringify({ onUnsupported: "loud", adapters: "claude" }) });
  assert.deepEqual(codes(errs), ["E-CONFIG-BAD-VALUE", "E-CONFIG-BAD-VALUE"]);
});

test("config: minimum CLI version is enforced numerically", async () => {
  const files = { "rulecast.source.json": JSON.stringify({ rulecast: "0.10.0" }) };
  assert.deepEqual(codes(await errorsOf(files, "0.9.9")), ["E-SOURCE-TOO-NEW"]);
  const { dir, cleanup } = await makeTree(files);
  try {
    await loadSource(dir, { cliVersion: "0.10.0" });
  } finally {
    await cleanup();
  }
});

test("a rules path that is a file, not a directory, is an error", async () => {
  const errs = await errorsOf({ rules: "not a dir" });
  assert.deepEqual(codes(errs), ["E-SRC-UNKNOWN-FILE"]);
});

test("A10 junction to a directory is rejected", async (t) => {
  const { dir, cleanup } = await makeTree({ "rules/real.md": RULE, "other/x.md": RULE });
  try {
    try {
      await symlink(join(dir, "other"), join(dir, "rules", "linked"), "junction");
    } catch {
      t.skip("cannot create junctions on this machine");
      return;
    }
    await assert.rejects(loadSource(dir), (err: unknown) => {
      assert.ok(err instanceof SourceLoadError);
      assert.deepEqual(codes(err.errors), ["E-SRC-SYMLINK"]);
      return true;
    });
  } finally {
    await cleanup();
  }
});

test("unknown root entries warn; a case variant of a known folder is an error", async () => {
  const model = await loadOk({ "rule/a.md": RULE, "README.md": "x", "_notes/x.md": "x", "rules/a.md": RULE });
  assert.deepEqual(
    model.diagnostics.filter((d) => d.code === "W-SRC-UNKNOWN-ENTRY").map((d) => d.origin),
    ["README.md", "rule"],
  );
  const errs = await errorsOf({ "Rules/a.md": RULE });
  assert.deepEqual(codes(errs), ["E-SRC-UNKNOWN-FILE"]);
});

test("a symlinked rulecast.source.json is rejected", async (t) => {
  const { dir, cleanup } = await makeTree({ "real.json": "{}", "rules/a.md": RULE });
  try {
    try {
      await symlink(join(dir, "real.json"), join(dir, "rulecast.source.json"));
    } catch {
      t.skip("cannot create symlinks here");
      return;
    }
    await assert.rejects(loadSource(dir), (e: unknown) => e instanceof SourceLoadError && codes(e.errors).includes("E-SRC-SYMLINK"));
  } finally {
    await cleanup();
  }
});

test("lone CR line endings and __proto__ frontmatter keys are handled", async () => {
  const m = await loadOk({ "rules/a.md": "---\rdescription: d\r__proto__: 1\r---\rbody\r" });
  assert.equal(m.rules[0]?.meta.description, "d");
  assert.equal(m.rules[0]?.body, "body\n");
  assert.equal(Object.keys(m.rules[0]?.meta.extra ?? {}).length, 1);
});

test("config error line is found by key, not by an equal string value", async () => {
  const errs = await errorsOf({ "rulecast.source.json": '{\n "name": "description",\n "description": 5\n}\n' });
  assert.ok(errs.some((d) => d.line === 3), JSON.stringify(errs));
});
