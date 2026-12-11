import assert from "node:assert/strict";
import test from "node:test";
import { BLOCK_BEGIN, BLOCK_END, ExcludeMarkersError, excludePattern, rewriteExclude } from "../src/engine/exclude.js";
import { hashBytes } from "../src/engine/hash.js";
import { parseManifest, serializeManifest } from "../src/engine/manifest.js";
import type { Manifest } from "../src/engine/manifest.js";
import { findPlanConflicts, foldKey, plannedPathProblem, segmentProblem } from "../src/engine/paths.js";

test("paths: Windows-hostile segments are rejected on every OS", () => {
  for (const bad of ["con", "NUL", "com1.txt", "lpt9", "a:b", "a?", "trailing.", "trailing ", "", "..", "a\\b", "x\u0001"]) {
    assert.ok(segmentProblem(bad), `expected a problem for ${JSON.stringify(bad)}`);
  }
  for (const ok of ["naming.md", "console", "com10", ".fake", "a b", "ünï.md"]) {
    assert.equal(segmentProblem(ok), undefined, ok);
  }
});

test("paths: planned paths must be relative, POSIX and outside .git", () => {
  for (const bad of ["", "/etc/x", "C:/x", "C:x", "a\\b", "a/../b", "../x", ".git/hooks/pre-commit", ".GIT/config", "a//b", "a/con/b"]) {
    assert.ok(plannedPathProblem(bad), `expected a problem for ${JSON.stringify(bad)}`);
  }
  for (const ok of ["CLAUDE.md", ".github/copilot-instructions.md", ".cursor/rules/rulecast--a.mdc", ".gitignore", ".github/x.md"]) {
    assert.equal(plannedPathProblem(ok), undefined, ok);
  }
});

test("paths: case, NFC and file-vs-directory conflicts are found", () => {
  assert.equal(foldKey("A/\u00e9"), foldKey("a/e\u0301"));
  assert.deepEqual(findPlanConflicts(["a/b.md", "a/c.md"]), []);
  assert.equal(findPlanConflicts(["a/B.md", "a/b.md"])[0]?.code, "E-PLAN-CASE-COLLISION");
  assert.equal(findPlanConflicts(["a", "a/b.md"])[0]?.code, "E-PLAN-PATH-CONFLICT");
});

test("hash: CRLF in text files is not drift, binary files are hashed raw", () => {
  const lf = Buffer.from("a\nb\n");
  const crlf = Buffer.from("a\r\nb\r\n");
  assert.equal(hashBytes("x.md", lf), hashBytes("x.md", crlf));
  assert.match(hashBytes("x.md", lf), /^sha256:[0-9a-f]{64}$/);
  assert.notEqual(hashBytes("x.bin", lf), hashBytes("x.bin", crlf));
  const withNul = Buffer.from([0x61, 0x0d, 0x0a, 0x00]);
  assert.notEqual(hashBytes("x.md", withNul), hashBytes("x.md", Buffer.from([0x61, 0x0a, 0x00])));
});

test("exclude: block is appended, rewritten in place, and removed; user lines and EOLs survive", () => {
  const added = rewriteExclude("node_modules\n", ["b.md", "a.md"]);
  assert.equal(added, `node_modules\n\n${BLOCK_BEGIN}\n.rulecast-tmp-*\n/a.md\n/b.md\n${BLOCK_END}\n`);
  assert.equal(rewriteExclude(added, ["b.md", "a.md"]), added, "idempotent");
  const changed = rewriteExclude(added, ["c.md"]);
  assert.match(changed, /\/c\.md/);
  assert.doesNotMatch(changed, /\/a\.md/);
  assert.equal(rewriteExclude(added, []), "node_modules\n");
  assert.equal(rewriteExclude("", []), "");

  const crlf = `mine\r\n${BLOCK_BEGIN}\r\n/old\r\n${BLOCK_END}\r\ntail\r\n`;
  const out = rewriteExclude(crlf, ["new.md"]);
  assert.ok(out.startsWith("mine\r\n") && out.endsWith("tail\r\n"), JSON.stringify(out));
  assert.match(out, /\/new\.md/);
});

test("exclude: unbalanced or duplicated markers are an error, patterns are escaped", () => {
  assert.throws(() => rewriteExclude(`${BLOCK_BEGIN}\n`, []), ExcludeMarkersError);
  assert.throws(() => rewriteExclude(`${BLOCK_END}\n`, []), ExcludeMarkersError);
  assert.throws(() => rewriteExclude(`${BLOCK_BEGIN}\n${BLOCK_END}\n${BLOCK_BEGIN}\n${BLOCK_END}\n`, []), ExcludeMarkersError);
  assert.equal(excludePattern("a b.md"), "/a b.md");
  assert.equal(excludePattern("#x.md"), "/\\#x.md");
  assert.equal(excludePattern("a[1]*.md"), "/a\\[1]\\*.md");
});

const sample: Manifest = {
  schema: 1,
  generation: 3,
  tool: { name: "rulecast", version: "0.0.0" },
  mode: "stealth",
  source: { spec: "./rules", kind: "path", resolved: null, treeHash: "sha256:00" },
  adapters: ["claude"],
  files: {
    "z.md": { kind: "managed", hash: "sha256:1", adapter: "claude", origin: "rules/z.md" },
    "a.md": { kind: "seed", hash: "sha256:2", adapter: "claude", origin: "seed/a.md", pendingHash: "sha256:3" },
  },
  dirs: [".fake"],
};

test("manifest: serialisation is canonical (sorted keys, trailing newline) and round-trips", () => {
  const text = serializeManifest(sample);
  assert.ok(text.endsWith("}\n"));
  assert.ok(text.indexOf('"a.md"') < text.indexOf('"z.md"'));
  assert.deepEqual(parseManifest(text, "m"), parseManifest(serializeManifest(parseManifest(text, "m")), "m"));
  assert.equal(parseManifest(text, "m").files["a.md"]?.pendingHash, "sha256:3");
});

test("manifest: corrupt, newer and hostile manifests are refused with a code", () => {
  const code = (text: string) => {
    try {
      parseManifest(text, "m");
    } catch (e) {
      return (e as { code?: string }).code;
    }
    return undefined;
  };
  assert.equal(code("{"), "E-MANIFEST-CORRUPT");
  assert.equal(code("[]"), "E-MANIFEST-CORRUPT");
  assert.equal(code(JSON.stringify({ ...sample, schema: 99 })), "E-MANIFEST-NEWER");
  assert.equal(code(JSON.stringify({ ...sample, mode: "x" })), "E-MANIFEST-CORRUPT");
  assert.equal(code(JSON.stringify({ ...sample, files: { "../x": sample.files["z.md"] } })), "E-MANIFEST-CORRUPT");
  assert.equal(code(JSON.stringify({ ...sample, files: { ".git/config": sample.files["z.md"] } })), "E-MANIFEST-CORRUPT");
  assert.equal(code(JSON.stringify({ ...sample, dirs: ["/abs"] })), "E-MANIFEST-CORRUPT");
});
