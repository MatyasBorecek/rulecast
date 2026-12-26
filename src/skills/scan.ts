// Owner: S9. Tolerant scanner of skills and commands directories (design §17.3 walk rules).
import { lstat, readdir, readFile, readlink, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Diagnostic } from "../diagnostics.js";
import { foldKey } from "../engine/paths.js";
import { TMP_PREFIX } from "../engine/fsx.js";
import { hashBytes } from "../engine/hash.js";
import { parseFrontmatter } from "../frontmatter.js";
import { skillRawTreeHash, skillTreeHash, rawFileHash } from "./hash.js";
import type { TreeItem } from "./hash.js";
import { DEFAULT_MAX_DESC_CHARS } from "./model.js";
import type { PosixPath, Scope, SkillEntry, SkillFile } from "./model.js";
import { entryId, toNative, toPosix } from "./paths.js";

/** Walk limits (design §17.3). Mutable so tests can shrink them; production code never changes them. */
export const SCAN_LIMITS = {
  maxDepth: 6,
  maxEntries: 200_000,
  maxMs: 10_000,
  /** A skill tree over this many bytes is not hashed (`I-SKILL-HASH-SKIPPED`). */
  maxHashBytes: 100 * 1024 * 1024,
};

/** Most bytes of `SKILL.md` that are read for metadata. */
export const MAX_SKILL_MD_BYTES = 256 * 1024;
/** The frontmatter must close within this many bytes. */
export const MAX_FRONTMATTER_BYTES = 64 * 1024;
/** `SKILL.md` longer than this many lines gets `W-SKILL-LONG`. */
export const LONG_SKILL_LINES = 500;

export interface ScanResult {
  entries: SkillEntry[];
  /** Root-level findings: `W-SCAN-TRUNCATED`, `I-SKILL-UNREADABLE`. */
  diagnostics: Diagnostic[];
}

export interface RootState {
  root: PosixPath;
  start: number;
  entries: number;
  stopped: boolean;
  reasons: Set<"depth" | "entries" | "time">;
  unreadable: number;
  /** dev:ino of the directories on the current descent path. */
  path: Set<string>;
  rootKey?: string;
  rootReal?: string;
}

export function newRootState(root: PosixPath): RootState {
  return { root, start: Date.now(), entries: 0, stopped: false, reasons: new Set(), unreadable: 0, path: new Set() };
}

/** Counts one directory entry against the limits; false once the walk must stop. */
export function tick(st: RootState): boolean {
  if (st.stopped) return false;
  st.entries++;
  if (st.entries > SCAN_LIMITS.maxEntries) {
    st.reasons.add("entries");
    st.stopped = true;
    return false;
  }
  if (Date.now() - st.start >= SCAN_LIMITS.maxMs) {
    st.reasons.add("time");
    st.stopped = true;
    return false;
  }
  return true;
}

export function rootDiagnostics(st: RootState): Diagnostic[] {
  const out: Diagnostic[] = [];
  if (st.reasons.size > 0) {
    out.push({
      code: "W-SCAN-TRUNCATED",
      severity: "warning",
      message: `scan of ${st.root} stopped at the ${[...st.reasons].join("/")} limit; the result is partial`,
      path: st.root,
      hint: "narrow the scan (a smaller --root) or remove deep or huge folders",
    });
  }
  if (st.unreadable > 0) {
    out.push({
      code: "I-SKILL-UNREADABLE",
      severity: "info",
      message: `${st.unreadable} ${st.unreadable === 1 ? "entry" : "entries"} under ${st.root} could not be read`,
      path: st.root,
    });
  }
  return out;
}

const SKIP_NAMES = new Set([".git", "node_modules"]);
const skipName = (name: string): boolean => SKIP_NAMES.has(name) || name.startsWith(TMP_PREFIX);
const codeUnitSort = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const idOf = (s: { dev: bigint; ino: bigint }): string | undefined => (s.ino === 0n ? undefined : `${s.dev}:${s.ino}`);

