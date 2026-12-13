// Owner: contract. The only place where native and POSIX path styles are converted for skills code.
import { createHash } from "node:crypto";
import { foldKey } from "../engine/paths.js";
import type { PosixPath, Scope } from "./model.js";

/** Native path to POSIX style. Only on win32 are backslashes separators; elsewhere a backslash is a file name char. */
export function toPosix(native: string, platform: NodeJS.Platform = process.platform): PosixPath {
  return platform === "win32" ? native.replace(/\\/g, "/") : native;
}

/** POSIX-style path to the native style of `platform`. */
export function toNative(p: PosixPath, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? p.replace(/\//g, "\\") : p;
}

/** Drops trailing slashes except on a root ("/", "C:/"). */
function trimTrailing(p: PosixPath): PosixPath {
  let out = p;
  while (out.length > 1 && out.endsWith("/") && !/^[A-Za-z]:\/$/.test(out)) out = out.slice(0, -1);
  return out;
}

const hex12 = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex").slice(0, 12);

/**
 * Stable id of a skill entry: 12 hex of sha256(scope + "\0" + foldKey(dir)). Backslashes count as separators and
 * trailing slashes are dropped, so the id is the same for any slash style or case.
 */
export function entryId(scope: Scope, dir: PosixPath): string {
  return hex12(`${scope}\0${foldKey(trimTrailing(toPosix(dir, "win32")))}`);
}

/** Stable id of a repo: 12 hex of sha256 over the fold key of its root. The UI addresses repos by this id only. */
export function repoId(root: PosixPath): string {
  return hex12(foldKey(trimTrailing(toPosix(root, "win32"))));
}
