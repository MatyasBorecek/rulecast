// Pure: the time window of `audit` and `repeats` (design §18.2).
import { SkillsError } from "../skills/errors.js";
import { parseSince } from "../skills/usage.js";

export interface Window {
  /** Start, inclusive; undefined = everything. */
  since?: Date;
  /** End, exclusive. */
  until: Date;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** `--until`: a date is the end of that local day, `Nd` is N x 24 h ago; never later than `now`. */
export function parseUntil(value: string, now: Date): Date {
  let t: Date;
  try {
    t = parseSince(value, now);
  } catch (err) {
    throw err instanceof SkillsError ? new SkillsError(err.code, err.message.replace("--since", "--until"), err.hint) : err;
  }
  if (DATE_ONLY.test(value)) t = new Date(t.getFullYear(), t.getMonth(), t.getDate() + 1);
  return t.getTime() < now.getTime() ? t : now;
}

export function parseWindow(since: string | undefined, until: string | undefined, now: Date): Window {
  const end = until === undefined ? now : parseUntil(until, now);
  if (since === undefined) return { until: end };
  const start = parseSince(since, now);
  if (start.getTime() >= end.getTime()) throw new SkillsError("E-USAGE", "--since must be before --until (and before now)");
  return { since: start, until: end };
}
