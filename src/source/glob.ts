import { readdir, stat } from "node:fs/promises";
import { isAbsolute, join, parse, resolve } from "node:path";

/**
 * The small glob dialect of design §9.2: `*` matches inside one `/` segment, `**` crosses segments, `?` is one
 * character. No braces, no negation, no character classes.
 */
export function globToRegExp(pattern: string): RegExp {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i] as string;
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        i++;
        // `**/` also matches zero segments
        if (pattern[i + 1] === "/") {
          i++;
          re += "(?:.*/)?";
        } else re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

export function matchGlob(pattern: string, text: string): boolean {
  return globToRegExp(pattern).test(text);
}

export const hasGlobChars = (s: string): boolean => /[*?]/.test(s);

const CASE_INSENSITIVE = process.platform === "win32" || process.platform === "darwin";

/** Directories a filesystem glob never descends into (design §10): `node_modules` and dot-folders. */
const skipped = (name: string, patternSegment: string): boolean =>
  name === "node_modules" ? patternSegment !== "node_modules" : name.startsWith(".") && !patternSegment.startsWith(".");

async function isDir(p: string): Promise<boolean> {
  return stat(p).then((s) => s.isDirectory(), () => false);
}

/**
 * Expands a path pattern (segments split on `/` or `\`) to existing directories, sorted. A pattern without glob
 * characters yields itself when it is a directory. Relative patterns resolve against `base`.
 */
export async function expandDirGlob(base: string, pattern: string): Promise<string[]> {
  const abs = isAbsolute(pattern) ? pattern : resolve(base, pattern);
  const root = parse(abs).root;
  const segments = abs.slice(root.length).split(/[\\/]+/).filter((s) => s !== "");
  let level: string[] = [root];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i] as string;
    const next: string[] = [];
    if (!hasGlobChars(seg)) {
      for (const dir of level) {
        const p = join(dir, seg);
        if (await isDir(p)) next.push(p);
      }
    } else if (seg === "**") {
      // zero or more directories
      const walk = async (dir: string): Promise<void> => {
        next.push(dir);
        for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
          if (!e.isDirectory() || skipped(e.name, seg)) continue;
          await walk(join(dir, e.name));
        }
      };
      for (const dir of level) await walk(dir);
    } else {
      const re = globToRegExp(CASE_INSENSITIVE ? seg.toLowerCase() : seg);
      for (const dir of level) {
        for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
          if (skipped(e.name, seg)) continue;
          if (!re.test(CASE_INSENSITIVE ? e.name.toLowerCase() : e.name)) continue;
          const p = join(dir, e.name);
          if (e.isDirectory() || (e.isSymbolicLink() && (await isDir(p)))) next.push(p);
        }
      }
    }
    level = [...new Set(next)];
    if (level.length === 0) return [];
  }
  return level.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
