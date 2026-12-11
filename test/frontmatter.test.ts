import assert from "node:assert/strict";
import { test } from "node:test";
import { formatDiagnostic, parseFrontmatter } from "../src/index.js";

test("no frontmatter: whole text is the body", () => {
  const fm = parseFrontmatter("just text\n");
  assert.equal(fm.present, false);
  assert.equal(fm.body, "just text\n");
  assert.deepEqual(fm.data, {});
  assert.equal(fm.bodyLine, 1);
});

test("parses data, body and line numbers", () => {
  const fm = parseFrontmatter("---\na: 1\nb:\n  - x\n---\nbody\n");
  assert.equal(fm.present, true);
  assert.deepEqual(fm.data, { a: 1, b: ["x"] });
  assert.equal(fm.body, "body\n");
  assert.equal(fm.bodyLine, 6);
  assert.equal(fm.keyLine("a"), 2);
  assert.equal(fm.keyLine("b"), 3);
  assert.equal(fm.valueLine("a"), 2);
  assert.equal(fm.keyLine("missing"), undefined);
});

test("empty frontmatter block is an empty mapping", () => {
  const fm = parseFrontmatter("---\n---\nbody");
  assert.equal(fm.present, true);
  assert.deepEqual(fm.data, {});
  assert.equal(fm.errors.length, 0);
});

test("unclosed frontmatter", () => {
  const fm = parseFrontmatter("---\na: 1\n");
  assert.equal(fm.errors[0]?.code, "E-FM-UNCLOSED");
});

test("invalid YAML carries a file line", () => {
  const fm = parseFrontmatter("---\na: 1\nb: [x\n---\n");
  assert.equal(fm.errors[0]?.code, "E-FM-YAML");
  assert.ok((fm.errors[0]?.line ?? 0) >= 3);
});

test("scalar frontmatter is not a mapping", () => {
  assert.equal(parseFrontmatter("---\njust a string\n---\n").errors[0]?.code, "E-FM-NOT-MAPPING");
});

test("a --- line inside the body does not end anything", () => {
  const fm = parseFrontmatter("---\na: 1\n---\nx\n---\ny\n");
  assert.equal(fm.body, "x\n---\ny\n");
});

test("formatDiagnostic prints code, location and hint", () => {
  const text = formatDiagnostic({ code: "E-X", severity: "error", message: "bad", origin: "rules/a.md", line: 3, hint: "fix it" });
  assert.equal(text, "E-X: bad (rules/a.md:3)\n  hint: fix it");
  assert.equal(formatDiagnostic({ code: "W-Y", severity: "warning", message: "m" }), "W-Y: m");
});
