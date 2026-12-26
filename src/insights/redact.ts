// Pure: hides anything that looks like a credential in a text that is about to be printed.

const HIDDEN = "[redacted]";

const PATTERNS: Array<[RegExp, string]> = [
  // user:password@host
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, `$1${HIDDEN}@`],
  // known token prefixes, JWTs and private keys
  [/\b(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|github_pat|glpat|xox[abeoprs]|npm|AKIA|ASIA|AIza|ATATT|hf)[-_A-Za-z0-9]{12,}/g, HIDDEN],
  [/\beyJ[\w-]{8,}(?:\.[\w-]+){0,2}/g, HIDDEN],
  // "password: x", "heslo je x", "token=x"
  [/\b(pass(?:word|wd|phrase)?|pwd|heslo|hesla|pin|secret|token|api[-_ ]?key|credentials?)(\s*(?:[:=]|\bis\b|\bje\b)\s*)\S+/giu, `$1$2${HIDDEN}`],
];
/** A long run of letters and digits mixed is a key, not a word. */
const LONG_MIXED = /[A-Za-z0-9+/_-]{20,}={0,2}/g;

export function redact(text: string): string {
  const t = PATTERNS.reduce((s, [re, to]) => s.replace(re, to), text);
  return t.replace(LONG_MIXED, (m) => (/\d/.test(m) && /[A-Za-z]/.test(m) ? HIDDEN : m));
}
