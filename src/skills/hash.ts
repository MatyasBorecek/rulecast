// Owner: contract. Tree hashes of a skill folder.
import { createHash } from "node:crypto";
import { hashBytes } from "../engine/hash.js";
import { TMP_PREFIX } from "../engine/fsx.js";
import type { PosixPath } from "./model.js";

/** One item of a skill folder: a file with its bytes, or a link with its target. Paths are relative and POSIX. */
export type TreeItem = { path: PosixPath; bytes: Uint8Array } | { path: PosixPath; symlink: string };

const rawHash = (bytes: Uint8Array): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

/** sha256 over raw bytes, no normalisation, as `"sha256:<hex>"`. This is `SkillFile.rawHash`. */
export function rawFileHash(bytes: Uint8Array): string {
  return rawHash(bytes);
}

function treeHash(items: ReadonlyArray<TreeItem>, fileHash: (path: string, bytes: Uint8Array) => string): string {
  const rows = items
    .map((it) => ({ it, key: it.path.normalize("NFC") }))
    .filter(({ key }) => !key.split("/").some((seg) => seg.startsWith(TMP_PREFIX)))
    // Plain code-unit order, independent of locale.
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const h = createHash("sha256");
  for (const { it, key } of rows) {
    if ("symlink" in it) h.update(`${key}\0symlink:${it.symlink}\n`, "utf8");
    else h.update(`${key}\0${fileHash(key, it.bytes)}\n`, "utf8");
  }
  return `sha256:${h.digest("hex")}`;
}

/**
 * CRLF-insensitive tree hash (`SkillEntry.hash`), for duplicate and drift detection. Items are sorted by NFC path in
 * code-unit order; each contributes `${path}\0${hashBytes(path, bytes)}\n` (a link: `${path}\0symlink:${target}\n`).
 * Anything under a `.rulecast-tmp-*` segment is skipped.
 */
export function skillTreeHash(items: ReadonlyArray<TreeItem>): string {
  return treeHash(items, hashBytes);
}

/** Same as `skillTreeHash` over raw bytes (`SkillEntry.rawHash`). Used for copy verification, preconditions, backups. */
export function skillRawTreeHash(items: ReadonlyArray<TreeItem>): string {
  return treeHash(items, (_path, bytes) => rawHash(bytes));
}
