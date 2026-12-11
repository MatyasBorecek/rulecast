import { randomBytes } from "node:crypto";
import { mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

export const TMP_PREFIX = ".rulecast-tmp-";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Writes via a temp file in the same directory plus rename; rename retries on EBUSY/EPERM (file open in an editor). */
export async function atomicWrite(file: string, data: Uint8Array | string): Promise<void> {
  const tmp = join(dirname(file), `${TMP_PREFIX}${randomBytes(6).toString("hex")}`);
  await writeFile(tmp, data);
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(tmp, file);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if ((code === "EBUSY" || code === "EPERM") && attempt < 3) {
          await sleep(25 * 2 ** attempt);
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

/** Creates `dir` and returns the directories that did not exist before (outermost first). */
export async function mkdirTracked(dir: string, stopAt: string): Promise<string[]> {
  const created: string[] = [];
  let probe = dir;
  const chain: string[] = [];
  while (probe !== stopAt && probe !== dirname(probe)) {
    chain.push(probe);
    probe = dirname(probe);
  }
  for (const d of chain.reverse()) {
    try {
      await mkdir(d);
      created.push(d);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  return created;
}

/** Removes leftover `.rulecast-tmp-*` files directly inside `dirs`. */
export async function cleanTempFiles(dirs: Iterable<string>): Promise<void> {
  for (const d of new Set(dirs)) {
    let names: string[];
    try {
      names = await readdir(d);
    } catch {
      continue;
    }
    for (const n of names) if (basename(n).startsWith(TMP_PREFIX)) await rm(join(d, n), { force: true }).catch(() => undefined);
  }
}

export async function isEmptyDir(dir: string): Promise<boolean> {
  try {
    return (await readdir(dir)).length === 0;
  } catch {
    return false;
  }
}
