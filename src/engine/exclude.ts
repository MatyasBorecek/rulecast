import { TMP_PREFIX } from "./fsx.js";
import { compareCodePoints } from "../source/ids.js";

export const BLOCK_BEGIN = "# >>> rulecast managed block (do not edit; run `rulecast sync`) >>>";
export const BLOCK_END = "# <<< rulecast managed block <<<";

export class ExcludeMarkersError extends Error {
  constructor(detail: string) {
    super(`the rulecast block markers in .git/info/exclude are ${detail}`);
    this.name = "ExcludeMarkersError";
  }
}

/** Escapes a repo-relative path into a rooted gitignore pattern (design §7.3). */
export function excludePattern(path: string): string {
  let out = path.replace(/[\\*?[]/g, (c) => `\\${c}`);
  if (/^[#!]/.test(out)) out = `\\${out}`;
  out = out.replace(/ +$/, (m) => m.replace(/ /g, "\\ "));
  return `/${out}`;
}

function blockLines(paths: readonly string[]): string[] {
  const sorted = [...new Set(paths)].sort(compareCodePoints);
  return [BLOCK_BEGIN, `${TMP_PREFIX}*`, ...sorted.map(excludePattern), BLOCK_END];
}

const stripEol = (line: string) => line.replace(/\r?\n$/, "");

/**
 * Pure rewrite of the exclude file text: replaces (or appends, or removes) the managed block and leaves every other
 * byte alone. Throws `ExcludeMarkersError` for unbalanced or duplicated markers.
 */
export function rewriteExclude(text: string, paths: readonly string[]): string {
  const tokens = text === "" ? [] : text.split(/(?<=\n)/);
  const begins: number[] = [];
  const ends: number[] = [];
  tokens.forEach((t, i) => {
    const l = stripEol(t);
    if (l === BLOCK_BEGIN) begins.push(i);
    else if (l === BLOCK_END) ends.push(i);
  });
  if (begins.length > 1 || ends.length > 1) throw new ExcludeMarkersError("duplicated");
  if (begins.length !== ends.length) throw new ExcludeMarkersError("unbalanced");
  const firstEol = /\r?\n/.exec(text)?.[0] ?? "\n";
  const wanted = paths.length > 0;

  if (begins.length === 1) {
    const b = begins[0] as number;
    const e = ends[0] as number;
    if (e < b) throw new ExcludeMarkersError("out of order");
    const endTok = tokens[e] as string;
    const endEol = /\r?\n$/.exec(endTok)?.[0] ?? "";
    if (!wanted) {
      let from = b;
      if (from > 0 && stripEol(tokens[from - 1] as string) === "") from--;
      return [...tokens.slice(0, from), ...tokens.slice(e + 1)].join("");
    }
    const lines = blockLines(paths);
    const rendered = lines.map((l, i) => (i === lines.length - 1 ? l + endEol : l + firstEol)).join("");
    return tokens.slice(0, b).join("") + rendered + tokens.slice(e + 1).join("");
  }

  if (!wanted) return text;
  let head = text;
  if (head !== "" && !/\n$/.test(head)) head += firstEol;
  if (head !== "") head += firstEol;
  return head + blockLines(paths).map((l) => l + firstEol).join("");
}
