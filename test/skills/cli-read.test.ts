// S9 CLI read commands: T-SKL-10 (design §17.7, §17.8).
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { makeClaudeHome, runSkillsCli, skillMd, tmpSkillsEnv, type TmpSkillsEnv } from "../helpers/skills.js";

async function setup(t: TestContext, files: Record<string, string> = {}): Promise<{ e: TmpSkillsEnv; cwd: string }> {
  const e = await tmpSkillsEnv({ RULECAST_NOW: "2026-12-13T00:00:00.000Z" });
  t.after(() => e.cleanup());
  const cwd = join(e.root, "work", "acme-web");
  await mkdir(join(cwd, ".git"), { recursive: true });
  await makeClaudeHome(e, {
    "skills/deploy/SKILL.md": skillMd("deploy", "Deploys the service."),
    "skills/review/SKILL.md": skillMd("review", "Reviews code."),
    ...files,
  });
  await mkdir(join(cwd, ".claude", "skills", "deploy"), { recursive: true });
  await writeFile(join(cwd, ".claude", "skills", "deploy", "SKILL.md"), skillMd("deploy", "Project deploy."));
  return { e, cwd };
}

const run = (e: TmpSkillsEnv, cwd: string, argv: string[]) => runSkillsCli([...argv, "--cwd", cwd], { cwd, env: e.env });

interface Doc {
  schema: number;
  ok: boolean;
  command: string;
  data: Record<string, unknown>;
  error?: { code: string };
}

test("T-SKL-10 list --json is a schema 1 document with shadowing", async (t) => {
  const { e, cwd } = await setup(t);
  const r = await run(e, cwd, ["skills", "list", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  const d = r.json as Doc;
  assert.equal(d.schema, 1);
  assert.equal(d.ok, true);
  assert.equal(d.command, "skills list");
  const skills = d.data["skills"] as Array<{ name: string; scope: string; shadowedBy?: string }>;
  assert.ok(skills.some((s) => s.name === "review" && s.scope === "personal"));
  assert.equal(skills.filter((s) => s.name === "deploy").length, 2);
  assert.ok(skills.some((s) => s.name === "deploy" && s.shadowedBy !== undefined));
});

test("T-SKL-10 show --json gives winner and shadowed copy; human output works", async (t) => {
  const { e, cwd } = await setup(t);
  const r = await run(e, cwd, ["skills", "show", "deploy", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  const d = r.json as Doc;
  assert.equal(d.command, "skills show");
  assert.equal((d.data["winner"] as { scope: string }).scope, "personal");
  assert.equal((d.data["shadowed"] as unknown[]).length, 1);
  const h = await run(e, cwd, ["skills", "show", "deploy"]);
  assert.equal(h.code, 0);
  assert.match(h.stdout, /winner: deploy/);
  assert.match(h.stdout, /copy: deploy/);
});

test("T-SKL-10 show: unknown name is E-SKILL-NOT-FOUND (exit 2), JSON error document", async (t) => {
  const { e, cwd } = await setup(t);
  const r = await run(e, cwd, ["skills", "show", "nope"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /E-SKILL-NOT-FOUND/);
  const j = await run(e, cwd, ["skills", "show", "nope", "--json"]);
  assert.equal(j.code, 2);
  const d = j.json as Doc;
  assert.equal(d.ok, false);
  assert.equal(d.error?.code, "E-SKILL-NOT-FOUND");
});

test("T-SKL-10 show: a name matching several entries outside the view is E-SKILL-AMBIGUOUS", async (t) => {
  const e = await tmpSkillsEnv();
  t.after(() => e.cleanup());
  const base = join(e.root, "work");
  for (const r of ["acme-web", "todo-api"]) {
    await mkdir(join(base, r, ".git"), { recursive: true });
    await mkdir(join(base, r, ".claude", "skills", "twin"), { recursive: true });
    await writeFile(join(base, r, ".claude", "skills", "twin", "SKILL.md"), skillMd("twin", `Twin in ${r}.`));
  }
  const elsewhere = join(e.root, "elsewhere");
  await mkdir(elsewhere, { recursive: true });
  const r = await runSkillsCli(["skills", "show", "twin", "--cwd", elsewhere, "--root", base], { cwd: elsewhere, env: e.env });
  assert.equal(r.code, 2);
  assert.match(r.stderr, /E-SKILL-AMBIGUOUS/);
});

test("T-SKL-10 doctor exit codes: warnings exit 0, --strict exits 1, an error exits 1", async (t) => {
  const { e, cwd } = await setup(t, { "skills/nodesc/SKILL.md": "---\nname: nodesc\n---\nBody\n" });
  const ok = await run(e, cwd, ["skills", "doctor", "--json"]);
  assert.equal(ok.code, 0, ok.stderr);
  const d = ok.json as Doc;
  assert.equal(d.command, "skills doctor");
  const findings = d.data["findings"] as Array<{ code: string }>;
  assert.ok(findings.some((f) => f.code === "W-SKILL-NO-DESCRIPTION"));
  assert.ok(findings.some((f) => f.code === "W-SKILL-SHADOWED"));
  assert.equal(d.data["strict"], false);
  const strict = await run(e, cwd, ["skills", "doctor", "--strict"]);
  assert.equal(strict.code, 1);
  assert.match(strict.stdout, /W-SKILL-NO-DESCRIPTION/);
});

test("T-SKL-10 cost --json and --context", async (t) => {
  const { e, cwd } = await setup(t);
  const r = await run(e, cwd, ["skills", "cost", "--json", "--context", "1000"]);
  assert.equal(r.code, 0, r.stderr);
  const d = r.json as Doc;
  assert.equal(d.command, "skills cost");
  assert.equal(d.data["contextTokens"], 1000);
  assert.equal(d.data["budgetChars"], 40);
  assert.equal(typeof d.data["usedChars"], "number");
  const h = await run(e, cwd, ["skills", "cost"]);
  assert.equal(h.code, 0);
  assert.match(h.stdout, /Used \d+ of \d+ characters/);
});

test("T-SKL-10 terminal escapes and bidi controls in a description are stripped in human output", async (t) => {
  const evil = "Fine\u001b[31m RED \u001b]0;pwned\u0007 end \u202eevil\u2066";
  const { e, cwd } = await setup(t, { "skills/sneaky/SKILL.md": `---\nname: sneaky\ndescription: "${evil.replace(/\u001b/g, "\\e").replace(/\u0007/g, "\\a")}"\n---\nx\n` });
  // Write the raw control characters through a block scalar-free double quoted YAML escape.
  await writeFile(
    join(e.claudeHome, "skills", "sneaky", "SKILL.md"),
    `---\nname: sneaky\ndescription: "Fine\\e[31m RED \\e]0;pwned\\a end \\u202eevil\\u2066"\n---\nx\n`,
  );
  for (const argv of [["skills", "show", "sneaky"], ["skills", "list"], ["skills", "doctor"], ["skills", "cost"]]) {
    const r = await run(e, cwd, argv);
    assert.ok(r.code === 0 || r.code === 1, `${argv.join(" ")}: ${r.stderr}`);
    assert.ok(!/[\u001b\u0007\u202e\u2066]/.test(r.stdout + r.stderr), `${argv.join(" ")} leaked a control character`);
  }
  const shown = await run(e, cwd, ["skills", "show", "sneaky"]);
  assert.match(shown.stdout, /description: Fine/);
  // --json keeps the data intact.
  const j = await run(e, cwd, ["skills", "show", "sneaky", "--json"]);
  assert.ok(/\\u001b/.test(j.stdout));
});
