// Owner: S12. Contract stub: keep the signature, replace the body.
import { notImplemented } from "../skills/errors.js";
import type { CliIo } from "./main.js";
import type { Run } from "./run-context.js";

/** `rulecast ui` (experimental): URL on stderr (`{url, port}` with --json); browser only with --open (design §17.12). */
export async function runUi(parsed: Run, io: CliIo): Promise<number> {
  void parsed;
  void io;
  return notImplemented("rulecast ui", "S12");
}
