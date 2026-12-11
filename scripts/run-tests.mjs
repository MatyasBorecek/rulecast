// Runs every test/**/*.test.ts with node:test through tsx. Done by hand because `node --test` glob handling
// differs between Node 20 and 22.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function collect(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "fixtures" || entry.name === "node_modules") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collect(full));
    else if (entry.name.endsWith(".test.ts")) out.push(relative(root, full));
  }
  return out.sort();
}

const files = collect(join(root, "test"));
if (files.length === 0) {
  console.error("no test files found");
  process.exit(1);
}
const extra = process.argv.slice(2);
const result = spawnSync(process.execPath, ["--import", "tsx", "--test", ...extra, ...files], {
  cwd: root,
  stdio: "inherit",
});
process.exit(result.status ?? 1);
