// Pure helpers over one transcript line, shared by `audit` and `repeats` (design §18). The format is undocumented:
// every field is checked before use, and nothing here throws.

export type Json = Record<string, unknown>;

export const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
export const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
export const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** Request copies: large, frequent and without anything a report needs. */
const REQUEST_COPY = '{"type":"api-request';

/** The parsed line, `undefined` for a line that is known to be irrelevant, `"skip"` for one that is not understood. */
export function parseLine(line: string): Json | undefined | "skip" {
  if (line.startsWith(REQUEST_COPY)) return undefined;
  try {
    const d: unknown = JSON.parse(line);
    return isObj(d) && typeof d["type"] === "string" ? d : "skip";
  } catch {
    return "skip";
  }
}

/** Epoch ms of the line's `timestamp`, or undefined. */
export function timeOf(d: Json): number | undefined {
  const ts = d["timestamp"];
  if (typeof ts !== "string" && typeof ts !== "number") return undefined;
  const t = new Date(ts).getTime();
  return Number.isNaN(t) ? undefined : t;
}

export const messageOf = (d: Json): Json => (isObj(d["message"]) ? d["message"] : {});

export function blocksOf(content: unknown): Json[] {
  return Array.isArray(content) ? content.filter(isObj) : [];
}

/** Text of a message or `tool_result` content: the string itself, or its text blocks. */
export function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  return blocksOf(content)
    .filter((b) => b["type"] === "text" && typeof b["text"] === "string")
    .map((b) => b["text"] as string)
    .join("\n");
}

/**
 * Folder name of a session's `cwd` (either path style). A Claude Code worktree (`<repo>/.claude/worktrees/<name>`)
 * reports the repo, not the worktree.
 */
export function projectOf(cwd: unknown): string | undefined {
  if (typeof cwd !== "string") return undefined;
  const parts = cwd.split(/[\\/]/).filter((p) => p !== "");
  const wt = parts.findIndex((p, i) => p === ".claude" && parts[i + 1] === "worktrees");
  const name = wt > 0 ? parts[wt - 1] : parts[parts.length - 1];
  return name !== undefined && name.length <= 255 ? name : undefined;
}

/* ---- typed prompts ------------------------------------------------------------------------------------------- */

/** Longest prompt text that is looked at; a longer one is pasted material, not an instruction. */
const MAX_PROMPT = 100_000;

/** Lines Claude Code writes as user text, and briefs of other sessions. */
const NOT_TYPED =
  /^\s*(?:<(?:task-notification|side-sessions-event|ci-monitor-event|teammate-message|local-command-|bash-(?:input|stdout|stderr))|\[Request interrupted|This session is being continued|Caveat: The messages below|(?:Task \(from the session[^)]*\): )?Background \(from the session)/;

/** Blocks Claude Code or its host adds around typed text. An unclosed one runs to the end of the text. */
const INJECTED =
  /<(system-reminder|pasted_content|command-message|command-name|local-command-[a-z]+|session-mentions|recent-project-folders|side-sessions-event|task-notification|ide_[a-z_]+)(?:\s[^<>]*)?>[\s\S]*?(?:<\/\1>|$)/g;
/** Any other paired element with a compound name (`<my_context>...</my_context>`) is added by a tool, not typed. */
const COMPOUND = /<([a-z]+(?:[-_][a-z0-9]+)+)(?:\s[^<>]*)?>[^<]*(?:<(?!\/\1>)[^<]*)*<\/\1>/gi;
const REMINDERS = /^(?:\s*<system-reminder>[\s\S]*?<\/system-reminder>)+/;

/** Removes the spans Claude Code marks as written by someone else (`textAuthors`: block index, start, end). */
function ownText(d: Json, content: unknown): string {
  const marks = blocksOf(d["textAuthors"]).filter((m) => m["author"] !== undefined && m["author"] !== "user" && m["author"] !== "human");
  if (marks.length === 0) return textOf(content);
  const texts = typeof content === "string" ? [content] : Array.isArray(content) ? content.map((b) => (isObj(b) && b["type"] === "text" ? (str(b["text"]) ?? "") : "")) : [];
  return texts
    .map((text, i) => {
      const cuts = marks.filter((m) => num(m["block"]) === i).sort((a, b) => num(b["from"]) - num(a["from"]));
      for (const c of cuts) text = `${text.slice(0, num(c["from"]))}\n${text.slice(Math.max(num(c["from"]), num(c["to"])))}`;
      return text;
    })
    .join("\n");
}

/**
 * The text a person typed in this `user` line, without injected blocks (possibly empty: only an image, or a bare slash
 * command). `undefined` when the line was not typed by a person: tool results, meta lines, compact summaries,
 * notifications, briefs of other sessions, interruptions.
 */
export function typedText(d: Json): string | undefined {
  if (d["type"] !== "user" || d["isMeta"] === true || d["isCompactSummary"] === true || d["isSidechain"] === true || d["hostSaysNotTyped"] === true) return undefined;
  const origin = d["origin"];
  if (isObj(origin) && origin["kind"] !== "human") return undefined;
  const content = messageOf(d)["content"];
  if (typeof content !== "string" && !Array.isArray(content)) return undefined;
  if (blocksOf(content).some((b) => b["type"] === "tool_result")) return undefined;
  const all = textOf(content).slice(0, MAX_PROMPT);
  if (NOT_TYPED.test(all.replace(REMINDERS, ""))) return undefined;
  const text = ownText(d, content).slice(0, MAX_PROMPT);
  if (all.trim() !== "" && text.trim() === "") return undefined;
  return text
    .replace(/<command-args>([\s\S]*?)<\/command-args>/g, "\n$1\n")
    .replace(INJECTED, "\n")
    .replace(COMPOUND, "\n")
    .trim();
}
