// Owner: S11. Pure: no node:fs, no node:http; and no node:net / node:http / node:https (usage privacy, design §17.11).
//
// Privacy by construction: `parseTranscriptLine` extracts a skill name, a timestamp, a project basename and the
// caller-supplied session hash, and nothing else. No prompt text, tool input or path leaves this module.
import { SkillsError } from "./errors.js";
import type { Inventory, UsageEvent, UsageReport, UsageRow } from "./model.js";

/** Skill names longer than this are not skill names; the line is understood but yields no event. */
const MAX_NAME = 200;
/** Share of skipped lines above which the transcript format is considered changed (design §17.11). */
export const FORMAT_SKIP_RATIO = 0.2;

const fold = (s: string): string => s.normalize("NFC").toLowerCase();

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Basename of a native path of either style, or undefined. */
function baseOf(path: unknown): string | undefined {
  if (typeof path !== "string") return undefined;
  const parts = path.split(/[\\/]/).filter((p) => p !== "");
  const last = parts[parts.length - 1];
  return last !== undefined && last.length <= 255 ? last : undefined;
}

/** A plausible invocation name: no leading slash, trimmed, bounded. */
function cleanName(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const name = raw.trim().replace(/^\/+/, "");
  return name !== "" && name.length <= MAX_NAME ? name : undefined;
}

const COMMAND_NAME = /<command-name>\s*([^<]{1,300}?)\s*<\/command-name>/g;

/**
 * Never throws. Reads `Skill` tool_use `input.skill` and `<command-name>` in user text. `ctx.session` is already a
 * hash; `ctx.project` is a basename. Returns "skip" for lines it does not understand: not JSON, not an object,
 * no string `type`, or a `user`/`assistant` line whose `message` has an unknown shape. Understood lines without a
 * skill use yield `[]`.
 */
export function parseTranscriptLine(line: string, ctx: { session: string; project?: string }): UsageEvent[] | "skip" {
  try {
    let doc: unknown;
    try {
      doc = JSON.parse(line);
    } catch {
      return "skip";
    }
    if (!isObj(doc) || typeof doc["type"] !== "string") return "skip";
    const type = doc["type"];
    if (type !== "user" && type !== "assistant") return [];
    const message = doc["message"];
    if (!isObj(message)) return "skip";
    const content = message["content"];
    if (typeof content !== "string" && !Array.isArray(content)) return "skip";

    const names: Array<{ skill: string; via: "slash" | "tool" }> = [];
    if (type === "assistant" && Array.isArray(content)) {
      for (const block of content) {
        if (!isObj(block) || block["type"] !== "tool_use" || block["name"] !== "Skill") continue;
        const input = block["input"];
        const skill = isObj(input) ? cleanName(input["skill"]) : undefined;
        if (skill) names.push({ skill, via: "tool" });
      }
    } else if (type === "user") {
      const texts: string[] = [];
      if (typeof content === "string") texts.push(content);
      else {
        for (const block of content) if (isObj(block) && block["type"] === "text" && typeof block["text"] === "string") texts.push(block["text"]);
      }
      for (const text of texts) {
        if (!text.includes("<command-name>")) continue;
        for (const m of text.matchAll(COMMAND_NAME)) {
          const skill = cleanName(m[1]);
          if (skill) names.push({ skill, via: "slash" });
        }
      }
    }
    if (names.length === 0) return [];

    const ts = doc["timestamp"];
    const when = typeof ts === "string" || typeof ts === "number" ? new Date(ts) : undefined;
    if (!when || Number.isNaN(when.getTime())) return "skip";
    const project = baseOf(doc["cwd"]) ?? ctx.project;
    return names.map((n) => ({
      at: when.toISOString(),
      session: ctx.session,
      ...(project !== undefined ? { project } : {}),
      skill: n.skill,
      via: n.via,
    }));
  } catch {
    return "skip";
  }
}

/* ------------------------------------------------------------------------------------------------------------ */
/* Aggregation: per-file partials are mergeable, so the cache can store them                                    */
/* ------------------------------------------------------------------------------------------------------------ */

/** Aggregated counts of one transcript file (or of any set of events). Keys are fold keys of inventory names. */
export interface UsagePartial {
  skills: Record<string, { count: number; last: string; sessions: string[] }>;
  unknown: number;
  oldest?: string;
}

export const emptyPartial = (): UsagePartial => ({ skills: {}, unknown: 0 });

/** Fold keys of every inventory name (first spelling kept for display). */
function nameIndex(inv: Inventory | undefined): Map<string, { name: string; entries: string[] }> {
  const out = new Map<string, { name: string; entries: string[] }>();
  for (const e of inv?.entries ?? []) {
    const k = fold(e.name);
    const slot = out.get(k);
    if (slot) slot.entries.push(e.id);
    else out.set(k, { name: e.name, entries: [e.id] });
  }
  return out;
}

