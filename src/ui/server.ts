// Owner: S12. Contract stub: keep the signature, replace the body.
// Rules (design §17.12): listen on 127.0.0.1 only; `Host` must be exactly `127.0.0.1:<port>` (else 421); token only
// in `X-Rulecast-Token`; bootstrap code in the URL fragment, single use, 120 s, exchanged at `POST /api/session`;
// idle stop after 30 min, hard stop after 8 h. Static files come from
// `fileURLToPath(new URL("./static/", import.meta.url))` (copied to dist by scripts/copy-static.mjs).
import { notImplemented } from "../skills/errors.js";
import type { UiDeps } from "./api.js";

export async function startUiServer(opts: {
  port: number;
  deps: Omit<UiDeps, "token">;
  idleMs?: number;
}): Promise<{ url: string; port: number; close(): Promise<void> }> {
  void opts;
  return notImplemented("startUiServer", "S12");
}
