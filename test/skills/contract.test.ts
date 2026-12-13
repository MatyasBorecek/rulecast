// T-SKL-41: the skills CLI surface is complete before any phase lands (parse, help, usage errors, JSON error envelope).
import assert from "node:assert/strict";
import { test } from "node:test";
import { SKILLS_OPTIONS, SKILLS_SUBS, parseCommandLine, type SkillsSub } from "../../src/cli/options.js";
import { SKILLS_HANDLERS } from "../../src/cli/skills/index.js";
import { runSkillsCli, tmpSkillsEnv } from "../helpers/skills.js";

/** Minimal valid argv per subcommand. */
const MINIMAL: Record<SkillsSub, string[]> = {
  list: ["list"],
  show: ["show", "deploy"],
  doctor: ["doctor"],
  cost: ["cost"],
  move: ["move", "deploy", "--to", "personal"],
  copy: ["copy", "deploy", "--to", "project"],
  disable: ["disable", "deploy"],
  enable: ["enable", "deploy"],
  restore: ["restore"],
  usage: ["usage"],
};

test("T-SKL-41 every skills subcommand parses and has a handler", () => {
  for (const sub of SKILLS_SUBS) {
    const p = parseCommandLine(["skills", ...MINIMAL[sub]]);
    assert.equal(p.kind, "run", `skills ${sub}`);
    if (p.kind === "run") assert.equal(p.sub, sub);
    assert.equal(typeof SKILLS_HANDLERS[sub], "function");
  }
});

test("T-SKL-41 every documented option of every subcommand parses", () => {
  const sample: Record<string, string> = {
    scope: "personal",
    root: "repos",
    plugins: "plugins",
    context: "100000",
    to: "personal",
    in: "project",
    via: "archive",
    since: "30d",
  };
  for (const sub of SKILLS_SUBS) {
    for (const [name, spec] of Object.entries(SKILLS_OPTIONS[sub])) {
      const extra = spec.type === "boolean" ? [`--${name}`] : [`--${name}`, sample[name] ?? "x"];
      const p = parseCommandLine(["skills", ...MINIMAL[sub], ...extra]);
      assert.equal(p.kind, "run", `skills ${sub} --${name}: ${p.kind === "usage-error" ? p.message : ""}`);
      if (p.kind === "run" && spec.multiple) assert.ok(Array.isArray(p.options[name]), `--${name} is multiple`);
    }
  }
});

test("T-SKL-41 skills --help lists every subcommand; each sub --help lists its options", async () => {
  const t = await tmpSkillsEnv();
  try {
    const top = await runSkillsCli(["skills", "--help"], { cwd: t.root, env: t.env });
    assert.equal(top.code, 0);
    for (const sub of SKILLS_SUBS) assert.match(top.stdout, new RegExp(`\\b${sub}\\b`), `skills --help lists ${sub}`);
    for (const sub of SKILLS_SUBS) {
      const r = await runSkillsCli(["skills", sub, "--help"], { cwd: t.root, env: t.env });
      assert.equal(r.code, 0, `skills ${sub} --help`);
      assert.match(r.stdout, new RegExp(`Usage: rulecast skills ${sub}\\b`));
      for (const name of Object.keys(SKILLS_OPTIONS[sub])) assert.ok(r.stdout.includes(`--${name}`), `skills ${sub} --help lists --${name}`);
    }
    const ui = await runSkillsCli(["ui", "--help"], { cwd: t.root, env: t.env });
    assert.equal(ui.code, 0);
    for (const f of ["--port", "--open"]) assert.ok(ui.stdout.includes(f));
  } finally {
    await t.cleanup();
  }
});

test("T-SKL-41 missing or unknown subcommand and bad values are usage errors (exit 2)", async () => {
  const t = await tmpSkillsEnv();
  try {
    for (const argv of [
      ["skills"],
      ["skills", "frobnicate"],
      ["skills", "show"],
      ["skills", "move", "deploy"],
      ["skills", "list", "--scope", "galaxy"],
      ["skills", "cost", "--context", "-5"],
      ["skills", "usage", "--since", "yesterday"],
      ["skills", "disable", "deploy", "--via", "delete"],
      ["skills", "list", "--bogus"],
      ["ui", "--port", "70000"],
    ]) {
      const r = await runSkillsCli(argv, { cwd: t.root, env: t.env });
      assert.equal(r.code, 2, argv.join(" "));
      assert.match(r.stderr, /Usage: rulecast (skills|ui)/, argv.join(" "));
    }
    const j = await runSkillsCli(["skills", "frobnicate", "--json"], { cwd: t.root, env: t.env });
    assert.equal(j.code, 2);
    const doc = j.json as { schema: number; ok: boolean; command: string; error: { code: string } };
    assert.equal(doc.schema, 1);
    assert.equal(doc.ok, false);
    assert.equal(doc.error.code, "E-USAGE");
    assert.equal(doc.command, "skills", "no valid subcommand: plain `skills`, not `skills skills`");
    const none = await runSkillsCli(["skills", "--json"], { cwd: t.root, env: t.env });
    assert.equal((none.json as { command: string }).command, "skills");
    const bad = await runSkillsCli(["skills", "list", "--bogus", "--json"], { cwd: t.root, env: t.env });
    assert.equal((bad.json as { command: string }).command, "skills list");
  } finally {
    await t.cleanup();
  }
});

test("T-SKL-41 a SkillsError under --json prints the schema-1 error document", async () => {
  const t = await tmpSkillsEnv();
  try {
    // Whatever `list` does (stub or real), its --json output is one schema-1 document.
    const r = await runSkillsCli(["skills", "list", "--json"], { cwd: t.root, env: t.env });
    const doc = r.json as { schema: number; ok: boolean; command: string };
    assert.equal(doc.schema, 1);
    assert.equal(doc.command, "skills list");
    assert.equal(doc.ok, r.code !== 2);
  } finally {
    await t.cleanup();
  }
});