/** Stable fingerprint of the inventory's names: a cached partial is valid only for the same set. */
export function inventoryKey(inv: Inventory | undefined): string {
  return [...nameIndex(inv).keys()].sort().join("\n");
}

/** Counts `events` (those at or after `since`) into a partial; names outside the inventory only add to `unknown`. */
export function summarizeEvents(events: Iterable<UsageEvent>, inv: Inventory | undefined, since?: Date): UsagePartial {
  const idx = nameIndex(inv);
  const sinceMs = since?.getTime();
  const p = emptyPartial();
  const sessions = new Map<string, Set<string>>();
  for (const ev of events) {
    const t = Date.parse(ev.at);
    if (Number.isNaN(t)) continue;
    if (p.oldest === undefined || t < Date.parse(p.oldest)) p.oldest = new Date(t).toISOString();
    if (sinceMs !== undefined && t < sinceMs) continue;
    const key = fold(ev.skill);
    if (!idx.has(key)) {
      p.unknown++;
      continue;
    }
    const slot = (p.skills[key] ??= { count: 0, last: ev.at, sessions: [] });
    slot.count++;
    if (t > Date.parse(slot.last)) slot.last = new Date(t).toISOString();
    const set = sessions.get(key) ?? new Set<string>();
    set.add(ev.session);
    sessions.set(key, set);
  }
  for (const [key, set] of sessions) (p.skills[key] as UsagePartial["skills"][string]).sessions = [...set].sort();
  return p;
}

/** Merges partials into a report; stats (`filesRead` ...) are filled by the caller. */
export function buildReport(partials: Iterable<UsagePartial>, inv: Inventory | undefined, since?: Date): UsageReport {
  const idx = nameIndex(inv);
  const merged = new Map<string, { count: number; last: string; sessions: Set<string> }>();
  let unknown = 0;
  let oldest: string | undefined;
  for (const p of partials) {
    unknown += p.unknown;
    if (p.oldest !== undefined && (oldest === undefined || Date.parse(p.oldest) < Date.parse(oldest))) oldest = p.oldest;
    for (const [key, v] of Object.entries(p.skills)) {
      if (!idx.has(key)) {
        // Cached under another inventory: never invent a name, count it as unknown.
        unknown += v.count;
        continue;
      }
      const slot = merged.get(key) ?? { count: 0, last: v.last, sessions: new Set<string>() };
      slot.count += v.count;
      if (Date.parse(v.last) > Date.parse(slot.last)) slot.last = v.last;
      for (const s of v.sessions) slot.sessions.add(s);
      merged.set(key, slot);
    }
  }
  const rows: UsageRow[] = [...merged.entries()].map(([key, v]) => {
    const info = idx.get(key) as { name: string; entries: string[] };
    return {
      name: info.name,
      ...(info.entries.length === 1 ? { entry: info.entries[0] as string } : {}),
      count: v.count,
      sessions: v.sessions.size,
      lastUsed: v.last,
    };
  });
  rows.sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const unused = [...idx.entries()].filter(([k]) => !merged.has(k)).map(([, v]) => v.name).sort();
  return {
    experimental: true,
    ...(since ? { since: since.toISOString() } : {}),
    ...(oldest !== undefined ? { oldest } : {}),
    filesRead: 0,
    linesRead: 0,
    linesSkipped: 0,
    unknown,
    rows,
    unused,
  };
}

export function aggregateUsage(events: Iterable<UsageEvent>, inv: Inventory | undefined, since?: Date): UsageReport {
  return buildReport([summarizeEvents(events, inv, since)], inv, since);
}

/** True when more than 20% of the lines read were skipped: the transcript format probably changed (`W-USAGE-FORMAT`). */
export function formatSuspect(report: Pick<UsageReport, "linesRead" | "linesSkipped">): boolean {
  return report.linesRead > 0 && report.linesSkipped / report.linesRead > FORMAT_SKIP_RATIO;
}

/**
 * `--since`: `YYYY-MM-DD` is local midnight, `Nd` is N x 24 h before `now`, a longer ISO timestamp is taken as given.
 * Throws `E-USAGE` for anything else.
 */
export function parseSince(value: string, now: Date): Date {
  const days = /^(\d{1,5})d$/.exec(value);
  if (days) return new Date(now.getTime() - Number(days[1]) * 24 * 3600 * 1000);
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (date) {
    const [y, m, d] = [Number(date[1]), Number(date[2]), Number(date[3])];
    const local = new Date(y, m - 1, d, 0, 0, 0, 0);
    if (local.getFullYear() === y && local.getMonth() === m - 1 && local.getDate() === d) return local;
  } else if (/^\d{4}-\d{2}-\d{2}[T ]/.test(value)) {
    const t = new Date(value);
    if (!Number.isNaN(t.getTime())) return t;
  }
  throw new SkillsError("E-USAGE", `--since must be an ISO date (2026-01-31) or a number of days (30d) (got "${value.slice(0, 40)}")`);
}
