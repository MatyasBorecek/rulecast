import { mkdir, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export class LockError extends Error {
  constructor(file: string) {
    super(`another rulecast run holds ${file}`);
    this.name = "LockError";
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface LockOptions {
  waitMs?: number;
  staleMs?: number;
  /**
   * When set, the holder rewrites `started` every `refreshMs` while it still owns the lock, so a long-running live
   * holder is never taken over as stale. Keep it well below `staleMs`. Default: no refresh (sync behaviour).
   */
  refreshMs?: number;
}

/** Create-exclusive lock file holding pid and start time. Stale when the pid is gone or the lock is older than `staleMs`. */
export async function acquireLock(file: string, options: LockOptions = {}): Promise<() => Promise<void>> {
  const waitMs = options.waitMs ?? 10_000;
  const staleMs = options.staleMs ?? 10 * 60_000;
  await mkdir(dirname(file), { recursive: true });
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const fh = await open(file, "wx");
      const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      try {
        await fh.writeFile(JSON.stringify({ pid: process.pid, started: Date.now(), token }));
      } catch (err) {
        await fh.close().catch(() => undefined);
        await rm(file, { force: true });
        throw err;
      }
      await fh.close();
      let refreshing: Promise<void> = Promise.resolve();
      const timer =
        options.refreshMs !== undefined && options.refreshMs > 0
          ? setInterval(() => {
              refreshing = refreshing.then(async () => {
                const cur = await readFile(file, "utf8").catch(() => "");
                if (!cur.includes(token)) return;
                await writeFile(file, JSON.stringify({ pid: process.pid, started: Date.now(), token })).catch(() => undefined);
              });
            }, options.refreshMs)
          : undefined;
      timer?.unref();
      return async () => {
        if (timer) clearInterval(timer);
        await refreshing;
        // Only remove the lock if it is still ours (it may have been taken over as stale).
        const cur = await readFile(file, "utf8").catch(() => "");
        if (cur.includes(token)) await rm(file, { force: true });
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    let stale = false;
    const before = await readFile(file, "utf8").catch(() => undefined);
    try {
      const info = JSON.parse(await readFile(file, "utf8")) as { pid?: number; started?: number };
      stale = typeof info.pid !== "number" || !pidAlive(info.pid) || Date.now() - (info.started ?? 0) > staleMs;
    } catch {
      // unreadable or half-written: give the holder a chance, but a file this old is a leftover of a crash
      stale = await stat(file).then((st) => Date.now() - st.mtimeMs > staleMs, () => false);
    }
    if (stale) {
      // Re-read right before removing so a lock that someone else just took over is not deleted.
      const again = await readFile(file, "utf8").catch(() => undefined);
      if (again === before) await rm(file, { force: true });
      continue;
    }
    if (Date.now() >= deadline) throw new LockError(file);
    await sleep(40);
  }
}
