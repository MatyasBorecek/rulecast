// Owner: S11. I/O side of `skills usage`.
// No node:net / node:http / node:https (usage privacy, design §17.11).
import { createHash } from "node:crypto";
import { mkdir, open, readdir, readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { atomicWrite } from "../engine/fsx.js";
import type { Inventory, SkillsEnv, UsageEvent, UsageReport } from "./model.js";
import { toNative } from "./paths.js";
import { buildReport, emptyPartial, inventoryKey, parseTranscriptLine, summarizeEvents, type UsagePartial } from "./usage.js";

/** A line longer than this is discarded without being buffered (design §17.11). */
export const MAX_LINE_BYTES = 1024 * 1024;
const READ_CHUNK = 64 * 1024;

export interface LineStats {
  /** Complete lines seen, including blank and oversized ones. */
  lines: number;
  /** Lines over `maxLine` bytes, discarded unbuffered. */
  oversize: number;
  /** Most bytes ever held for one line: never above `maxLine`. */
  maxBuffered: number;
}

/**
 * Streams `file` line by line with a fixed memory bound: at most `maxLine` bytes of a line (plus one read chunk) are
 * ever held. An oversized line is reported with `line === undefined` and its bytes are dropped as they arrive. The
 * last line, when the file does not end in a newline, is a partial write and is ignored. Never reports content in
 * errors: the caller sees only the I/O error of `open`/`read`.
 */
export async function readBoundedLines(
  file: string,
  onLine: (line: string | undefined, lineNo: number) => void,
  maxLine: number = MAX_LINE_BYTES,
): Promise<LineStats> {
  const stats: LineStats = { lines: 0, oversize: 0, maxBuffered: 0 };
  const fh = await open(file, "r");
  try {
    const buf = Buffer.allocUnsafe(READ_CHUNK);
    const decoder = new TextDecoder("utf-8");
    let chunks: Buffer[] = [];
    let size = 0;
    let discarding = false;
    const emit = (line: string | undefined) => {
      stats.lines++;
      if (line === undefined) stats.oversize++;
      onLine(line, stats.lines);
    };
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, READ_CHUNK, null);
      if (bytesRead === 0) break;
      const view = buf.subarray(0, bytesRead);
      let pos = 0;
      while (pos < bytesRead) {
        const nl = view.indexOf(0x0a, pos);
        const end = nl === -1 ? bytesRead : nl;
        const len = end - pos;
        if (!discarding) {
          if (size + len > maxLine) {
            discarding = true;
            chunks = [];
            size = 0;
          } else if (len > 0) {
            chunks.push(Buffer.from(view.subarray(pos, end)));
            size += len;
            if (size > stats.maxBuffered) stats.maxBuffered = size;
          }
        }
        if (nl === -1) break; // the line continues in the next chunk
        if (discarding) emit(undefined);
        else {
          const raw = chunks.length === 1 ? (chunks[0] as Buffer) : Buffer.concat(chunks, size);
          const text = decoder.decode(raw);
          emit(text.endsWith("\r") ? text.slice(0, -1) : text);
        }
        chunks = [];
        size = 0;
        discarding = false;
        pos = nl + 1;
      }
    }
    return stats;
  } finally {
    await fh.close();
  }
}

interface TranscriptFile {
  path: string;
  /** 12 hex of sha256 of the session id (file name, or the parent session folder for subagent files). */
  session: string;
}

const sessionHash = (id: string): string => createHash("sha256").update(id, "utf8").digest("hex").slice(0, 12);
const SET_ASIDE = /\.(?:orphaned|superseded)-/;
const isTranscript = (name: string): boolean => name.endsWith(".jsonl") && !SET_ASIDE.test(name);

