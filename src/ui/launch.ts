// Owner: S12. Opens the UI URL in the default browser, only with `--open` (design §17.12 rule 7).
import { spawn as nodeSpawn } from "node:child_process";
import type { SpawnOptions } from "node:child_process";

export const URL_PATTERN = /^http:\/\/127\.0\.0\.1:\d+\/#[0-9a-f]+$/;

/** The launcher command for `url` on `platform`. Throws when the URL does not match `URL_PATTERN`. */
export function launcherArgv(url: string, platform: NodeJS.Platform): string[] {
  if (!URL_PATTERN.test(url)) throw new Error("refusing to open a URL that is not a local rulecast UI address");
  if (platform === "win32") return ["rundll32", "url.dll,FileProtocolHandler", url];
  if (platform === "darwin") return ["open", url];
  return ["xdg-open", url];
}

/** The part of `child_process.spawn` the launcher uses; tests inject a fake. */
export type SpawnFn = (command: string, args: readonly string[], options: SpawnOptions) => {
  once(event: "error", listener: (err: Error) => void): unknown;
  once(event: "spawn", listener: () => void): unknown;
  unref(): void;
};

/**
 * Opens `url` with `spawn(argv, {shell: false})`. Resolves false (never throws) when the URL is refused or the
 * launcher cannot start; the caller has already printed the URL, which is the fallback.
 */
export async function openBrowser(url: string, platform: NodeJS.Platform = process.platform, spawnFn: SpawnFn = nodeSpawn as SpawnFn): Promise<boolean> {
  let argv: string[];
  try {
    argv = launcherArgv(url, platform);
  } catch {
    return false;
  }
  const [command, ...args] = argv as [string, ...string[]];
  return new Promise<boolean>((resolve) => {
    try {
      const child = spawnFn(command, args, { shell: false, stdio: "ignore", detached: true, windowsHide: true });
      child.once("error", () => resolve(false));
      child.once("spawn", () => {
        child.unref();
        resolve(true);
      });
    } catch {
      resolve(false);
    }
  });
}
