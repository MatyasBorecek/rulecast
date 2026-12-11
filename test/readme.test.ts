import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { main } from "../src/cli/main.js";

const readme = readFileSync(fileURLToPath(new URL("../README.md", import.meta.url)), "utf8");
const COMMANDS = ["sync", "check", "init", "import"];

async function help(...argv: string[]): Promise<string> {
  let out = "";
  const code = await main([...argv, "--help"], { stdout: (t) => (out += t), stderr: () => {}, cwd: process.cwd(), env: {} });
  assert.equal(code, 0);
  return out;
}

/** Text inside backticks (inline spans and fenced code), joined per line. */
function codeText(line: string, inFence: boolean): string {
  if (inFence) return line;
  return [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1]).join(" ");
}

test("every `rulecast <command>` and --flag shown in the README exists in --help", async () => {
  const helps = new Map<string, string>();
  for (const c of COMMANDS) helps.set(c, await help(c));
  const top = await help();
  let inFence = false;
  let checked = 0;
  for (const line of readme.split(/\r?\n/)) {
    if (line.trimStart().startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    const code = codeText(line, inFence);
    const m = /\brulecast(?:@\S+)? +([a-z]+)/.exec(code);
    if (!m) continue;
    const cmd = m[1] as string;
    // Only lines that really invoke rulecast, not prose such as "rulecast writes".
    if (!COMMANDS.includes(cmd)) {
      assert.fail(`README shows unknown command "rulecast ${cmd}": ${line}`);
    }
    for (const f of code.matchAll(/(?<![\w-])--[a-z][a-z-]*/g)) {
      const flag = f[0];
      assert.ok(helps.get(cmd)!.includes(flag) || top.includes(flag), `README line uses ${flag} but \`rulecast ${cmd} --help\` lacks it: ${line}`);
      checked++;
    }
  }
  assert.ok(checked >= 4, "expected the README to show several flags");
});

test("flags in README inline spans that name rulecast options exist somewhere in --help", async () => {
  const all = [await help(), ...(await Promise.all(COMMANDS.map((c) => help(c))))].join("\n");
  // the comparison section quotes other tools' flags
  const section = readme.replace(/^## How it compares[\s\S]*?(?=^## )/m, "");
  for (const m of section.matchAll(/`(--[a-z][a-z-]*)(?: [^`]*)?`/g)) {
    assert.ok(all.includes(m[1] as string), `README mentions ${m[1]} which is in no --help`);
  }
});
