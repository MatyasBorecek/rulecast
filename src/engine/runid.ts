import { createHash } from "node:crypto";

/**
 * Run id used for backup folders (`sync`) and skills journals: a compact UTC timestamp plus 6 random hex chars,
 * e.g. `20260101T120000123-a1b2c3`. Sorts by time; safe as a folder name on every platform.
 */
export function runId(now: Date = new Date()): string {
  return `${now.toISOString().replace(/[-:.]/g, "").slice(0, 18)}-${createHash("sha256").update(String(Math.random())).digest("hex").slice(0, 6)}`;
}
