// Encoding of the instruction files agents load (design §18.5). Reads only; looks at the bytes, never at the content.
import type { Stats } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { Diagnostic } from "../diagnostics.js";
import type { DiscoverOptions, Inventory, PosixPath } from "./model.js";
import { toNative } from "./paths.js";
import { newRootState, rootDiagnostics, SCAN_LIMITS, tick, type RootState } from "./scan.js";

/** Instruction files are small; a longer one is judged by its first part. */
const MAX_BYTES = 1024 * 1024;

interface Layout {
  files: string[];
  /** Folders searched for files with this ending. */
  folders: Array<[dir: string, ending: string]>;
}

const REPO: Layout = {
  files: ["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", ".claude/CLAUDE.md", ".github/copilot-instructions.md"],
  folders: [[".claude/rules", ".md"], [".cursor/rules", ".mdc"], [".github/instructions", ".md"]],
};
const PERSONAL: Layout = { files: ["CLAUDE.md"], folders: [["rules", ".md"]] };

/** What is wrong with the encoding of a text file, or undefined. `partial`: the bytes may end inside a character. */
export function encodingProblem(bytes: Uint8Array, partial = false): string | undefined {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "is UTF-16 LE";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return "is UTF-16 BE";
  if (bytes.includes(0)) return "contains NUL bytes";
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: partial });
    return undefined;
  } catch {
    return "is not valid UTF-8";
  }
}

const missing = (err: unknown): boolean => ["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "");

/** Stats of `rel` below the root; undefined when it is missing, unreadable or behind a link. */
async function plain(st: RootState, rel: string): Promise<Stats | undefined> {
  const parts = rel.split("/");
  let last: Stats | undefined;
  for (let i = 1; i <= parts.length; i++) {
    try {
      last = await lstat(join(toNative(st.root), ...parts.slice(0, i)));
    } catch (err) {
      if (!missing(err)) st.unreadable++;
      return undefined;
    }
    if (last.isSymbolicLink()) return undefined;
  }
  return last;
}

async function checkFile(st: RootState, rel: string, out: Diagnostic[]): Promise<void> {
  const path = `${st.root.replace(/\/$/, "")}/${rel}`;
  let problem: string | undefined;
  try {
    const file = await open(toNative(path), "r");
    try {
      const buf = new Uint8Array(Math.min((await file.stat()).size, MAX_BYTES));
      const { bytesRead } = await file.read(buf, 0, buf.length, 0);
      problem = encodingProblem(buf.subarray(0, bytesRead), bytesRead === MAX_BYTES);
    } finally {
      await file.close();
    }
  } catch (err) {
    if (!missing(err)) st.unreadable++;
    return;
  }
  if (problem === undefined) return;
  out.push({
    code: "W-FILE-ENCODING",
    severity: "warning",
    message: `${rel} ${problem}: agents may load it as noise or not at all`,
    path,
    hint: "save the file as UTF-8",
  });
}

async function walk(st: RootState, rel: string, ending: string, depth: number, out: Diagnostic[]): Promise<void> {
  if (depth > SCAN_LIMITS.maxDepth) {
    st.reasons.add("depth");
    return;
  }
  let entries;
  try {
    entries = await readdir(join(toNative(st.root), ...rel.split("/")), { withFileTypes: true });
  } catch (err) {
    if (!missing(err)) st.unreadable++;
    return;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const e of entries) {
    if (!tick(st)) return;
    // A link is neither a file nor a directory here.
    if (e.isDirectory()) await walk(st, `${rel}/${e.name}`, ending, depth + 1, out);
    else if (e.isFile() && e.name.toLowerCase().endsWith(ending)) await checkFile(st, `${rel}/${e.name}`, out);
  }
}

async function checkRoot(root: PosixPath, layout: Layout): Promise<Diagnostic[]> {
  const st = newRootState(root);
  const out: Diagnostic[] = [];
  for (const rel of layout.files) if ((await plain(st, rel))?.isFile()) await checkFile(st, rel, out);
  for (const [dir, ending] of layout.folders) if ((await plain(st, dir))?.isDirectory()) await walk(st, dir, ending, 1, out);
  return [...out, ...rootDiagnostics(st)];
}

/** `W-FILE-ENCODING` for the instruction files of every known repo and of the personal scope, as far as `scopes` allow. */
export async function instructionFileFindings(inv: Inventory, scopes?: DiscoverOptions["scopes"]): Promise<Diagnostic[]> {
  const wanted = (s: "personal" | "project") => !scopes || scopes.length === 0 || scopes.includes(s);
  const found = await Promise.all([
    ...(wanted("personal") ? [checkRoot(inv.claudeHome, PERSONAL)] : []),
    ...(wanted("project") ? inv.repos.map((r) => checkRoot(r.root, REPO)) : []),
  ]);
  // The home folder can be a known repo itself: `~/.claude/CLAUDE.md` is then found twice.
  const seen = new Set<string>();
  return found.flat().filter((d) => {
    const key = `${d.code}\0${(d.path ?? "").normalize("NFC").toLowerCase()}`;
    return !seen.has(key) && seen.add(key);
  });
}
