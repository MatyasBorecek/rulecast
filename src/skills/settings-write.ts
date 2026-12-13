// Owner: S10. Strict, minimal, byte-preserving edits of `skillOverrides.<name>` in a Claude Code settings file
// (design §17.10 rules 13-15), plus the previous-value records in `<state>/skills/overrides.json` (rule 14).
import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, posix } from "node:path";
import { overridesStateFile } from "./env.js";
import { SkillsError } from "./errors.js";
import type { Override, PosixPath, SkillsEnv } from "./model.js";
import { toNative, toPosix } from "./paths.js";

const OVERRIDES_KEY = "skillOverrides";
const BOM = "﻿";

/* ------------------------------------------------------------------------------------------------------------- */
/* Pure part                                                                                                       */
/* ------------------------------------------------------------------------------------------------------------- */

interface Member {
  key: string;
  keyStart: number;
  valueStart: number;
  value: JsonNode;
}

type JsonNode =
  | { kind: "object"; start: number; end: number; members: Member[] }
  | { kind: "array"; start: number; end: number }
  | { kind: "scalar"; start: number; end: number };

const isWs = (c: string | undefined) => c === " " || c === "\t" || c === "\n" || c === "\r";

/**
 * Structural scan of text that `JSON.parse` already accepted: spans of every value and object member, and duplicate
 * keys at any depth (`E-SETTINGS-DUPLICATE-KEY`).
 */
class Scanner {
  pos = 0;
  constructor(private readonly text: string) {}

  private ws(): void {
    while (isWs(this.text[this.pos])) this.pos++;
  }

  private string(): number {
    const start = this.pos;
    this.pos++; // opening quote
    for (;;) {
      const c = this.text[this.pos];
      if (c === undefined) throw new SkillsError("E-SETTINGS-PARSE", "settings file is not valid JSON (unterminated string)");
      if (c === "\\") {
        this.pos += 2;
        continue;
      }
      this.pos++;
      if (c === '"') return start;
    }
  }

  value(path: string): JsonNode {
    this.ws();
    const start = this.pos;
    const c = this.text[this.pos];
    if (c === "{") {
      this.pos++;
      const members: Member[] = [];
      const seen = new Set<string>();
      this.ws();
      if (this.text[this.pos] === "}") {
        this.pos++;
        return { kind: "object", start, end: this.pos, members };
      }
      for (;;) {
        this.ws();
        const keyStart = this.string();
        const key = JSON.parse(this.text.slice(keyStart, this.pos)) as string;
        if (seen.has(key)) {
          throw new SkillsError("E-SETTINGS-DUPLICATE-KEY", `settings file has the key ${JSON.stringify(key)} twice${path ? ` in ${path}` : ""}`);
        }
        seen.add(key);
        this.ws();
        this.pos++; // colon
        this.ws();
        const valueStart = this.pos;
        const value = this.value(path ? `${path}.${key}` : key);
        members.push({ key, keyStart, valueStart, value });
        this.ws();
        const sep = this.text[this.pos];
        this.pos++;
        if (sep === "}") return { kind: "object", start, end: this.pos, members };
      }
    }
    if (c === "[") {
      this.pos++;
      this.ws();
      if (this.text[this.pos] === "]") {
        this.pos++;
        return { kind: "array", start, end: this.pos };
      }
      let i = 0;
      for (;;) {
        this.value(`${path}[${i++}]`);
        this.ws();
        const sep = this.text[this.pos];
        this.pos++;
        if (sep === "]") return { kind: "array", start, end: this.pos };
      }
    }
    if (c === '"') {
      this.string();
      return { kind: "scalar", start, end: this.pos };
    }
    while (this.pos < this.text.length && !isWs(this.text[this.pos]) && !",}]".includes(this.text[this.pos] as string)) this.pos++;
    return { kind: "scalar", start, end: this.pos };
  }
}

/** The text with every whitespace character outside strings removed. */
function stripWs(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (inString) {
      out += c;
      if (c === "\\") {
        out += text[i + 1] ?? "";
        i++;
      } else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
      out += c;
    } else if (!isWs(c)) out += c;
  }
  return out;
}

/** Leading whitespace of the line `pos` is on, or undefined when something other than whitespace precedes `pos`. */
function lineIndent(text: string, pos: number): string | undefined {
  const lineStart = text.lastIndexOf("\n", pos - 1) + 1;
  const before = text.slice(lineStart, pos);
  return /^[ \t]*$/.test(before) ? before : undefined;
}

interface Style {
  eol: string;
  unit: string;
  /** Text between a key and its value, e.g. ": ". */
  colon: string;
  multiline: boolean;
}

