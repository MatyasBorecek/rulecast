const RULE_SEGMENT = /^[a-z0-9][a-z0-9._-]*$/;
const NAME = /^[a-z0-9][a-z0-9-]*$/;
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/;

/** Windows treats `con.txt` like `con`, so the part before the first dot is what counts. */
function isReserved(segment: string): boolean {
  return RESERVED.test((segment.split(".")[0] ?? "").toLowerCase());
}

/** Why a rule id segment is invalid, or undefined when it is fine (design §3 "Id charset"). */
export function ruleSegmentProblem(segment: string): string | undefined {
  if (!RULE_SEGMENT.test(segment)) {
    return "must match [a-z0-9][a-z0-9._-]* (lowercase ASCII letters, digits, `.`, `_`, `-`)";
  }
  if (segment.endsWith(".")) return "must not end with `.`";
  if (isReserved(segment)) return "is a reserved Windows device name";
  return undefined;
}

/** Why a skill or agent name is invalid, or undefined when it is fine. */
export function nameProblem(name: string): string | undefined {
  if (!NAME.test(name)) return "must match [a-z0-9][a-z0-9-]* (lowercase ASCII letters, digits, `-`)";
  if (isReserved(name)) return "is a reserved Windows device name";
  return undefined;
}

/** Sort comparator by Unicode code point (UTF-8 byte order), independent of locale. */
export function compareCodePoints(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}