export function parseBool(v: unknown, fallback: boolean): boolean {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v === 1 ? true : v === 0 ? false : fallback;
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    if (["true", "yes", "on", "1"].includes(s)) return true;
    if (["false", "no", "off", "0"].includes(s)) return false;
  }
  return fallback;
}

/** True when Claude Code would refuse the name: control, format (zero-width, bidi), private-use, odd blanks, `<` `>`. */
export function badNameChars(name: string): boolean {
  if (/[<>]/u.test(name)) return true;
  if (/[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}]/u.test(name)) return true;
  // Blanks: only a single plain space between words.
  if (/[\p{Zs}]/u.test(name.replace(/ /g, ""))) return true;
  if (/^ | $| {2,}/.test(name)) return true;
  return false;
}

export const isReservedName = (name: string): boolean => {
  const k = foldKey(name);
  return k === "anthropic-skills" || k.startsWith("anthropic-skills:");
};

interface Meta {
  frontmatter: Record<string, unknown>;
  /** The YAML does not parse, but the block has a `description:` line: it exists, only strict parsers cannot read it. */
  unreadDescription?: boolean;
  diagnostics: Diagnostic[];
}

const KNOWN_KEYS = ["name", "description", "when_to_use", "allowed-tools", "user-invocable", "disable-model-invocation"];

function decodeMeta(bytes: Uint8Array, path: PosixPath, lines: number, wantLong: boolean): Meta {
  const diags: Diagnostic[] = [];
  const truncated = bytes.length > MAX_SKILL_MD_BYTES;
  let slice = bytes.subarray(0, MAX_SKILL_MD_BYTES);
  const utf16 = slice.length >= 2 && ((slice[0] === 0xff && slice[1] === 0xfe) || (slice[0] === 0xfe && slice[1] === 0xff));
  let text: string | undefined;
  if (!utf16) {
    if (slice.length >= 3 && slice[0] === 0xef && slice[1] === 0xbb && slice[2] === 0xbf) slice = slice.subarray(3);
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(slice, { stream: truncated });
    } catch {
      text = undefined;
    }
  }
  if (text === undefined) {
    diags.push({
      code: "W-SKILL-ENCODING",
      severity: "warning",
      message: utf16 ? "file has a UTF-16 byte order mark; it is read without metadata" : "file is not valid UTF-8; it is read without metadata",
      path,
      hint: "save the file as UTF-8",
    });
    if (wantLong && lines > LONG_SKILL_LINES) diags.push(longDiag(path, lines));
    return { frontmatter: {}, diagnostics: diags };
  }

  let head = text;
  if (slice.length > MAX_FRONTMATTER_BYTES) {
    head = new TextDecoder("utf-8", { fatal: false }).decode(slice.subarray(0, MAX_FRONTMATTER_BYTES));
  }
  const fm = parseFrontmatter(head);
  let data: Record<string, unknown> = {};
  let unreadDescription = false;
  if (fm.present) {
    const unclosed = fm.errors.find((e) => e.code === "E-FM-UNCLOSED");
    if (unclosed) {
      diags.push({
        code: "W-SKILL-FRONTMATTER",
        severity: "warning",
        message: bytes.length > MAX_FRONTMATTER_BYTES ? "frontmatter is not closed within the first 64 KiB" : "frontmatter is not closed (missing closing `---` line)",
        path,
        line: 1,
        hint: "close the block with a line containing only `---`",
      });
    } else if (fm.errors.length > 0) {
      const e = fm.errors[0] as { message: string; line: number };
      diags.push({
        code: "W-SKILL-FRONTMATTER",
        severity: "warning",
        message: `frontmatter is not valid YAML (${e.message.replace(/^invalid YAML: /, "")}); Claude Code may still read it leniently, but strict YAML parsers and other tools cannot`,
        path,
        line: e.line,
        hint: "put values that contain `: `, ` #` or quotes in single quotes (write `'` inside as `''`)",
      });
      unreadDescription = head.split("\n", fm.bodyLine - 2).some((l) => /^description[ \t]*:[ \t]*\S/.test(l));
    } else {
      data = fm.data;
    }
  } else {
    // `---` must be on line 1. A block further down that looks like metadata is a misplaced frontmatter.
    const ls = head.split("\n").slice(0, 200);
    const open = ls.findIndex((l) => /^---[ \t]*\r?$/.test(l));
    if (open > 0) {
      const close = ls.findIndex((l, i) => i > open && /^---[ \t]*\r?$/.test(l));
      if (close > open) {
        const inner = parseFrontmatter(`---\n${ls.slice(open + 1, close).join("\n")}\n---\n`);
        if (inner.errors.length === 0 && Object.keys(inner.data).some((k) => KNOWN_KEYS.includes(k))) {
          diags.push({
            code: "W-SKILL-FRONTMATTER",
            severity: "warning",
            message: `frontmatter starts on line ${open + 1}; it must start on line 1, so it is ignored`,
            path,
            line: open + 1,
            hint: "move the `---` block to the top of the file",
          });
        }
      }
    }
  }
  if (wantLong && lines > LONG_SKILL_LINES) diags.push(longDiag(path, lines));
  return { frontmatter: data, diagnostics: diags, ...(unreadDescription ? { unreadDescription } : {}) };
}