function detectStyle(body: string, root: Extract<JsonNode, { kind: "object" }>): Style {
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const multiline = body.includes("\n");
  let unit = "  ";
  let colon = multiline ? ": " : ":";
  const first = root.members[0];
  if (first) {
    const ind = lineIndent(body, first.keyStart);
    if (ind !== undefined && ind !== "") unit = ind;
    const keyEnd = body.indexOf(":", first.keyStart + JSON.stringify(first.key).length - 1);
    colon = body.slice(keyEnd, first.valueStart);
    if (!colon.startsWith(":")) colon = ": ";
    colon = colon.replace(/[\r\n]+[ \t]*/g, " ");
  }
  return { eol, unit, colon, multiline };
}

const parseError = (why: string) =>
  new SkillsError("E-SETTINGS-PARSE", `settings file is not strict JSON (${why})`, "fix the file by hand (no comments, no trailing commas), then run the command again");

function strictParse(body: string): unknown {
  try {
    return JSON.parse(body) as unknown;
  } catch (err) {
    throw parseError((err as Error).message);
  }
}

/** Inserts `"name": value` as the last member of `obj` (an object node of `text`). */
function insertMember(text: string, obj: Extract<JsonNode, { kind: "object" }>, keyText: string, valueText: string, style: Style): string {
  const last = obj.members[obj.members.length - 1];
  if (last) {
    const ind = lineIndent(text, last.keyStart);
    if (ind !== undefined && style.multiline) {
      return `${text.slice(0, last.value.end)},${style.eol}${ind}${keyText}${style.colon}${valueText}${text.slice(last.value.end)}`;
    }
    const afterComma = obj.members.length > 1 ? /,([ \t]*)/.exec(text.slice(obj.members[0]?.value.end ?? 0, obj.members[1]?.keyStart ?? 0))?.[1] ?? "" : style.colon.endsWith(" ") ? " " : "";
    return `${text.slice(0, last.value.end)},${afterComma}${keyText}${style.colon}${valueText}${text.slice(last.value.end)}`;
  }
  // Empty object: rewrite `{...}` as a whole.
  if (!style.multiline) return `${text.slice(0, obj.start)}{${keyText}${style.colon}${valueText}}${text.slice(obj.end)}`;
  const outer = lineIndent(text, obj.start) ?? lineIndent(text, text.lastIndexOf("\n", obj.start) + 1) ?? "";
  const base = lineIndent(text, obj.start) !== undefined ? outer : (/^[ \t]*/.exec(text.slice(text.lastIndexOf("\n", obj.start) + 1))?.[0] ?? "");
  return `${text.slice(0, obj.start)}{${style.eol}${base}${style.unit}${keyText}${style.colon}${valueText}${style.eol}${base}}${text.slice(obj.end)}`;
}

