// Import discipline of the skills modules: pure logic stays testable without disk or network.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SRC = fileURLToPath(new URL("../../src/", import.meta.url));

function imports(rel: string): string[] {
  const text = readFileSync(join(SRC, ...rel.split("/")), "utf8");
  return [...text.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s+["']([^"']+)["']/gm), ...text.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)].map(
    (m) => m[1] as string,
  );
}

function filesUnder(rel: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(join(SRC, ...rel.split("/")), { withFileTypes: true })) {
    const p = `${rel}/${e.name}`;
    if (e.isDirectory()) out.push(...filesUnder(p));
    else if (e.name.endsWith(".ts")) out.push(p);
  }
  return out;
}

const norm = (spec: string) => spec.replace(/^node:/, "");

test("only src/skills/env.ts imports node:os", () => {
  for (const f of filesUnder("skills")) {
    if (f === "skills/env.ts") continue;
    assert.ok(!imports(f).some((s) => norm(s) === "os"), `${f} must not import node:os (use SkillsEnv)`);
  }
});

test("pure skills modules do not touch fs or http", () => {
  const pure = ["skills/resolve.ts", "skills/doctor.ts", "skills/cost.ts", "skills/views.ts", "skills/plan.ts", "skills/usage.ts", "ui/api.ts"];
  for (const f of pure) {
    const bad = imports(f).filter((s) => ["fs", "fs/promises", "http"].includes(norm(s)));
    assert.deepEqual(bad, [], `${f} must stay pure`);
  }
});

test("usage and transcripts never reach the network", () => {
  for (const f of ["skills/usage.ts", "skills/transcripts.ts"]) {
    const bad = imports(f).filter((s) => ["net", "http", "https", "http2", "dgram", "tls"].includes(norm(s)));
    assert.deepEqual(bad, [], `${f} must not import network modules`);
  }
});
