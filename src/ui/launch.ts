// Owner: S12. Contract stub: keep the signatures, replace the bodies.
// Rules (design §17.12 item 7): only with `--open`; the URL must match URL_PATTERN; spawn(argv, {shell: false}).
import { notImplemented } from "../skills/errors.js";

export const URL_PATTERN = /^http:\/\/127\.0\.0\.1:\d+\/#[0-9a-f]+$/;

/** Pure. `rundll32 url.dll,FileProtocolHandler <url>` (win32), `open <url>` (darwin), `xdg-open <url>` (others). */
export function launcherArgv(url: string, platform: NodeJS.Platform): string[] {
  void url;
  void platform;
  return notImplemented("launcherArgv", "S12");
}

/** Opens the browser; resolves false when the launch failed (the printed URL is the fallback). */
export async function openBrowser(url: string, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  void url;
  void platform;
  return notImplemented("openBrowser", "S12");
}
