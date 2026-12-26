// Pure: finds instructions typed again and again (design §18.4). Deterministic, no model, no network.
import { parseLine, str, timeOf, typedText } from "./line.js";
import type { LineSource } from "./audit.js";
import { ALWAYS, conceptOf, foldWord, isDont, isNear, kindOf, NEGATE_ING, negatedAction, NEGATORS, NOUN_NEGATORS, stem, STOP, SUBJECTS } from "./lexicon.js";
import { redact } from "./redact.js";

export type Suggestion = "rule" | "hook" | "skill";

export interface Candidate {
  /** The most typical wording. */
  text: string;
  suggest: Suggestion;
  /** Prompts that contain the instruction. */
  count: number;
  sessions: number;
  /** ISO UTC. */
  first: string;
  last: string;
  /** Up to three other wordings. */
  variants: string[];
}

export interface RepeatsReport {
  /** Prompts typed by a person in the window. */
  prompts: number;
  sessions: number;
  candidates: Candidate[];
}

/* ---- clauses -------------------------------------------------------------------------------------------------- */

/** Longer prompts carry pasted material; people put their own words at the start or the end. */
const LONG_PROMPT = 3000;
const EDGE = 1000;
const MAX_CLAUSE = 160;
const MAX_WORDS = 24;
const MAX_ITEMS = 10;