/** Removes member `i` of `obj` with its separating comma. */
function removeMember(text: string, obj: Extract<JsonNode, { kind: "object" }>, i: number): string {
  const m = obj.members[i] as Member;
  if (obj.members.length === 1) return `${text.slice(0, obj.start)}{}${text.slice(obj.end)}`;
  const next = obj.members[i + 1];
  if (next) return text.slice(0, m.keyStart) + text.slice(next.keyStart);
  const prev = obj.members[i - 1] as Member;
  return text.slice(0, prev.value.end) + text.slice(m.value.end);
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Pure. Sets (or with `null` removes) `skillOverrides[name]` in a settings file's text, keeping key order, indent,
 * EOL and BOM. Throws `SkillsError` `E-SETTINGS-PARSE` on invalid JSON, `E-SETTINGS-DUPLICATE-KEY` on a duplicate key
 * at any depth, `E-SETTINGS-ROUNDTRIP` when the file does not survive a parse/serialise round trip unchanged or the
 * edit would change anything but that one key (design §17.10 rule 13). Returns `text` itself when nothing changes.
 */
export function editSettingsText(text: string, name: string, value: Override | null): string {
  const bom = text.startsWith(BOM) ? BOM : "";
  const body = bom ? text.slice(1) : text;
  const parsed = strictParse(body);
  const root = new Scanner(body).value("");
  if (root.kind !== "object" || parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw parseError("the top level is not an object");
  }
  if (JSON.stringify(parsed) !== stripWs(body)) {
    throw new SkillsError(
      "E-SETTINGS-ROUNDTRIP",
      "settings file would not survive a rewrite unchanged (escaped characters, number formats, very large numbers or numeric key order)",
      "edit the override by hand, or normalise the file first",
    );
  }
  const style = detectStyle(body, root);
  const keyText = JSON.stringify(name);
  const valueText = value === null ? "" : JSON.stringify(value);
  const holder = root.members.find((m) => m.key === OVERRIDES_KEY);
  const expected = structuredClone(parsed) as Record<string, unknown>;

  let out: string;
  if (!holder) {
    if (value === null) return text;
    const ind = style.multiline ? style.unit : "";
    const inner = style.multiline
      ? `{${style.eol}${ind}${style.unit}${keyText}${style.colon}${valueText}${style.eol}${ind}}`
      : `{${keyText}${style.colon}${valueText}}`;
    out = insertMember(body, root, JSON.stringify(OVERRIDES_KEY), inner, style);
    expected[OVERRIDES_KEY] = { [name]: value };
  } else {
    if (holder.value.kind !== "object") {
      throw new SkillsError("E-SETTINGS-ROUNDTRIP", `\`${OVERRIDES_KEY}\` in the settings file is not an object`, "fix the file by hand");
    }
    const obj = holder.value;
    const map = expected[OVERRIDES_KEY] as Record<string, unknown>;
    const idx = obj.members.findIndex((m) => m.key === name);
    if (idx >= 0) {
      const m = obj.members[idx] as Member;
      if (value === null) {
        out = removeMember(body, obj, idx);
        delete map[name];
      } else {
        if (sameJson(map[name], value)) return text;
        out = body.slice(0, m.value.start) + valueText + body.slice(m.value.end);
        map[name] = value;
      }
    } else {
      if (value === null) return text;
      out = insertMember(body, obj, keyText, valueText, style);
      map[name] = value;
    }
  }

  // The result must parse, contain no duplicates, and differ from the original only in skillOverrides.<name>.
  let after: unknown;
  try {
    after = JSON.parse(out) as unknown;
    new Scanner(out).value("");
  } catch {
    throw new SkillsError("E-SETTINGS-ROUNDTRIP", "the edited settings file would not be valid JSON", "edit the override by hand");
  }
  if (!sameJson(after, expected) || JSON.stringify(after) !== stripWs(out)) {
    throw new SkillsError("E-SETTINGS-ROUNDTRIP", `the edit would change more than \`${OVERRIDES_KEY}.${name}\``, "edit the override by hand");
  }
  return bom + out;
}

/** Pure. Current `skillOverrides[name]` of settings text (BOM tolerated), or null. Throws like `editSettingsText`. */
export function overrideInText(text: string, name: string): Override | null {
  const body = text.startsWith(BOM) ? text.slice(1) : text;
  const parsed = strictParse(body) as Record<string, unknown> | null;
  new Scanner(body).value("");
  const map = parsed && typeof parsed === "object" ? parsed[OVERRIDES_KEY] : undefined;
  if (!map || typeof map !== "object" || Array.isArray(map)) return null;
  const v = (map as Record<string, unknown>)[name];
  return v === "on" || v === "off" || v === "name-only" || v === "user-invocable-only" ? v : null;
}

/** Pure. Text of a new settings file holding only this override (2-space indent, LF, final newline). */
export function newSettingsText(name: string, value: Override): string {
  return `${JSON.stringify({ [OVERRIDES_KEY]: { [name]: value } }, null, 2)}\n`;
}

/* ------------------------------------------------------------------------------------------------------------- */
/* I/O part                                                                                                        */
/* ------------------------------------------------------------------------------------------------------------- */

export const bytesHash = (bytes: Uint8Array): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

/** Bytes of a file, or undefined when it does not exist. */
export async function readBytes(fileNative: string): Promise<Buffer | undefined> {
  try {
    return await readFile(fileNative);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw err;
  }
}

/** Test seams (never set outside tests). `beforeRehash` runs between writing the temp file and the re-hash. */
export const settingsTestHooks: { beforeRehash?: (fileNative: string, attempt: number) => Promise<void> } = {};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface SettingsWriteResult {
  /** Value before the write (null: absent or no file). */
  previous: Override | null;
  /** Hash of the bytes written. */
  hash: string;
  /** False when the file already had the wanted value. */
  changed: boolean;
}

/**
 * Sets `skillOverrides[name]` in `file` (POSIX) with a byte backup to `backupNative` first, via temp file + rename.
 * The file is re-hashed right before the rename; if it changed, the edit is redone (3 attempts), then
 * `E-SETTINGS-BUSY`. A refused file is left untouched.
 */
export async function writeSettingsOverride(
  file: PosixPath,
  name: string,
  value: Override | null,
  opts: { platform: NodeJS.Platform; backupNative: string; tempNative: string },
): Promise<SettingsWriteResult> {
  const native = toNative(file, opts.platform);
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = await readBytes(native);
    const text = before?.toString("utf8");
    const previous = text === undefined ? null : overrideInText(text, name);
    let next: string;
    if (text === undefined) {
      if (value === null) return { previous, hash: "", changed: false };
      next = newSettingsText(name, value);
    } else {
      next = editSettingsText(text, name, value);
      if (next === text) return { previous, hash: bytesHash(before as Buffer), changed: false };
    }
    if (before) {
      await mkdir(dirname(opts.backupNative), { recursive: true });
      await writeFile(opts.backupNative, before);
    }
    await mkdir(toNative(posix.dirname(file), opts.platform), { recursive: true });
    const data = Buffer.from(next, "utf8");
    const fh = await open(opts.tempNative, "w");
    try {
      await fh.writeFile(data);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await settingsTestHooks.beforeRehash?.(native, attempt);
    const now = await readBytes(native);
    const same = before === undefined ? now === undefined : now !== undefined && bytesHash(now) === bytesHash(before);
    if (!same) {
      await rm(opts.tempNative, { force: true });
      await sleep(20 * (attempt + 1));
      continue;
    }
    for (let r = 0; ; r++) {
      try {
        await rename(opts.tempNative, native);
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if ((code === "EBUSY" || code === "EPERM" || code === "EACCES") && r < 3) {
          await sleep(25 * 2 ** r);
          continue;
        }
        await rm(opts.tempNative, { force: true });
        throw err;
      }
    }
    return { previous, hash: bytesHash(data), changed: true };
  }
  throw new SkillsError("E-SETTINGS-BUSY", `settings file ${file} kept changing while rulecast tried to write it`, "close whatever is editing it (an open `/skills` menu) and run the command again");
}

/* overrides.json --------------------------------------------------------------------------------------------- */

export interface OverrideRecord {
  file: PosixPath;
  name: string;
  /** Value before rulecast wrote (null: absent). */
  previous: Override | null;
  /** Value rulecast wrote. */
  wrote: Override | null;
  runId: string;
  at: string;
}

interface OverridesState {
  schema: 1;
  records: Record<string, OverrideRecord>;
}

/** Key of a record: the settings file's real path (its directory resolved, fold-cased on win32/darwin) plus the name. */
export async function recordKey(file: PosixPath, name: string, platform: NodeJS.Platform): Promise<string> {
  const dir = posix.dirname(file);
  const realDir = await realpath(toNative(dir, platform)).then((d) => toPosix(d, platform), () => dir);
  let p = `${realDir}/${posix.basename(file)}`;
  if (platform === "win32" || platform === "darwin") p = p.normalize("NFC").toLowerCase();
  return `${p}\0${name}`;
}

async function readState(env: SkillsEnv): Promise<OverridesState> {
  const bytes = await readBytes(toNative(overridesStateFile(env), env.platform));
  if (!bytes) return { schema: 1, records: {} };
  try {
    const parsed = JSON.parse(bytes.toString("utf8")) as OverridesState;
    if (parsed && typeof parsed === "object" && parsed.records && typeof parsed.records === "object") return { schema: 1, records: parsed.records };
  } catch {
    // fall through
  }
  throw new SkillsError("E-SKILL-JOURNAL", `${overridesStateFile(env)} is not readable JSON`, "move it aside; previous override values will then be unknown");
}

async function writeState(env: SkillsEnv, state: OverridesState): Promise<void> {
  const file = toNative(overridesStateFile(env), env.platform);
  await mkdir(toNative(posix.dirname(overridesStateFile(env)), env.platform), { recursive: true, mode: 0o700 });
  const tmp = `${file}.rulecast-tmp-${randomBytes(4).toString("hex")}`;
  const fh = await open(tmp, "w");
  try {
    await fh.writeFile(`${JSON.stringify(state, null, 2)}\n`);
    await fh.sync();
  } finally {
    await fh.close();
  }
  await rename(tmp, file);
}

export async function readOverrideRecord(env: SkillsEnv, file: PosixPath, name: string): Promise<OverrideRecord | undefined> {
  const state = await readState(env);
  return state.records[await recordKey(file, name, env.platform)];
}

/** Stores (`rec`) or deletes (`undefined`) the record of `file` + `name`. */
export async function putOverrideRecord(env: SkillsEnv, file: PosixPath, name: string, rec: OverrideRecord | undefined): Promise<void> {
  const state = await readState(env);
  const key = await recordKey(file, name, env.platform);
  if (rec) state.records[key] = rec;
  else if (key in state.records) delete state.records[key];
  else return;
  await writeState(env, state);
}
