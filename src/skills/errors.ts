// Owner: contract. Error type every skills module throws for user-facing failures.

/**
 * A user-facing failure of a skills command. The CLI prints `<code>: <message>` (plus the hint), or the schema-1
 * error document under `--json`, and exits 2.
 */
export class SkillsError extends Error {
  readonly code: string;
  readonly hint: string | undefined;
  constructor(code: string, message: string, hint?: string) {
    super(message);
    this.name = "SkillsError";
    this.code = code;
    this.hint = hint;
  }
}

export const E_NOT_IMPLEMENTED = "E-NOT-IMPLEMENTED";

/** Thrown by contract stubs until the owning phase lands. `what` names the function, `phase` the owner (e.g. "S9"). */
export function notImplemented(what: string, phase: string): never {
  throw new SkillsError(E_NOT_IMPLEMENTED, `\`${what}\` is not implemented yet (planned for phase ${phase}).`);
}

export function isSkillsError(err: unknown): err is SkillsError {
  return err instanceof SkillsError;
}

/** Every diagnostic code of the skills commands (design §17.8). The prefix is the severity. */
export const SKILLS_CODES = [
  "E-NOT-IMPLEMENTED",
  "E-USAGE",
  "E-TEST-GUARD",
  "E-SKILL-NOT-FOUND",
  "E-SKILL-AMBIGUOUS",
  "E-SKILL-MANAGED",
  "E-SKILL-READONLY",
  "E-SKILL-EXISTS",
  "E-SKILL-RESERVED-NAME",
  "E-SKILL-LINK",
  "E-SKILL-VERIFY",
  "E-SKILL-PLAN-STALE",
  "E-SKILL-SOURCE-BUSY",
  "E-SKILL-CWD",
  "E-SKILL-TRACKED",
  "E-SKILL-OVERRIDE-UNSUPPORTED",
  "E-SKILL-LONG-PATH",
  "E-SKILL-TOO-LARGE",
  "E-SKILL-JOURNAL",
  "E-SETTINGS-PARSE",
  "E-SETTINGS-DUPLICATE-KEY",
  "E-SETTINGS-ROUNDTRIP",
  "E-SETTINGS-BUSY",
  "E-RESTORE-UNKNOWN-RUN",
  "E-UI-PORT",
  "W-SKILL-SHADOWED",
  "W-SKILL-DRIFT",
  "W-SKILL-NO-DESCRIPTION",
  "W-SKILL-DESC-TRUNCATED",
  "W-SKILL-FRONTMATTER",
  "W-SKILL-NAME-MISMATCH",
  "W-SKILL-NAME-CHARS",
  "W-SKILL-RESERVED-NAME",
  "W-SKILL-LONG",
  "W-SKILL-CASE-CLASH",
  "W-SKILL-ENCODING",
  "W-SKILL-BUDGET",
  "W-SCAN-TRUNCATED",
  "W-FILE-ENCODING",
  "W-SKILL-PROMOTE-SHADOWS",
  "W-SKILL-OVERRIDE-NAME-WIDE",
  "W-SKILL-OVERRIDE-MASKED",
  "W-OVERRIDE-CHANGED",
  "W-SKILL-TRACKED",
  "W-USAGE-FORMAT",
  "I-SKILL-DUPLICATE",
  "I-SKILL-COMMAND-SHADOWED",
  "I-SKILL-SCOPE-UNKNOWN",
  "I-SKILL-UNREADABLE",
  "I-SKILL-HASH-SKIPPED",
  "I-SKILL-UNTRACKED",
  "I-SETTINGS-RELOAD",
  "I-SKILL-RECOVERED",
  "I-USAGE-EXPERIMENTAL",
] as const;
export type SkillsCode = (typeof SKILLS_CODES)[number];