const NOISE = [
  /```[\s\S]*?(?:```|$)/g, // code fences
  /^\s*>.*$/gm, // quotes
  /\bhttps?:\/\/\S+/gi,
  /(?:^|(?<=\s))@?(?:[A-Za-z]:)?[\w.~-]*(?:[\\/][\w.@~-]+)+[\\/]?/g, // paths, slash commands
  /(?:^|(?<=\s))[/@][\w:-]+/g, // slash commands, mentions
  /\b[A-Z][A-Z0-9_]+-\d+\b/g, // ticket ids
];
const BREAK = /\r?\n|(?<=[?!])|\.(?=\s|$|\.)|[;,()[\]{}|"“”„]|:(?=\s|$)|…|\s[-–—*•]+\s|\s(?:ale|but|nicmene|nicméně|however|protoze|protože|because)\s/i;

export interface Clause {
  text: string;
  negative: boolean;
  always: boolean;
  /** Lexicon concepts and word stems; for a prohibition the first one is what is prohibited. */
  items: string[];
}

/** Splits a typed prompt into clauses that read like an instruction. */
export function clausesOf(prompt: string): Clause[] {
  const text = prompt.length > LONG_PROMPT ? `${prompt.slice(0, EDGE)}\n${prompt.slice(-EDGE)}` : prompt;
  const out: Clause[] = [];
  for (const part of NOISE.reduce((t, re) => t.replace(re, " "), text).split(BREAK)) {
    const clean = part.replace(/^[\s*\-–•#\d.)]+/, "").replace(/\s+/g, " ").trim();
    if (clean === "" || clean.endsWith("?") || clean.length > MAX_CLAUSE || looksLikeCode(clean)) continue;
    const clause = toClause(clean);
    if (clause) out.push(clause);
  }
  return out;
}

const looksLikeCode = (s: string): boolean => /[=<>{}$\\]|\w\(|\w_\w|\w\.\w+\(/.test(s) || (s.match(/[^\p{L}\s]/gu)?.length ?? 0) > s.length * 0.25;

function toClause(text: string): Clause | undefined {
  const words = foldWord(text)
    .replace(/['’´`]/g, "")
    .split(/[^a-z0-9]+/)
    .filter((w) => /[a-z]/.test(w));
  if (words.length > MAX_WORDS) return undefined;
  let lead: string | undefined;
  /** A negator was seen and its verb has not come yet. */
  let waiting: "verb" | "noun" | undefined;
  const items: string[] = [];
  const add = (item: string) => {
    if (!items.includes(item)) items.push(item);
  };
  for (let i = 0; i < words.length; i++) {
    const w = words[i] as string;
    const joined = w === "do" && words[i + 1] === "not";
    if (joined || isDont(w) || NEGATORS.has(w) || (NEGATE_ING.has(w) && (words[i + 1] ?? "").endsWith("ing"))) {
      const statement = SUBJECTS.has(words[i - 1] ?? "") && words[i + 1] !== "want";
      if (joined) i++;
      if (statement) return undefined;
      waiting = "verb";
      continue;
    }
    if (NOUN_NEGATORS.has(w)) {
      waiting ??= "noun";
      continue;
    }
    const negated = negatedAction(w);
    if (negated !== undefined) {
      lead ??= negated;
      waiting = undefined;
      continue;
    }
    if (STOP.has(w) || ALWAYS.has(w)) continue;
    const item = conceptOf(w) ?? stem(w);
    // "Never X": X is the verb, known or not. "No X" prohibits only what the lexicon knows: "no idea" is a statement.
    if (waiting !== undefined && lead === undefined && (waiting === "verb" || isLead(item))) {
      lead = item;
      waiting = undefined;
      continue;
    }
    if (item.length >= 3) add(item);
  }
  const always = words.some((w) => ALWAYS.has(w));
  if (lead !== undefined) return { text, negative: true, always, items: [mergeWrites(lead, items), ...items.filter((x) => x !== lead).slice(0, MAX_ITEMS)] };
  // A request starts with its verb or says how to do something; an action further in is part of a statement.
  if (!items.some((x) => kindOf(x) === "style") && (items.length < 2 || !items.slice(0, 2).some((x) => isLead(x)))) return undefined;
  return { text, negative: false, always, items: items.slice(0, MAX_ITEMS) };
}

const isLead = (item: string): boolean => kindOf(item) === "action" || kindOf(item) === "style";
const WRITES = new Set(["@put", "@send", "@edit", "@create"]);

/** "Do not add / send / post anything to <service>" is one prohibition: do not write there. */
const mergeWrites = (lead: string, items: string[]): string => (WRITES.has(lead) && items.some((x) => kindOf(x) === "service") ? "@write" : lead);

/* ---- groups --------------------------------------------------------------------------------------------------- */

interface Member extends Clause {
  session: string;
  prompt: number;
  at: number;
}

/** A rare word one typing error away from a frequent one is that word. */
function mergeTypos(members: Member[]): void {
  const count = new Map<string, number>();
  for (const m of members) for (const x of m.items) if (!x.startsWith("@")) count.set(x, (count.get(x) ?? 0) + 1);
  const frequent = new Map<string, string[]>();
  for (const [w, n] of [...count].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0]))) {
    if (n < 5 || w.length < 5) continue;
    const k = w[0] as string;
    frequent.set(k, [...(frequent.get(k) ?? []), w]);
  }
  const fixed = new Map<string, string>();
  for (const [w, n] of count) {
    if (w.length < 4) continue;
    const to = frequent.get(w[0] as string)?.find((f) => f !== w && (count.get(f) as number) >= 5 * n && isNear(w, f));
    if (to !== undefined) fixed.set(w, to);
  }
  if (fixed.size > 0) for (const m of members) m.items = [...new Set(m.items.map((x) => fixed.get(x) ?? x))];
}

/** Actions a PreToolUse hook can recognise and block whatever they are applied to. */
const BLOCKABLE = new Set(["@commit", "@push", "@merge", "@deploy", "@delete"]);

function keysOf(m: Clause): string[] {
  const [first, ...others] = m.items as [string, ...string[]];
  if (m.negative) return [...(others.length === 0 || BLOCKABLE.has(first) ? [`- ${first}`] : []), ...others.map((x) => `- ${first} ${x}`)];
  // A style stands on its own: "briefly" means the same next to any verb.
  const keys = m.items.filter((x) => kindOf(x) === "style").map((x) => `+ ${x}`);
  m.items.forEach((a, i) => {
    for (const b of m.items.slice(i + 1)) if (isLead(a) || isLead(b)) keys.push(`+ ${a < b ? `${a} ${b}` : `${b} ${a}`}`);
  });
  return keys;
}

function suggestionOf(key: string, members: Member[]): Suggestion {
  const [sign, ...items] = key.split(" ") as [string, ...string[]];
  if (sign === "-") return BLOCKABLE.has(items[0] as string) || (items[0] === "@write" && items.some((x) => kindOf(x) === "service")) ? "hook" : "rule";
  if (items.some((x) => kindOf(x) === "style") || members.filter((m) => m.always).length * 2 > members.length) return "rule";
  return "skill";
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const sessionsOf = (list: Iterable<Member>): number => new Set([...list].map((m) => m.session)).size;

/** Groups clauses by their most shared pair of items: the pair seen in most sessions takes its clauses, repeatedly. */
export function group(members: Member[], minSessions: number): Candidate[] {
  mergeTypos(members);
  const byKey = new Map<string, Set<Member>>();
  for (const m of members) {
    for (const k of new Set(keysOf(m))) {
      const set = byKey.get(k) ?? new Set<Member>();
      set.add(m);
      byKey.set(k, set);
    }
  }
  const open = new Map([...byKey].filter(([, set]) => sessionsOf(set) >= minSessions));
  const out: Candidate[] = [];
  for (;;) {
    let best: { key: string; set: Set<Member>; sessions: number } | undefined;
    for (const [key, set] of open) {
      const sessions = sessionsOf(set);
      if (sessions < minSessions) {
        open.delete(key);
        continue;
      }
      if (!best || sessions > best.sessions || (sessions === best.sessions && (set.size > best.set.size || (set.size === best.set.size && key < best.key)))) best = { key, set, sessions };
    }
    if (!best) break;
    const taken = [...best.set];
    out.push(candidate(best.key, taken, best.sessions));
    for (const m of taken) for (const k of keysOf(m)) open.get(k)?.delete(m);
  }
  return out.sort((a, b) => b.sessions - a.sessions || b.count - a.count || cmp(a.text, b.text));
}

function candidate(key: string, members: Member[], sessions: number): Candidate {
  // The most frequent wording, then the shortest: it reads best as a title.
  const wordings = new Map<string, { text: string; n: number }>();
  for (const m of [...members].sort((a, b) => a.at - b.at || a.prompt - b.prompt)) {
    const k = foldWord(m.text).replace(/[^a-z0-9]+/g, " ").trim();
    const w = wordings.get(k) ?? { text: m.text, n: 0 };
    w.n++;
    wordings.set(k, w);
  }
  const ranked = [...wordings.values()].sort((a, b) => b.n - a.n || a.text.length - b.text.length || cmp(a.text, b.text)).map((w) => redact(w.text));
  const times = members.map((m) => m.at);
  return {
    text: ranked[0] as string,
    suggest: suggestionOf(key, members),
    count: new Set(members.map((m) => m.prompt)).size,
    sessions,
    first: new Date(Math.min(...times)).toISOString(),
    last: new Date(Math.max(...times)).toISOString(),
    variants: ranked.slice(1, 4),
  };
}

/* ---- collector ------------------------------------------------------------------------------------------------ */

export class RepeatsCollector {
  private readonly members: Member[] = [];
  private readonly seen = new Set<string>();
  private readonly sessions = new Set<string>();
  private prompts = 0;

  constructor(private readonly since: Date | undefined, private readonly until: Date) {}

  /** One line of a main transcript. Never throws; `"skip"` = not understood. */
  add(line: string, src: Pick<LineSource, "sessionId">): "skip" | undefined {
    const d = parseLine(line);
    if (d === "skip") return "skip";
    if (d === undefined || d["type"] !== "user") return undefined;
    const uuid = str(d["uuid"]);
    if (uuid !== undefined) {
      if (this.seen.has(uuid)) return undefined;
      this.seen.add(uuid);
    }
    const at = timeOf(d);
    if (at === undefined || at >= this.until.getTime() || (this.since && at < this.since.getTime())) return undefined;
    const text = typedText(d);
    if (text === undefined || text === "") return undefined;
    const session = str(d["sessionId"]) ?? src.sessionId;
    this.sessions.add(session);
    const prompt = this.prompts++;
    for (const c of clausesOf(text)) this.members.push({ ...c, session, prompt, at });
    return undefined;
  }

  report(minSessions: number): RepeatsReport {
    return { prompts: this.prompts, sessions: this.sessions.size, candidates: group(this.members, minSessions) };
  }
}
