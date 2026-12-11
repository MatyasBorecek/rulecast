import { lstat, realpath } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
// eslint-disable-next-line no-control-regex
const FORBIDDEN_CHARS = /[<>:"|?*\\\u0000-\u001f]/;

/** Why a single path segment cannot be used on every OS, or undefined when it is fine. */
export function segmentProblem(segment: string): string | undefined {
  if (segment === "") return "empty path segment";
  if (segment === "." || segment === "..") return `\`${segment}\` segment`;
  if (FORBIDDEN_CHARS.test(segment)) return "contains a character that is not allowed on Windows (`<>:\"|?*\\` or a control character)";
  if (/[. ]$/.test(segment)) return "ends with a dot or a space (Windows drops it)";
  if (RESERVED.test(segment.split(".")[0] ?? "")) return "is a reserved Windows device name";
  return undefined;
}

/** Why a planned repo-relative path is unsafe, or undefined. Pure; filesystem checks live in `assertContained`. */
export function plannedPathProblem(path: string): string | undefined {
  if (path === "") return "empty path";
  if (path.includes("\\")) return "contains a backslash (paths are POSIX)";
  if (path.startsWith("/")) return "is absolute";
  if (/^[a-zA-Z]:/.test(path)) return "starts with a drive letter";
  const segments = path.split("/");
  for (const s of segments) {
    const p = segmentProblem(s);
    if (p) return `segment \`${s}\` ${p}`;
  }
  if ((segments[0] ?? "").toLowerCase() === ".git") return "is inside `.git/`";
  return undefined;
}

/** Key for collision detection: NFC + lower case, so output is identical on every host OS. */
export function foldKey(path: string): string {
  return path.normalize("NFC").toLowerCase();
}

export interface PathConflict {
  code: "E-PLAN-CASE-COLLISION" | "E-PLAN-PATH-CONFLICT";
  paths: [string, string];
}

/** Case/NFC collisions and file-vs-directory conflicts among planned paths. */
export function findPlanConflicts(paths: readonly string[]): PathConflict[] {
  const out: PathConflict[] = [];
  const seen = new Map<string, string>();
  for (const p of [...paths].sort()) {
    const k = foldKey(p);
    const prev = seen.get(k);
    if (prev !== undefined) {
      out.push({ code: "E-PLAN-CASE-COLLISION", paths: [prev, p] });
    } else seen.set(k, p);
  }
  const files = new Set([...seen.keys()]);
  for (const [k, p] of seen) {
    const parts = k.split("/");
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join("/");
      if (files.has(parent)) out.push({ code: "E-PLAN-PATH-CONFLICT", paths: [seen.get(parent) as string, p] });
    }
  }
  return out;
}

const CASE_INSENSITIVE = process.platform === "win32" || process.platform === "darwin";
const cmpKey = (p: string): string => (CASE_INSENSITIVE ? p.toLowerCase() : p);

function isInside(root: string, candidate: string): boolean {
  const r = cmpKey(root);
  const c = cmpKey(candidate);
  return c === r || c.startsWith(r.endsWith(sep) ? r : r + sep);
}

/** Absolute path of `rel` under `root`, joined with the native separator. */
export function absolute(root: string, rel: string): string {
  return resolve(root, ...rel.split("/"));
}

/**
 * Throws `UnsafePathError` when writing `rel` would leave `root`: the real path of the deepest existing parent must be
 * inside the real root, and the target itself must not be a symlink/junction (design §5 hard safety rules).
 */
export async function assertContained(root: string, rel: string): Promise<void> {
  const realRoot = await realpath(root);
  const target = absolute(root, rel);
  let probe = dirname(target);
  for (;;) {
    try {
      const real = await realpath(probe);
      if (!isInside(realRoot, real)) throw new UnsafePathError(rel, `resolves outside the repository (${real})`);
      break;
    } catch (err) {
      if (err instanceof UnsafePathError) throw err;
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
      const parent = dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }
  try {
    const st = await lstat(target);
    if (st.isSymbolicLink()) {
      // Writes and deletes replace/remove the link itself, so an in-repo link is harmless; one pointing out is refused.
      const real = await realpath(target).catch(() => undefined);
      if (real === undefined || !isInside(realRoot, real)) throw new UnsafePathError(rel, "is a symlink or junction leading outside the repository");
    }
  } catch (err) {
    if (err instanceof UnsafePathError) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
  }
}

export class UnsafePathError extends Error {
  readonly path: string;
  constructor(path: string, reason: string) {
    super(`unsafe path \`${path}\`: ${reason}`);
    this.name = "UnsafePathError";
    this.path = path;
  }
}
