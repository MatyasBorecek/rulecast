// Import discipline of the skills modules: pure logic stays testable without disk or network.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SRC = fileURLToPath(new URL("../../src/", import.meta.url));

/** Module specifiers a file loads at run time; `import type` / `export type` lines are erased by the compiler and do not count. */
function imports(rel: string): string[] {
  const text = readFileSync(join(SRC, ...rel.split("/")), "utf8");
  return [...text.matchAll(/^\s*(?:import|export)\b(?!\s+type\b)[^;]*?\bfrom\s+["']([^"']+)["']/gm), ...text.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)].map(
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

/**
 * Every module reachable from `rel` through relative imports (including `rel`). Only modules under skills/ and ui/
 * are followed: shared engine helpers (e.g. foldKey in engine/paths.ts) also serve I/O code and are out of scope.
 */
function reachable(rel: string): string[] {
  const seen = new Set<string>();
  const queue = [rel];
  while (queue.length > 0) {
    const f = queue.pop() as string;
    if (seen.has(f)) continue;
    seen.add(f);
    for (const spec of imports(f)) {
      if (!spec.startsWith(".")) continue;
      const dir = f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "";
      const target = join(dir, spec.replace(/\.js$/, ".ts")).split("\\").join("/");
      if (/^(?:skills|ui|insights)\//.test(target)) queue.push(target);
    }
  }
  return [...seen];
}

test("pure skills modules do not touch fs or http, transitively", () => {
  const pure = ["skills/resolve.ts", "skills/doctor.ts", "skills/cost.ts", "skills/views.ts", "skills/plan.ts", "skills/usage.ts", "ui/api.ts", ...filesUnder("insights")];
  for (const f of pure) {
    for (const g of reachable(f)) {
      const bad = imports(g).filter((s) => ["fs", "fs/promises", "http"].includes(norm(s)));
      assert.deepEqual(bad, [], `${f} must stay pure, but ${g} imports ${bad.join(", ")}`);
    }
  }
});

test("usage, transcripts and the reports over them never reach the network", () => {
  for (const f of ["skills/usage.ts", "skills/transcripts.ts", "cli/audit.ts", "cli/repeats.ts", ...filesUnder("insights")]) {
    const bad = imports(f).filter((s) => ["net", "http", "https", "http2", "dgram", "tls"].includes(norm(s)));
    assert.deepEqual(bad, [], `${f} must not import network modules`);
  }
});