async function dirents(dir: string) {
  try {
    return (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } catch {
    return [];
  }
}

/** `<projects>/*\/*.jsonl` and `<projects>/*\/<session>\/subagents\/*.jsonl`. Links are not followed. */
async function listTranscripts(projects: string): Promise<TranscriptFile[]> {
  const out: TranscriptFile[] = [];
  for (const proj of await dirents(projects)) {
    if (!proj.isDirectory()) continue;
    const projDir = join(projects, proj.name);
    for (const e of await dirents(projDir)) {
      if (e.isFile() && isTranscript(e.name)) {
        out.push({ path: join(projDir, e.name), session: sessionHash(e.name.slice(0, -".jsonl".length)) });
      } else if (e.isDirectory()) {
        const sub = join(projDir, e.name, "subagents");
        for (const f of await dirents(sub)) {
          if (f.isFile() && isTranscript(f.name)) out.push({ path: join(sub, f.name), session: sessionHash(e.name) });
        }
      }
    }
  }
  return out;
}

/* ---- cache ------------------------------------------------------------------------------------------------- */

const CACHE_VERSION = 1;

interface CachedFile {
  lines: number;
  skipped: number;
  partial: UsagePartial;
}

interface CacheDoc {
  v: number;
  /** Hash of the inventory's names and of `since`: a cached partial is valid only for the same pair. */
  scope: string;
  files: Record<string, CachedFile>;
}

const cacheFile = (env: SkillsEnv): string => join(toNative(env.cacheDir, env.platform), "skills", "usage-cache.json");
const cacheKey = (path: string, size: number, mtimeMs: number): string =>
  createHash("sha256").update(`${path}\0${size}\0${mtimeMs}`, "utf8").digest("hex").slice(0, 32);
const cacheScope = (inv: Inventory | undefined, since: Date | undefined): string =>
  createHash("sha256").update(`${inventoryKey(inv)}\0${since ? since.toISOString() : ""}`, "utf8").digest("hex");

async function loadCache(file: string, scope: string): Promise<Record<string, CachedFile>> {
  try {
    const doc = JSON.parse(await readFile(file, "utf8")) as CacheDoc;
    if (doc && doc.v === CACHE_VERSION && doc.scope === scope && typeof doc.files === "object" && doc.files !== null) return doc.files;
  } catch {
    // missing or unreadable: start empty
  }
  return {};
}

/* ---- usage ------------------------------------------------------------------------------------------------- */

/**
 * Walks `<claudeHome>/projects/**` transcripts (including `<session>/subagents/*.jsonl`) and aggregates usage.
 * Files whose mtime is before `since` are not read. An unreadable file is skipped. Only aggregated counts are kept;
 * with `cache` they are stored per file under `<cacheDir>/skills/`, and only when an inventory is given (without one
 * every name is unknown and there is nothing worth caching).
 */
export async function readUsage(env: SkillsEnv, opts: { since?: Date; cache: boolean; inv?: Inventory }): Promise<UsageReport> {
  const projects = join(toNative(env.claudeHome, env.platform), "projects");
  const files = await listTranscripts(projects);
  const useCache = opts.cache && opts.inv !== undefined;
  const scope = cacheScope(opts.inv, opts.since);
  const cachePath = cacheFile(env);
  const cached = useCache ? await loadCache(cachePath, scope) : {};
  const fresh: Record<string, CachedFile> = {};

  const partials: UsagePartial[] = [];
  let filesRead = 0;
  let linesRead = 0;
  let linesSkipped = 0;

  for (const f of files) {
    let st;
    try {
      st = await stat(f.path);
    } catch {
      continue;
    }
    if (opts.since && st.mtimeMs < opts.since.getTime()) continue;
    const key = cacheKey(f.path, st.size, st.mtimeMs);
    const hit = cached[key];
    if (hit) {
      fresh[key] = hit;
      partials.push(hit.partial);
      filesRead++;
      linesRead += hit.lines;
      linesSkipped += hit.skipped;
      continue;
    }
    const events: UsageEvent[] = [];
    let skipped = 0;
    let lines = 0;
    try {
      await readBoundedLines(f.path, (line) => {
        if (line !== undefined && line.trim() === "") return;
        lines++;
        if (line === undefined) {
          skipped++;
          return;
        }
        const parsed = parseTranscriptLine(line, { session: f.session });
        if (parsed === "skip") skipped++;
        else events.push(...parsed);
      });
    } catch {
      continue;
    }
    const partial = events.length > 0 ? summarizeEvents(events, opts.inv, opts.since) : emptyPartial();
    filesRead++;
    linesRead += lines;
    linesSkipped += skipped;
    partials.push(partial);
    fresh[key] = { lines, skipped, partial };
  }

  if (useCache) {
    try {
      const doc: CacheDoc = { v: CACHE_VERSION, scope, files: fresh };
      await mkdir(dirname(cachePath), { recursive: true });
      await atomicWrite(cachePath, JSON.stringify(doc));
    } catch {
      // the cache is an optimisation: a failed write never fails the report
    }
  }

  const report = buildReport(partials, opts.inv, opts.since);
  return { ...report, filesRead, linesRead, linesSkipped };
}
