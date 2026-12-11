import assert from "node:assert/strict";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const GOLDEN_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "golden");

const updating = (): boolean => process.env["UPDATE_GOLDEN"] === "1";
const lf = (s: string): string => s.replace(/\r\n/g, "\n");

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** Compares `actual` with a golden file; with `UPDATE_GOLDEN=1` it rewrites the file instead. */
export async function expectGolden(name: string, actual: string, dir: string = GOLDEN_DIR): Promise<void> {
  const file = join(dir, name);
  if (updating()) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, actual);
    return;
  }
  assert.ok(await exists(file), `golden file missing: ${file} (run with UPDATE_GOLDEN=1 to create it)`);
  assert.equal(lf(actual), lf(await readFile(file, "utf8")), `golden mismatch: ${name} (UPDATE_GOLDEN=1 to accept)`);
}

/** Golden comparison of a JSON-serialisable value (stable 2-space pretty print). */
export async function expectGoldenJson(name: string, value: unknown, dir: string = GOLDEN_DIR): Promise<void> {
  await expectGolden(name, `${JSON.stringify(value, null, 2)}\n`, dir);
}

async function listFiles(root: string, prefix = ""): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(join(root, prefix), { withFileTypes: true })) {
    const rel = prefix === "" ? e.name : `${prefix}/${e.name}`;
    if (e.isDirectory()) out.push(...(await listFiles(root, rel)));
    else out.push(rel);
  }
  return out.sort();
}

/**
 * Compares a whole tree (`files`: relative POSIX path -> content) with a golden directory. Stale golden files are
 * reported; with `UPDATE_GOLDEN=1` the directory is rewritten and stale files are removed.
 */
export async function expectGoldenTree(name: string, files: Record<string, string>, dir: string = GOLDEN_DIR): Promise<void> {
  const root = join(dir, name);
  if (updating()) {
    await rm(root, { recursive: true, force: true });
    for (const [rel, content] of Object.entries(files)) {
      await mkdir(dirname(join(root, rel)), { recursive: true });
      await writeFile(join(root, rel), content);
    }
    return;
  }
  assert.ok(await exists(root), `golden tree missing: ${root} (run with UPDATE_GOLDEN=1 to create it)`);
  const expected = await listFiles(root);
  assert.deepEqual(Object.keys(files).sort(), expected, `golden tree ${name}: file list differs (UPDATE_GOLDEN=1 to accept)`);
  for (const rel of expected) {
    assert.equal(lf(files[rel] as string), lf(await readFile(join(root, rel), "utf8")), `golden mismatch: ${name}/${rel}`);
  }
}