const longDiag = (path: PosixPath, lines: number): Diagnostic => ({
  code: "W-SKILL-LONG",
  severity: "warning",
  message: `SKILL.md has ${lines} lines (guidance: keep it under ${LONG_SKILL_LINES})`,
  path,
  hint: "move detail into separate files next to SKILL.md",
});

function countLines(bytes: Uint8Array): number {
  if (bytes.length === 0) return 0;
  let n = 0;
  for (const b of bytes) if (b === 0x0a) n++;
  return bytes[bytes.length - 1] === 0x0a ? n : n + 1;
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

interface Walked {
  files: Array<{ path: string; size: number; abs: string }>;
  items: TreeItem[];
  hasLinks: boolean;
  skipBytes: boolean;
}

async function walkTree(abs: string, rel: string, depth: number, st: RootState, out: Walked): Promise<void> {
  if (depth > SCAN_LIMITS.maxDepth) {
    st.reasons.add("depth");
    return;
  }
  let names: string[];
  try {
    names = await readdir(abs);
  } catch {
    st.unreadable++;
    return;
  }
  names.sort(codeUnitSort);
  for (const n of names) {
    if (skipName(n)) continue;
    if (!tick(st)) return;
    const p = join(abs, n);
    const r = rel === "" ? n : `${rel}/${n}`;
    let ls;
    try {
      ls = await lstat(p, { bigint: true });
    } catch {
      st.unreadable++;
      continue;
    }
    if (ls.isSymbolicLink()) {
      out.hasLinks = true;
      let target = "";
      try {
        target = await readlink(p);
      } catch {
        st.unreadable++;
      }
      out.items.push({ path: r, symlink: toPosix(target) });
    } else if (ls.isDirectory()) {
      const key = idOf(ls);
      if (key !== undefined && st.path.has(key)) continue;
      if (key !== undefined) st.path.add(key);
      await walkTree(p, r, depth + 1, st, out);
      if (key !== undefined) st.path.delete(key);
      if (st.stopped) return;
    } else if (ls.isFile()) {
      out.files.push({ path: r, size: Number(ls.size), abs: p });
    } else {
      out.hasLinks = true;
      out.items.push({ path: r, symlink: "special-file" });
    }
  }
}

interface FolderOptions {
  /** Link target when the folder itself is a followed link. */
  linkedTo?: PosixPath;
  synced?: boolean;
}

function finishEntry(entry: SkillEntry, scope: Scope, extra: Partial<SkillEntry>, synced: boolean): SkillEntry {
  let writable = (scope === "personal" || scope === "project") && !synced;
  Object.assign(entry, extra);
  if (extra.writable === false) writable = false;
  if (entry.scope === "managed" || entry.scope === "plugin") writable = false;
  entry.writable = writable;
  return entry;
}

function prefixed(name: string, extra: Partial<SkillEntry>): string {
  let out = name;
  if (extra.namespace) out = `${extra.namespace}:${out}`;
  if (extra.plugin) out = `${extra.plugin}:${out}`;
  return out;
}

/** Builds the entry for one skill folder, or undefined when the folder has no `SKILL.md`. */
async function loadSkill(folderAbs: string, root: PosixPath, folderName: string, scope: Scope, extra: Partial<SkillEntry>, st: RootState, opts: FolderOptions): Promise<SkillEntry | undefined> {
  const skillMd = join(folderAbs, "SKILL.md");
  try {
    const s = await stat(skillMd);
    if (!s.isFile()) return undefined;
  } catch {
    return undefined;
  }
  const dir = `${root}/${folderName}`;
  const walked: Walked = { files: [], items: [], hasLinks: false, skipBytes: false };
  const key = await lstat(folderAbs, { bigint: true }).then(idOf, () => undefined);
  const stat0 = await stat(folderAbs, { bigint: true }).then(idOf, () => undefined);
  const k = opts.linkedTo ? stat0 : key;
  if (k !== undefined) st.path.add(k);
  await walkTree(folderAbs, "", 2, st, walked);
  if (k !== undefined) st.path.delete(k);

  const total = walked.files.reduce((a, f) => a + f.size, 0);
  const skipHash = total > SCAN_LIMITS.maxHashBytes;
  const files: SkillFile[] = [];
  const items: TreeItem[] = [...walked.items];
  let skillBytes: Uint8Array | undefined;
  for (const f of walked.files) {
    const isSkillMd = f.path === "SKILL.md";
    if (skipHash && !isSkillMd) {
      files.push({ path: f.path, size: f.size, hash: "", rawHash: "" });
      continue;
    }
    let bytes: Uint8Array;
    try {
      bytes = await readFile(f.abs);
    } catch {
      st.unreadable++;
      continue;
    }
    if (isSkillMd) skillBytes = bytes;
    if (skipHash) {
      files.push({ path: f.path, size: f.size, hash: "", rawHash: "" });
    } else {
      files.push({ path: f.path, size: bytes.length, hash: hashBytes(f.path, bytes), rawHash: rawFileHash(bytes) });
      items.push({ path: f.path, bytes });
    }
  }
  if (!skillBytes) {
    try {
      skillBytes = await readFile(skillMd);
    } catch {
      st.unreadable++;
      return undefined;
    }
  }

  const skillPath = `${dir}/SKILL.md`;
  const meta = decodeMeta(skillBytes, skillPath, countLines(skillBytes), true);
  const fm = meta.frontmatter;
  const diagnostics = [...meta.diagnostics];
  const fmName = str(fm["name"]);
  const baseName = fmName !== undefined && fmName.trim() !== "" ? fmName : folderName;
  if (fmName !== undefined && fmName.trim() !== "" && fmName !== folderName) {
    diagnostics.push({ code: "W-SKILL-NAME-MISMATCH", severity: "warning", message: `frontmatter name \`${fmName}\` differs from the folder \`${folderName}\``, path: skillPath, hint: "rename the folder or the name so they match" });
  }
  nameChecks(baseName, folderName, skillPath, diagnostics);
  const description = str(fm["description"]);
  if ((description === undefined || description.trim() === "") && !meta.unreadDescription) {
    diagnostics.push({ code: "W-SKILL-NO-DESCRIPTION", severity: "warning", message: "SKILL.md has no description; Claude cannot decide when to use it", path: skillPath, hint: "add `description:` to the frontmatter" });
  }
  const { chars, capped } = listing(description, str(fm["when_to_use"]));
  if (capped) {
    diagnostics.push({ code: "W-SKILL-DESC-TRUNCATED", severity: "warning", message: `description plus when_to_use is over ${DEFAULT_MAX_DESC_CHARS} characters and is cut in the listing`, path: skillPath, hint: "shorten the description" });
  }
  if (skipHash) {
    diagnostics.push({ code: "I-SKILL-HASH-SKIPPED", severity: "info", message: "skill is over 100 MB; it is not hashed and cannot be moved or copied", path: dir });
  }

  const entry: SkillEntry = {
    id: entryId(scope, dir),
    name: prefixed(baseName, extra),
    folder: folderName,
    kind: "skill",
    scope,
    root,
    dir,
    ...(description !== undefined ? { description } : {}),
    frontmatter: fm,
    userInvocable: parseBool(fm["user-invocable"], true),
    modelInvocable: !parseBool(fm["disable-model-invocation"], false),
    listingChars: chars,
    listingCapped: capped,
    files: files.sort((a, b) => codeUnitSort(a.path, b.path)),
    bytes: files.reduce((a, f) => a + f.size, 0),
    hash: skipHash ? null : skillTreeHash(items),
    rawHash: skipHash ? null : skillRawTreeHash(items),
    ...(opts.linkedTo ? { linkedTo: opts.linkedTo } : {}),
    hasLinks: walked.hasLinks,
    writable: false,
    diagnostics,
  };
  return finishEntry(entry, scope, extra, opts.synced === true);
}

function nameChecks(name: string, folder: string, path: PosixPath, diagnostics: Diagnostic[]): void {
  if (badNameChars(name) || (name !== folder && badNameChars(folder))) {
    diagnostics.push({ code: "W-SKILL-NAME-CHARS", severity: "warning", message: "the name has characters Claude Code refuses (control, zero-width, bidi, private-use, unusual blanks, `<` or `>`)", path, hint: "use letters, digits, `-` and `_`" });
  }
  if (isReservedName(name) || isReservedName(folder)) {
    diagnostics.push({ code: "W-SKILL-RESERVED-NAME", severity: "warning", message: `\`${name}\` is a reserved name`, path, hint: "rename the skill" });
  }
}

export function listing(description: string | undefined, whenToUse: string | undefined, max = DEFAULT_MAX_DESC_CHARS): { chars: number; capped: boolean } {
  const raw = (description?.length ?? 0) + (whenToUse?.length ?? 0);
  return { chars: Math.min(raw, max), capped: raw > max };
}

/** Scans one skill folder (used for plugin roots that are a single skill). */
export async function scanSkillFolder(folder: PosixPath, scope: Scope, extra: Partial<SkillEntry>, st?: RootState): Promise<SkillEntry | undefined> {
  const idx = folder.replace(/\/+$/, "").lastIndexOf("/");
  const root = idx > 0 ? folder.slice(0, idx) : "/";
  const name = folder.slice(idx + 1);
  const state = st ?? newRootState(root);
  return loadSkill(toNative(folder), root, name, scope, extra, state, {});
}

async function scanCommands(root: PosixPath, scope: Scope, extra: Partial<SkillEntry>, st: RootState): Promise<SkillEntry[]> {
  const out: SkillEntry[] = [];
  const rootAbs = toNative(root);
  const walk = async (abs: string, rel: string, depth: number): Promise<void> => {
    if (depth > SCAN_LIMITS.maxDepth) {
      st.reasons.add("depth");
      return;
    }
    let names: string[];
    try {
      names = await readdir(abs);
    } catch (err) {
      if (rel !== "" || (err as NodeJS.ErrnoException).code !== "ENOENT") st.unreadable++;
      return;
    }
    names.sort(codeUnitSort);
    for (const n of names) {
      if (skipName(n)) continue;
      if (!tick(st)) return;
      const p = join(abs, n);
      const r = rel === "" ? n : `${rel}/${n}`;
      let ls;
      try {
        ls = await lstat(p, { bigint: true });
      } catch {
        st.unreadable++;
        continue;
      }
      if (ls.isDirectory()) {
        const key = idOf(ls);
        if (key !== undefined && st.path.has(key)) continue;
        if (key !== undefined) st.path.add(key);
        await walk(p, r, depth + 1);
        if (key !== undefined) st.path.delete(key);
        if (st.stopped) return;
        continue;
      }
      if (!n.toLowerCase().endsWith(".md")) continue;
      let hasLinks = false;
      let bytes: Uint8Array;
      let size: number;
      if (ls.isSymbolicLink()) {
        // A command file that is a link: read through it, but flag it.
        hasLinks = true;
        try {
          const s = await stat(p);
          if (!s.isFile()) continue;
          bytes = await readFile(p);
          size = bytes.length;
        } catch {
          st.unreadable++;
          continue;
        }
      } else if (ls.isFile()) {
        try {
          bytes = await readFile(p);
          size = bytes.length;
        } catch {
          st.unreadable++;
          continue;
        }
      } else continue;
      const dir = `${root}/${r}`;
      const cmdName = n.slice(0, -3);
      const meta = decodeMeta(bytes, dir, 0, false);
      const diagnostics = [...meta.diagnostics];
      nameChecks(cmdName, cmdName, dir, diagnostics);
      const fm = meta.frontmatter;
      const description = str(fm["description"]);
      const { chars, capped } = listing(description, str(fm["when_to_use"]));
      if (capped) {
        diagnostics.push({ code: "W-SKILL-DESC-TRUNCATED", severity: "warning", message: `description plus when_to_use is over ${DEFAULT_MAX_DESC_CHARS} characters and is cut in the listing`, path: dir, hint: "shorten the description" });
      }
      const items: TreeItem[] = [{ path: n, bytes }];
      const entry: SkillEntry = {
        id: entryId(scope, dir),
        name: prefixed(cmdName, extra),
        folder: r,
        kind: "command",
        scope,
        root,
        dir,
        ...(description !== undefined ? { description } : {}),
        frontmatter: fm,
        userInvocable: parseBool(fm["user-invocable"], true),
        modelInvocable: !parseBool(fm["disable-model-invocation"], false),
        listingChars: chars,
        listingCapped: capped,
        files: [{ path: n, size, hash: hashBytes(n, bytes), rawHash: rawFileHash(bytes) }],
        bytes: size,
        hash: skillTreeHash(items),
        rawHash: skillRawTreeHash(items),
        hasLinks,
        writable: false,
        diagnostics,
      };
      out.push(finishEntry(entry, scope, extra, false));
    }
  };
  await walk(rootAbs, "", 1);
  return out;
}

async function scanSkills(root: PosixPath, scope: Scope, extra: Partial<SkillEntry>, st: RootState): Promise<SkillEntry[]> {
  const out: SkillEntry[] = [];
  const rootAbs = toNative(root);
  let names: string[];
  try {
    names = await readdir(rootAbs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT" && (err as NodeJS.ErrnoException).code !== "ENOTDIR") st.unreadable++;
    return out;
  }
  const rs = await stat(rootAbs, { bigint: true }).catch(() => undefined);
  if (rs) {
    st.rootKey = idOf(rs);
    st.rootReal = await realpath(rootAbs).catch(() => rootAbs);
  }
  names.sort(codeUnitSort);

  const visit = async (parentAbs: string, parentPosix: PosixPath, list: string[], synced: boolean): Promise<void> => {
    for (const n of list) {
      if (skipName(n)) continue;
      if (parentPosix === root && n === ".trash") continue;
      if (!tick(st)) return;
      const abs = join(parentAbs, n);
      let ls;
      try {
        ls = await lstat(abs, { bigint: true });
      } catch {
        st.unreadable++;
        continue;
      }
      let linkedTo: PosixPath | undefined;
      if (ls.isSymbolicLink()) {
        let ts;
        try {
          ts = await stat(abs, { bigint: true });
        } catch {
          st.unreadable++;
          continue;
        }
        if (!ts.isDirectory()) continue;
        const real = await realpath(abs).catch(() => undefined);
        if (real === undefined) {
          st.unreadable++;
          continue;
        }
        // Loop: the link leads back to the scanned root or to something that contains it.
        const tkey = idOf(ts);
        const rr = st.rootReal ?? rootAbs;
        const contains = foldKey(toPosix(rr)) === foldKey(toPosix(real)) || foldKey(toPosix(rr)).startsWith(`${foldKey(toPosix(real)).replace(/\/+$/, "")}/`);
        if ((tkey !== undefined && tkey === st.rootKey) || contains) continue;
        linkedTo = toPosix(real);
      } else if (!ls.isDirectory()) {
        continue;
      }
      // `synced/` holds skills synced from elsewhere: a container unless it is itself a skill.
      if (n === "synced" && parentPosix === root) {
        const hasOwn = await stat(join(abs, "SKILL.md")).then((s) => s.isFile(), () => false);
        if (!hasOwn) {
          let inner: string[];
          try {
            inner = (await readdir(abs)).sort(codeUnitSort);
          } catch {
            st.unreadable++;
            continue;
          }
          await visit(abs, `${parentPosix}/${n}`, inner, true);
          if (st.stopped) return;
          continue;
        }
      }
      const entry = await loadSkill(abs, parentPosix, n, scope, extra, st, { ...(linkedTo ? { linkedTo } : {}), synced });
      if (entry) {
        // The entry's own root stays the scanned skills dir, also for `synced/` children.
        if (parentPosix !== root) {
          entry.root = root;
          entry.id = entryId(scope, entry.dir);
        }
        out.push(entry);
      }
      if (st.stopped) return;
    }
  };
  await visit(rootAbs, root, names, false);

  // Two folders that differ only by case.
  const byFold = new Map<string, SkillEntry[]>();
  for (const e of out) {
    const k = foldKey(e.folder);
    byFold.set(k, [...(byFold.get(k) ?? []), e]);
  }
  for (const group of byFold.values()) {
    if (group.length < 2 || new Set(group.map((g) => g.folder)).size < 2) continue;
    for (const e of group) {
      e.diagnostics.push({ code: "W-SKILL-CASE-CLASH", severity: "warning", message: `folders ${group.map((g) => `\`${g.folder}\``).join(" and ")} differ only by case`, path: e.dir, hint: "rename one of them; case-insensitive systems cannot hold both" });
    }
  }
  return out;
}

/**
 * Tolerant scanner of one `skills/` (or `commands/`) dir: one entry per skill folder or command file, frontmatter via
 * `parseFrontmatter`, file list with `hash` and `rawHash`, link detection. Never throws for a bad entry; records
 * diagnostics instead. `extra` is merged into each entry (repo, plugin, namespace, enabled, ...). A directory named
 * `commands` is read as commands, any other as skills. Root-level findings are dropped here; `scanSkillsDirFull`
 * returns them.
 */
export async function scanSkillsDir(root: PosixPath, scope: Scope, extra: Partial<SkillEntry>): Promise<SkillEntry[]> {
  return (await scanSkillsDirFull(root, scope, extra)).entries;
}

/** As `scanSkillsDir`, plus the root-level diagnostics (`W-SCAN-TRUNCATED`, `I-SKILL-UNREADABLE`). */
export async function scanSkillsDirFull(root: PosixPath, scope: Scope, extra: Partial<SkillEntry>): Promise<ScanResult> {
  const clean = root.length > 1 && !/^[A-Za-z]:\/$/.test(root) ? root.replace(/\/+$/, "") : root;
  const st = newRootState(clean);
  const isCommands = clean.split("/").pop() === "commands";
  const entries = isCommands ? await scanCommands(clean, scope, extra, st) : await scanSkills(clean, scope, extra, st);
  return { entries, diagnostics: rootDiagnostics(st) };
}
