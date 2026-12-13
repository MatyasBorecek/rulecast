// Unit tests of the implemented contract modules: env, paths, hash, text, envelope, errors, runid, locate, lock refresh.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { findConsumerFile } from "../../src/config/locate.js";
import { acquireLock, LockError } from "../../src/engine/lock.js";
import { runId } from "../../src/engine/runid.js";
import { journalFile, overridesStateFile, skillsEnv, skillsLockFile, skillsStateDir, stateRoot } from "../../src/skills/env.js";
import { errDoc, jsonLine, okDoc } from "../../src/skills/envelope.js";
import { E_NOT_IMPLEMENTED, isSkillsError, notImplemented, SKILLS_CODES, SkillsError } from "../../src/skills/errors.js";
import { rawFileHash, skillRawTreeHash, skillTreeHash, type TreeItem } from "../../src/skills/hash.js";
import { entryId, repoId, toNative, toPosix } from "../../src/skills/paths.js";
import { sanitizeLine, sanitizeText } from "../../src/skills/text.js";
import { tmpSkillsEnv } from "../helpers/skills.js";

const enc = (s: string) => new TextEncoder().encode(s);

// env

test("skillsEnv follows the seams and RULECAST_NOW", async () => {
  const t = await tmpSkillsEnv({ RULECAST_NOW: "2026-03-04T05:06:07.000Z" });
  try {
    const s = t.skills;
    assert.equal(s.claudeHome, toPosix(t.claudeHome));
    assert.equal(s.stateDir, toPosix(join(t.root, "state")));
    assert.equal(s.cacheDir, toPosix(join(t.root, "cache")));
    assert.equal(s.managedDir, toPosix(join(t.root, "managed")));
    assert.ok(s.userConfigFile.startsWith(toPosix(t.root)));
    assert.equal(s.now().toISOString(), "2026-03-04T05:06:07.000Z");
    assert.equal(skillsStateDir(s), `${s.stateDir}/skills`);
    assert.equal(skillsLockFile(s), `${s.stateDir}/skills/lock`);
    assert.equal(journalFile(s, "r1"), `${s.stateDir}/skills/runs/r1/journal.json`);
    assert.equal(overridesStateFile(s), `${s.stateDir}/skills/overrides.json`);
  } finally {
    await t.cleanup();
  }
});

test("CLAUDE_CONFIG_DIR is used when RULECAST_CLAUDE_HOME is unset", async () => {
  const t = await tmpSkillsEnv();
  try {
    const env = { ...t.env, RULECAST_CLAUDE_HOME: "", CLAUDE_CONFIG_DIR: join(t.root, "alt") };
    assert.equal(skillsEnv(env).claudeHome, toPosix(join(t.root, "alt")));
  } finally {
    await t.cleanup();
  }
});

test("the test guard throws E-TEST-GUARD when a dir resolves outside the temp dir", async () => {
  const t = await tmpSkillsEnv();
  try {
    const outside = process.platform === "win32" ? "C:\\rulecast-not-tmp\\state" : "/rulecast-not-tmp/state";
    assert.throws(() => skillsEnv({ ...t.env, RULECAST_STATE: outside }), (e: unknown) => isSkillsError(e) && e.code === "E-TEST-GUARD");
    assert.throws(() => skillsEnv({ ...t.env, RULECAST_NOW: "not a date" }), (e: unknown) => isSkillsError(e) && e.code === "E-USAGE");
  } finally {
    await t.cleanup();
  }
});

