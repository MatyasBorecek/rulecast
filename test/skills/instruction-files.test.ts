// `skills doctor`: encoding of instruction files (design §18.5).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { main } from "../../src/cli/main.js";
import { encodingProblem } from "../../src/skills/instruction-files.js";
import { makeClaudeHome, tmpSkillsEnv } from "../helpers/skills.js";

const utf16 = (s: string): Buffer => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, "utf16le")]);

test("encodingProblem names UTF-16, NUL bytes and invalid UTF-8, and accepts UTF-8 with or without a BOM", () => {
  assert.equal(encodingProblem(utf16("# Rules")), "is UTF-16 LE");
  assert.equal(encodingProblem(Buffer.from([0xfe, 0xff, 0, 0x23])), "is UTF-16 BE");
  assert.equal(encodingProblem(Buffer.from("# Rules", "utf16le")), "contains NUL bytes");
  assert.equal(encodingProblem(Buffer.from("P\u0159\u00edli\u0161", "latin1")), "is not valid UTF-8");
  for (const ok of ["", "# Rules\n", "\uFEFF# Rules\r\n", "Příliš žluťoučký kůň 🐎"]) assert.equal(encodingProblem(Buffer.from(ok)), undefined, ok);
  const cut = Buffer.from("kůň").subarray(0, 2);
  assert.equal(encodingProblem(cut, true), undefined, "a character cut by the read limit is fine");
  assert.equal(encodingProblem(cut), "is not valid UTF-8", "a character cut at the end of the file is not");
});

interface Finding {
  code: string;
  severity: string;
  message: string;
  path?: string;
}

async function setup() {
  const t = await tmpSkillsEnv();
  const repo = await mkdtemp(join(tmpdir(), "rulecast-enc-"));
  const write = async (rel: string, data: string | Buffer) => {
    await mkdir(dirname(join(repo, ...rel.split("/"))), { recursive: true });
    await writeFile(join(repo, ...rel.split("/")), data);
  };
  await mkdir(join(repo, ".git"));
  const doctor = async (...args: string[]) => {
    let out = "";
    const io = { cwd: repo, env: t.env, stdout: (s: string) => void (out += s), stderr: () => {} };
    const code = await main(["skills", "doctor", "--json", ...args], io as never);
    const doc = JSON.parse(out) as { data: { findings: Finding[]; counts: { warning: number } } };
    const files = doc.data.findings.filter((f) => f.code === "W-FILE-ENCODING");
    return { code, files, warnings: doc.data.counts.warning, names: files.map((f) => f.message.split(" ")[0]).sort() };
  };
  const cleanup = async () => {
    await t.cleanup();
    await rm(repo, { recursive: true, force: true });
  };
  return { t, repo, write, doctor, cleanup };
}

test("skills doctor reports badly encoded instruction files of the repo and the personal scope", async () => {
  const s = await setup();
  try {
    await s.write("AGENTS.md", utf16("# Rules"));
    await s.write("CLAUDE.md", "# Fine\n");
    await s.write(".claude/rules/api/errors.md", Buffer.from("no\0pe"));
    await s.write(".claude/rules/notes.txt", utf16("not a rule file"));
    await s.write(".cursor/rules/style.mdc", utf16("---\n---\n"));
    await s.write(".github/copilot-instructions.md", Buffer.from([0x23, 0xff]));
    await s.write(".github/instructions/web.instructions.md", utf16("x"));
    await s.write("docs/AGENTS.md", utf16("not a known place"));
    await makeClaudeHome(s.t, { "CLAUDE.md": utf16("# Me"), "rules/tone.md": "fine\n" });

    const all = await s.doctor();
    assert.deepEqual(all.names, [".claude/rules/api/errors.md", ".cursor/rules/style.mdc", ".github/copilot-instructions.md", ".github/instructions/web.instructions.md", "AGENTS.md", "CLAUDE.md"]);
    assert.equal(all.code, 0, "warnings alone do not fail");
    assert.equal(all.warnings, 6);
    assert.ok(all.files.every((f) => f.severity === "warning" && f.path?.endsWith(f.message.split(" ")[0] as string) && !f.path.includes("\\")));
    assert.match(all.files.find((f) => f.path?.endsWith("/AGENTS.md"))?.message ?? "", /is UTF-16 LE/);

    assert.equal((await s.doctor("--strict")).code, 1);
    assert.deepEqual((await s.doctor("--scope", "personal")).names, ["CLAUDE.md"]);
    assert.equal((await s.doctor("--scope", "project")).names.length, 5);
  } finally {
    await s.cleanup();
  }
});

test("clean files and folders with an instruction file's name give no finding", async () => {
  const s = await setup();
  try {
    await s.write("AGENTS.md/readme.txt", "a folder");
    await s.write(".claude/CLAUDE.md", "\uFEFF# With a BOM\r\n");
    await s.write(".claude/rules/empty.md", "");
    assert.deepEqual((await s.doctor()).files, []);
  } finally {
    await s.cleanup();
  }
});

test("links are not followed", async (ctx) => {
  const s = await setup();
  try {
    await s.write("elsewhere/bad.md", utf16("x"));
    // A junction needs no privilege on Windows.
    await mkdir(join(s.repo, ".claude"), { recursive: true });
    await symlink(join(s.repo, "elsewhere"), join(s.repo, ".claude", "rules"), "junction").catch(() => ctx.skip("links are not available"));
    assert.deepEqual((await s.doctor()).files, []);
  } finally {
    await s.cleanup();
  }
});