test("stateRoot defaults per platform", () => {
  assert.equal(stateRoot({ LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local" }, "win32"), "C:\\Users\\dev\\AppData\\Local\\rulecast\\state");
  assert.equal(stateRoot({ XDG_STATE_HOME: "/x/state", HOME: "/home/dev" }, "linux"), "/x/state/rulecast");
  assert.equal(stateRoot({ HOME: "/home/dev" }, "linux"), "/home/dev/.local/state/rulecast");
  assert.equal(stateRoot({ HOME: "/home/dev", XDG_STATE_HOME: "relative" }, "linux"), "/home/dev/.local/state/rulecast");
});

// paths

test("toPosix / toNative only treat backslashes as separators on win32", () => {
  assert.equal(toPosix("C:\\a\\b", "win32"), "C:/a/b");
  assert.equal(toPosix("/a\\b", "linux"), "/a\\b");
  assert.equal(toNative("C:/a/b", "win32"), "C:\\a\\b");
  assert.equal(toNative("/a/b", "darwin"), "/a/b");
});

test("entryId and repoId are stable across slash style, case and trailing slashes", () => {
  const a = entryId("personal", "C:/Users/Dev/.claude/skills/deploy");
  assert.match(a, /^[0-9a-f]{12}$/);
  assert.equal(entryId("personal", "c:\\users\\dev\\.claude\\skills\\deploy\\"), a);
  assert.notEqual(entryId("project", "C:/Users/Dev/.claude/skills/deploy"), a);
  assert.notEqual(entryId("personal", "C:/Users/Dev/.claude/skills/build"), a);
  assert.equal(repoId("/work/shop-web/"), repoId("/work/shop-web"));
  assert.match(repoId("/work/shop-web"), /^[0-9a-f]{12}$/);
});

// hash

test("skillTreeHash ignores CRLF, skillRawTreeHash does not", () => {
  const lf: TreeItem[] = [{ path: "SKILL.md", bytes: enc("a\nb\n") }];
  const crlf: TreeItem[] = [{ path: "SKILL.md", bytes: enc("a\r\nb\r\n") }];
  assert.equal(skillTreeHash(lf), skillTreeHash(crlf));
  assert.notEqual(skillRawTreeHash(lf), skillRawTreeHash(crlf));
  assert.match(skillTreeHash(lf), /^sha256:[0-9a-f]{64}$/);
  assert.equal(rawFileHash(enc("x")), "sha256:2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881");
});

test("tree hashes are order-independent, skip temp folders and include link targets", () => {
  const a: TreeItem = { path: "SKILL.md", bytes: enc("x") };
  const b: TreeItem = { path: "refs/notes.md", bytes: enc("y") };
  assert.equal(skillTreeHash([a, b]), skillTreeHash([b, a]));
  const tmp: TreeItem = { path: ".rulecast-tmp-123/partial", bytes: enc("z") };
  assert.equal(skillTreeHash([a, b, tmp]), skillTreeHash([a, b]));
  const l1: TreeItem = { path: "data", symlink: "../shared" };
  const l2: TreeItem = { path: "data", symlink: "../other" };
  assert.notEqual(skillTreeHash([a, l1]), skillTreeHash([a, l2]));
  assert.notEqual(skillTreeHash([a, l1]), skillTreeHash([a]));
  // NFC: a decomposed name hashes like the composed one
  assert.equal(skillTreeHash([{ path: "cafe\u0301.md", bytes: enc("q") }]), skillTreeHash([{ path: "caf\u00e9.md", bytes: enc("q") }]));
});

// text

test("sanitizeText strips terminal control, bidi and zero-width characters", () => {
  const cases: Array<[string, string]> = [
    ["plain text", "plain text"],
    ["tab\tand\nnewline", "tab\tand\nnewline"],
    ["\u001b[31mred\u001b[0m", "[31mred[0m"],
    ["a\u0007b\u0008c\rd", "abcd"],
    ["x\u007fy\u009bz", "xyz"],
    ["\u202eevil\u202c", "evil"],
    ["\u2066iso\u2069", "iso"],
    ["zero\u200bwidth\ufeff", "zerowidth"],
    ["line\u2028para\u2029", "linepara"],
    ["arabic\u061cmark", "arabicmark"],
    ["caf\u00e9 \u4e2d\u6587", "caf\u00e9 \u4e2d\u6587"],
  ];
  for (const [input, want] of cases) assert.equal(sanitizeText(input), want, JSON.stringify(input));
  assert.equal(sanitizeLine("a\tb\nc\u001bd"), "a b cd");
});

// envelope + errors

test("okDoc / errDoc build schema-1 documents with the full command name", () => {
  assert.deepEqual(okDoc("list", { n: 1 }), { schema: 1, ok: true, command: "skills list", data: { n: 1 } });
  assert.equal(okDoc("skills show", null).command, "skills show");
  assert.equal(okDoc("ui", null).command, "ui");
  assert.deepEqual(errDoc("move", "E-SKILL-EXISTS", "taken"), { schema: 1, ok: false, command: "skills move", error: { code: "E-SKILL-EXISTS", message: "taken" } });
  const withData = errDoc("move", "E-SKILL-TRACKED", "tracked", "use --allow-tracked", { plan: 1 });
  assert.deepEqual(withData.error, { code: "E-SKILL-TRACKED", message: "tracked", hint: "use --allow-tracked" });
  assert.deepEqual(withData.data, { plan: 1 });
  const line = jsonLine(okDoc("list", []));
  assert.ok(line.endsWith("\n"));
  assert.equal(line.trim().includes("\n"), false);
});

test("notImplemented throws a SkillsError with E-NOT-IMPLEMENTED", () => {
  assert.throws(
    () => notImplemented("rulecast skills list", "S9"),
    (e: unknown) => isSkillsError(e) && e.code === E_NOT_IMPLEMENTED && e.message.includes("S9"),
  );
  assert.equal(isSkillsError(new Error("x")), false);
  const e = new SkillsError("E-SKILL-NOT-FOUND", "no such skill", "try list");
  assert.equal(e.hint, "try list");
  assert.equal(new Set(SKILLS_CODES).size, SKILLS_CODES.length);
  for (const c of SKILLS_CODES) assert.match(c, /^[EWI]-[A-Z-]+$/);
  for (const c of ["E-SKILL-TRACKED", "E-SKILL-RESERVED-NAME", "E-SKILL-TOO-LARGE", "E-SKILL-JOURNAL", "I-SKILL-HASH-SKIPPED"]) {
    assert.ok((SKILLS_CODES as readonly string[]).includes(c), c);
  }
});

// runid

test("runId is a sortable, folder-safe UTC stamp with a random suffix", () => {
  const id = runId(new Date("2026-01-02T03:04:05.678Z"));
  assert.match(id, /^20260102T030405678-[0-9a-f]{6}$/);
  assert.notEqual(runId(new Date(0)), runId(new Date(0)));
  assert.ok(runId(new Date("2026-01-01T00:00:00Z")) < runId(new Date("2026-01-02T00:00:00Z")));
});

// locate

test("findConsumerFile: explicit, upwards, skips source folders", async () => {
  const root = await mkdtemp(join(tmpdir(), "rulecast-locate-"));
  try {
    const repo = join(root, "shop-web");
    await mkdir(join(repo, "src", "deep"), { recursive: true });
    await writeFile(join(repo, "rulecast.config.json"), "{}");
    assert.deepEqual(await findConsumerFile(join(repo, "src", "deep"), undefined, false), { file: join(repo, "rulecast.config.json") });
    assert.deepEqual(await findConsumerFile(repo, "missing.json", false), { missing: join(repo, "missing.json") });
    assert.deepEqual(await findConsumerFile(repo, "rulecast.config.json", false), { file: join(repo, "rulecast.config.json") });
    const src = join(root, "team-rules");
    await mkdir(src, { recursive: true });
    await writeFile(join(src, "rulecast.config.json"), "{}");
    await writeFile(join(src, "rulecast.source.json"), "{}");
    const found = await findConsumerFile(src, undefined, true);
    assert.notEqual(found.file, join(src, "rulecast.config.json"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// lock refresh (T-SKL-42)

test("T-SKL-42 a live holder with refreshMs is not taken over after staleMs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rulecast-lock-"));
  const file = join(dir, "lock");
  try {
    const release = await acquireLock(file, { staleMs: 150, refreshMs: 30 });
    await new Promise((r) => setTimeout(r, 300));
    await assert.rejects(acquireLock(file, { staleMs: 150, waitMs: 200 }), LockError);
    const info = JSON.parse(await readFile(file, "utf8")) as { started: number };
    assert.ok(Date.now() - info.started < 150, "started was refreshed");
    await release();
    const again = await acquireLock(file, { staleMs: 150, waitMs: 200 });
    await again();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("T-SKL-42 without refreshMs an old lock is stale and taken over (sync behaviour unchanged)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rulecast-lock-"));
  const file = join(dir, "lock");
  try {
    const first = await acquireLock(file, { staleMs: 100 });
    await new Promise((r) => setTimeout(r, 200));
    const second = await acquireLock(file, { staleMs: 100, waitMs: 500 });
    await first(); // must not remove the lock now owned by `second`
    await readFile(file, "utf8");
    await second();
    await assert.rejects(readFile(file, "utf8"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Every diagnostic code that a skills module can emit is declared (design §17.8).

/** Pre-§17 codes (§§1-16) and HTTP-only codes of the UI (§17.8); everything else must be in SKILLS_CODES. */
const CODE_ALLOWLIST: ReadonlySet<string> = new Set([
  // reused from §§1-16
  "E-CONFIG-BAD-VALUE",
  "E-CONFIG-READ",
  "E-FM-UNCLOSED",
  "E-INTERNAL",
  "E-LOCK",
  "E-TARGET-MISSING",
  "E-TARGET-NOT-ROOT",
  // HTTP-only codes of the local UI
  "E-SKILL-BLOCKED",
  "E-UI-AUTH",
  "E-UI-BAD-REQUEST",
  "E-UI-HOST",
  "E-UI-MEDIA-TYPE",
  "E-UI-METHOD",
  "E-UI-NOT-FOUND",
  "E-UI-ORIGIN",
  "E-UI-PLAN-UNKNOWN",
  "E-UI-SESSION",
  "E-UI-STOPPED",
  "E-UI-TOO-LARGE",
]);

function sourceFiles(abs: string): string[] {
  if (statSync(abs).isFile()) return [abs];
  const out: string[] = [];
  for (const e of readdirSync(abs, { withFileTypes: true })) {
    const p = join(abs, e.name);
    if (e.isDirectory()) out.push(...sourceFiles(p));
    else if (e.name.endsWith(".ts")) out.push(p);
  }
  return out;
}

test("every code literal in the skills sources is declared in SKILLS_CODES or explicitly allowlisted", () => {
  const src = fileURLToPath(new URL("../../src/", import.meta.url));
  const declared = new Set<string>(SKILLS_CODES);
  const found = new Map<string, string>();
  for (const rel of ["skills", "cli/skills", "ui", "cli/ui.ts"]) {
    for (const file of sourceFiles(join(src, ...rel.split("/")))) {
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(/["'`][^"'`\n]*?(\b[EWI]-[A-Z0-9-]+\b)/g)) {
        const code = (m[1] as string).replace(/-+$/, "");
        if (!found.has(code)) found.set(code, file);
      }
    }
  }
  assert.ok(found.size > 40, "the scan finds the codes");
  for (const [code, file] of found) {
    assert.ok(declared.has(code) || CODE_ALLOWLIST.has(code), `${code} (in ${file}) is neither in SKILLS_CODES nor in the allowlist`);
  }
  for (const code of CODE_ALLOWLIST) assert.ok(!declared.has(code), `${code} is declared; drop it from the allowlist`);
});
