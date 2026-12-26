// Pure: collects one usage report from transcript lines (design §18.3). Privacy by construction: the report holds
// numbers, fixed labels, tool names, project folder names, session ids and times, never prompt text, commands, paths,
// tool output or titles.
import { blocksOf, isObj, messageOf, num, parseLine, projectOf, str, textOf, timeOf, typedText, type Json } from "./line.js";

/* ---- report -------------------------------------------------------------------------------------------------- */

export interface Dist {
  n: number;
  median: number;
  p75: number;
  p90: number;
  max: number;
}

export interface SessionRow {
  /** Session id, usable with `claude --resume`. */
  session: string;
  project?: string;
  /** First activity in the period, ISO UTC. */
  first: string;
}

export interface AuditPeriod {
  /** ISO UTC; `until` is exclusive. */
  since: string;
  until: string;
  sessions: { count: number; interactive: number; prompts: number; withSubagents: number; withCompaction: number };
  /** Tokens. */
  context: { start: Dist; peak: Dist };
  /** `size`: context before the compaction, rounded to 50k tokens. */
  compactions: { auto: number; manual: number; size: Dist; byMonth: Array<{ month: string; size: number; auto: number; manual: number }> };
  cost: { usd: number; sessionsWithCost: number; top: Array<SessionRow & { usd: number; prompts: number; compactions: number; peakContext: number }> };
  errors: { toolCalls: number; total: number; kinds: Array<{ kind: string; count: number }>; tools: Array<{ tool: string; count: number }> };
  verification: { codeSessions: number; committed: number; unchecked: number; sessions: Array<SessionRow & { codeEdits: number; commits: number }> };
}

export interface AuditReport {
  current: AuditPeriod;
  /** The period of the same length before; null when the transcripts hold nothing from it. */
  previous: AuditPeriod | null;
  /** Oldest line seen, ISO UTC. */
  oldest?: string;
}

/* ---- classification ------------------------------------------------------------------------------------------ */

/** First match wins, so the specific patterns come first. */
const ERROR_KINDS: ReadonlyArray<readonly [string, RegExp]> = [
  ["denied by auto mode", /denied by the Claude Code auto mode classifier/],
  ["rejected by the user", /user doesn't want to (?:proceed|take this action)|The user (?:declined|rejected)/i],
  ["blocked by a hook", /(?:Pre|Post)ToolUse|hook error|blocked by (?:a )?hook/i],
  ["file not read first, or changed since", /has not been read yet|has been modified since read/],
  ["edit text not found or not unique", /String to replace not found|Found \d+ matches of the string/],
  ["file or path missing", /File does not exist|Path does not exist|No such file or directory|cannot find (?:the )?path|cannot access/i],
  ["invalid tool input", /InputValidationError|No such tool available/],
  ["output too large", /exceeds maximum allowed (?:tokens|size)|too large to read/i],
  ["timeout", /timed out|timeout/i],
  ["text encoding", /UnicodeEncodeError|UnicodeDecodeError|charmap/],
  ["program or module missing", /command not found|ModuleNotFoundError|Cannot find module|is not recognized|is not installed/],
  ["shell syntax", /syntax error|ParserError|unexpected token|unexpected EOF/i],
  ["MCP tool", /Error calling tool|MCP error/],
  ["git", /\bfatal: /],
];

export function errorKind(text: string): string {
  return ERROR_KINDS.find(([, re]) => re.test(text))?.[0] ?? (/^Exit code/.test(text) ? "other non-zero exit" : "other");
}

const CODE_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte|py|rb|php|java|kts?|scala|cs|fs|go|rs|c|cc|cpp|h|hpp|m|swift|dart|sql|css|scss|less|sh|ps1)$/i;
/** AI configuration and throw-away files are not product code (a worktree under `.claude/worktrees/` is). */
const NOT_PRODUCT = /[\\/](?:\.claude[\\/](?!worktrees[\\/])|\.cursor[\\/]|scratchpad[\\/]|te?mp[\\/])/i;
const EDIT_TOOL = /^(?:Edit|Write|MultiEdit|NotebookEdit)$/;
const SHELL_TOOL = /^(?:Bash|PowerShell)$/;

/** Test, lint, type check and build commands, looked for in one simple command. */
const CHECK_COMMAND = new RegExp(
  [
    String.raw`\b(?:npm|pnpm|yarn|bun)\s+(?:\S+\s+)*?(?:run(?:-script)?\s+)?(?:t|test|tests|lint|build|typecheck|type-check|check|verify)(?::[\w:-]+)?(?=\s|$)`,
    String.raw`(?:^|[\s/\\])(?:jest|vitest|mocha|playwright|cypress|eslint|biome|oxlint|stylelint|tsc|vue-tsc)(?:\.cmd|\.[cm]?js)?(?=\s|$)`,
    String.raw`\bnode\s+(?:\S+\s+)*--(?:test|check)\b`,
    String.raw`(?:^|[\s/\\])(?:pytest|tox|nox|ruff|mypy|pyright|flake8|pylint|unittest)(?=\s|$)`,
    String.raw`\b(?:cargo|go|dotnet|swift|dart|flutter|deno|mix)\s+(?:test|build|check|vet|clippy|analyze|lint)\b`,
    String.raw`(?:^|[\s/\\])(?:mvnw?|gradlew?)(?:\.bat|\.cmd)?\s(?:.*[\s:])?(?:test|verify|check|build|package)\b`,
    String.raw`(?:^|[\s/\\])(?:phpunit|pest|phpstan|psalm|rspec|rubocop|pg_prove|shellcheck|golangci-lint|ctest)(?=\s|$)`,
    String.raw`\bphp\s+-l\b`,
    String.raw`\bmake\s+(?:test|check|lint|build)\b`,
  ].join("|"),
);
/** Commands that only mention a check: reading, searching, installing, git itself. */
const NOT_A_CHECK =
  /^(?:cd|git|gh|glab|grep|rg|cat|ls|dir|echo|printf|find|sed|awk|head|tail|less|type|which|where|mkdir|rm|cp|mv|touch|code|Get-\w+|Select-String|Write-\w+|(?:npm|pnpm|yarn|bun|pip|composer)\s+(?:i|install|add|remove|uninstall|view|info|require|ci))(?=\s|$)/i;
/** Free text inside a command: commit messages and here-documents. */
const FREE_TEXT = /(?:\s-[a-z]*m|--message|--body|--title)[=\s]*(?:"(?:[^"\\]|\\.)*"|'[^']*')|<<-?\s*(['"]?)(\w+)\1[\s\S]*?\n\s*\2(?=\s|$)|@(['"])\r?\n[\s\S]*?\r?\n\3@/g;

/** `git [global options] commit`, not `git commit-tree` or a `commit` inside another subcommand. */
const COMMIT_COMMAND = /(?:^|[\s;&|(])git(?:\.exe)?(?:\s+-[cC]\s+(?:"[^"]*"|'[^']*'|\S+)|\s+--?[\w-]+(?:=\S+)?)*\s+commit(?![\w-])/;

const withoutText = (command: string): string => command.replace(FREE_TEXT, " ");

export function isCheckCommand(command: string): boolean {
  if (!CHECK_COMMAND.test(command)) return false;
  return withoutText(command)
    .split(/&&|\|\||[;|\n(){}]/)
    .map((c) => c.trim())
    .some((c) => !NOT_A_CHECK.test(c) && CHECK_COMMAND.test(c));
}

export const isCommitCommand = (command: string): boolean => COMMIT_COMMAND.test(withoutText(command));

/** Fewer code edits than this is a touch-up, not a coding session. */
const CODE_SESSION_EDITS = 3;
const SIZE_STEP = 50_000;
const TOP_SESSIONS = 10;

/* ---- collector ----------------------------------------------------------------------------------------------- */

interface Tally {
  first: number;
  active: boolean;
  prompts: number;
  subagents: Set<string>;
  peak: number;
  auto: number;
  manual: number;
  codeEdits: number;
  checks: number;
  commits: number;
}

interface PeriodState {
  from: number;
  to: number;
  sessions: Map<string, Tally>;
  sizes: number[];
  months: Map<string, { month: string; size: number; auto: number; manual: number }>;
  toolCalls: number;
  kinds: Map<string, number>;
  tools: Map<string, number>;
}

interface CostPoint {
  total: number;
  at: number;
}

const newTally = (): Tally => ({ first: Infinity, active: false, prompts: 0, subagents: new Set(), peak: 0, auto: 0, manual: 0, codeEdits: 0, checks: 0, commits: 0 });
const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);

/** What `add` needs to know about the file a line comes from. */
export interface LineSource {
  path: string;
  sessionId: string;
  subagent: boolean;
}

export class AuditCollector {
  private readonly periods: [PeriodState, PeriodState];
  private readonly seen = new Set<string>();
  private readonly projects = new Map<string, string>();
  /** First assistant context per session; `fork` = the session began with its parent's history. */
  private readonly starts = new Map<string, { at: number; tokens: number; fork: boolean }>();
  private readonly costs = new Map<string, { base: number; points: Map<number, CostPoint> }>();
  private oldest = Infinity;

  // state of the file being read
  private file = "";
  private toolNames = new Map<string, string>();
  private lastTime: number | undefined;
  private foreign = false;
  private lastCost: { session: string; total: number } | undefined;
  private untimed: CostPoint[] = [];

  constructor(since: Date, until: Date) {
    const [from, to] = [since.getTime(), until.getTime()];
    const state = (a: number, b: number): PeriodState => ({ from: a, to: b, sessions: new Map(), sizes: [], months: new Map(), toolCalls: 0, kinds: new Map(), tools: new Map() });
    this.periods = [state(from, to), state(from - (to - from), from)];
  }

  /** Start of the previous period: older files need not be read. */
  get earliest(): Date {
    return new Date(this.periods[1].from);
  }

  /** One transcript line. Never throws; `"skip"` = not understood. */
  add(line: string, src: LineSource): "skip" | undefined {
    if (src.path !== this.file) this.startFile(src.path);
    const d = parseLine(line);
    if (d === "skip") return "skip";
    if (d === undefined) return undefined;
    const session = src.subagent ? src.sessionId : (str(d["sessionId"]) ?? src.sessionId);
    if (d["type"] === "cost-state") {
      if (!src.subagent) this.addCost(session, d);
      return undefined;
    }
    const at = timeOf(d);
    if (at === undefined) return undefined;
    if (this.lastTime === undefined) for (const p of this.untimed) p.at = at;
    this.lastTime = Math.max(this.lastTime ?? 0, at);
    this.oldest = Math.min(this.oldest, at);
    if (session !== src.sessionId) this.foreign = true;

    const type = d["type"];
    if (type !== "user" && type !== "assistant" && type !== "system") return undefined;
    const message = messageOf(d);
    const blocks = blocksOf(message["content"]);
    if (type === "assistant") {
      for (const b of blocks) if (b["type"] === "tool_use" && typeof b["id"] === "string") this.toolNames.set(b["id"], str(b["name"]) ?? "?");
    }

    const uuid = str(d["uuid"]);
    if (uuid !== undefined) {
      if (this.seen.has(uuid)) return undefined;
      this.seen.add(uuid);
    }
    const context = type === "assistant" && !src.subagent ? contextOf(message) : 0;
    if (context > 0) {
      const known = this.starts.get(session);
      if (!known || at < known.at) this.starts.set(session, { at, tokens: context, fork: this.foreign && session === src.sessionId });
    }

    const period = this.periodOf(at);
    if (!period) return undefined;
    const project = projectOf(d["cwd"]);
    if (project !== undefined && !this.projects.has(session)) this.projects.set(session, project);
    let s = period.sessions.get(session);
    if (!s) period.sessions.set(session, (s = newTally()));
    s.first = Math.min(s.first, at);

    if (type === "system") {
      if (d["subtype"] === "compact_boundary" && !src.subagent) this.addCompaction(period, s, d, at);
      return undefined;
    }
    if (src.subagent) s.subagents.add(src.path);
    else if (type === "assistant") s.active = true;
    s.peak = Math.max(s.peak, context);
    if (type === "assistant") {
      for (const b of blocks) if (b["type"] === "tool_use") addToolUse(period, s, b);
      return undefined;
    }
    for (const b of blocks) {
      if (b["type"] !== "tool_result" || b["is_error"] !== true) continue;
      bump(period.kinds, errorKind(textOf(b["content"])));
      bump(period.tools, this.toolNames.get(str(b["tool_use_id"]) ?? "") ?? "?");
    }
    if (!src.subagent) {
      const typed = typedText(d);
      if (typed !== undefined && (typed !== "" || isObj(d["origin"]) || blocks.some((b) => b["type"] === "image"))) s.prompts++;
    }
    return undefined;
  }

  private startFile(path: string): void {
    this.file = path;
    this.toolNames = new Map();
    this.lastTime = undefined;
    this.foreign = false;
    this.lastCost = undefined;
    this.untimed = [];
  }

  private periodOf(at: number): PeriodState | undefined {
    return this.periods.find((p) => at >= p.from && at < p.to);
  }

  /** `cost-state` holds a running total. The points are turned into increases once every file is read. */
  private addCost(session: string, d: Json): void {
    const total = d["totalCostUSD"];
    if (typeof total !== "number" || !Number.isFinite(total) || total < 0) return;
    let c = this.costs.get(session);
    // A fork continues the total of its parent, whose lines come before its own in the same file.
    if (!c) this.costs.set(session, (c = { base: this.lastCost && this.lastCost.session !== session ? this.lastCost.total : 0, points: new Map() }));
    this.lastCost = { session, total };
    const at = this.lastTime ?? NaN;
    const known = c.points.get(total);
    if (known) {
      if (at < known.at || Number.isNaN(known.at)) known.at = at;
      return;
    }
    const point: CostPoint = { total, at };
    c.points.set(total, point);
    if (Number.isNaN(at)) this.untimed.push(point);
  }

  private addCompaction(period: PeriodState, s: Tally, d: Json, at: number): void {
    const meta = isObj(d["compactMetadata"]) ? d["compactMetadata"] : {};
    const how = meta["trigger"] === "manual" ? "manual" : "auto";
    s[how]++;
    const tokens = num(meta["preTokens"]);
    if (tokens > 0) period.sizes.push(tokens);
    const size = Math.round(tokens / SIZE_STEP) * SIZE_STEP;
    const month = new Date(at).toISOString().slice(0, 7);
    const key = `${month} ${size}`;
    const row = period.months.get(key) ?? { month, size, auto: 0, manual: 0 };
    row[how]++;
    period.months.set(key, row);
  }

  report(): AuditReport {
    const [current, previous] = this.periods.map((p) => this.reportPeriod(p)) as [AuditPeriod, AuditPeriod];
    const empty = previous.sessions.count === 0 && previous.errors.toolCalls === 0 && previous.cost.usd === 0;
    return { current, previous: empty ? null : previous, ...(Number.isFinite(this.oldest) ? { oldest: new Date(this.oldest).toISOString() } : {}) };
  }

  /** USD added to each session inside the period. */
  private costIn(p: PeriodState): Map<string, number> {
    const out = new Map<string, number>();
    for (const [session, c] of this.costs) {
      const points = [...c.points.values()].sort((a, b) => a.total - b.total);
      // A total below the parent's means this session counted from zero.
      let last = points[0] !== undefined && points[0].total >= c.base ? c.base : 0;
      let usd = 0;
      for (const pt of points) {
        if (pt.at >= p.from && pt.at < p.to) usd += pt.total - last;
        last = pt.total;
      }
      if (usd > 0) out.set(session, usd);
    }
    return out;
  }

  private reportPeriod(p: PeriodState): AuditPeriod {
    const all = [...p.sessions.entries()];
    const main = all.filter(([, s]) => s.active || s.prompts > 0);
    const costs = this.costIn(p);
    const row = (session: string, first: number): SessionRow => {
      const project = this.projects.get(session);
      return { session, ...(project !== undefined ? { project } : {}), first: new Date(Number.isFinite(first) ? first : p.from).toISOString() };
    };
    const sum = (f: (s: Tally) => number) => all.reduce((a, [, s]) => a + f(s), 0);
    const code = all.filter(([, s]) => s.codeEdits >= CODE_SESSION_EDITS);
    const committed = code.filter(([, s]) => s.commits > 0);
    const unchecked = committed.filter(([, s]) => s.checks === 0);
    const starts = [...this.starts.values()].filter((x) => !x.fork && x.at >= p.from && x.at < p.to).map((x) => x.tokens);
    return {
      since: new Date(p.from).toISOString(),
      until: new Date(p.to).toISOString(),
      sessions: {
        count: main.length,
        interactive: main.filter(([, s]) => s.prompts > 0).length,
        prompts: sum((s) => s.prompts),
        withSubagents: all.filter(([, s]) => s.subagents.size > 0).length,
        withCompaction: all.filter(([, s]) => s.auto + s.manual > 0).length,
      },
      context: { start: dist(starts), peak: dist(all.map(([, s]) => s.peak).filter((n) => n > 0)) },
      compactions: {
        auto: sum((s) => s.auto),
        manual: sum((s) => s.manual),
        size: dist(p.sizes),
        byMonth: [...p.months.values()].sort((a, b) => cmp(a.month, b.month) || a.size - b.size),
      },
      cost: {
        usd: cents([...costs.values()].reduce((a, b) => a + b, 0)),
        sessionsWithCost: costs.size,
        top: [...costs.entries()]
          .sort((a, b) => b[1] - a[1] || cmp(a[0], b[0]))
          .slice(0, TOP_SESSIONS)
          .map(([session, usd]) => {
            const s = p.sessions.get(session) ?? newTally();
            return { ...row(session, s.first), usd: cents(usd), prompts: s.prompts, compactions: s.auto + s.manual, peakContext: s.peak };
          }),
      },
      errors: {
        toolCalls: p.toolCalls,
        total: [...p.kinds.values()].reduce((a, b) => a + b, 0),
        kinds: ranked(p.kinds).map(([kind, count]) => ({ kind, count })),
        tools: ranked(p.tools).map(([tool, count]) => ({ tool, count })),
      },
      verification: {
        codeSessions: code.length,
        committed: committed.length,
        unchecked: unchecked.length,
        sessions: unchecked.sort((a, b) => a[1].first - b[1].first || cmp(a[0], b[0])).map(([id, s]) => ({ ...row(id, s.first), codeEdits: s.codeEdits, commits: s.commits })),
      },
    };
  }
}

function addToolUse(period: PeriodState, s: Tally, b: Json): void {
  period.toolCalls++;
  const name = str(b["name"]) ?? "";
  const input = isObj(b["input"]) ? b["input"] : {};
  if (EDIT_TOOL.test(name)) {
    const file = str(input["file_path"]) ?? str(input["notebook_path"]) ?? "";
    if ((CODE_FILE.test(file) || name === "NotebookEdit") && !NOT_PRODUCT.test(file)) s.codeEdits++;
  } else if (SHELL_TOOL.test(name)) {
    const command = str(input["command"]) ?? "";
    if (isCheckCommand(command)) s.checks++;
    if (isCommitCommand(command)) s.commits++;
  }
}

/** Tokens the model saw for this message. Synthetic messages (errors, limits) carry no real usage. */
function contextOf(message: Json): number {
  const u = message["usage"];
  if (!isObj(u) || message["model"] === "<synthetic>") return 0;
  return num(u["input_tokens"]) + num(u["cache_read_input_tokens"]) + num(u["cache_creation_input_tokens"]);
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const cents = (usd: number): number => Math.round(usd * 100) / 100;
const ranked = (m: Map<string, number>): Array<[string, number]> => [...m.entries()].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0]));

/** Nearest-rank distribution. */
export function dist(values: readonly number[]): Dist {
  const v = [...values].sort((a, b) => a - b);
  const q = (p: number) => (v.length === 0 ? 0 : (v[Math.max(0, Math.ceil(p * v.length) - 1)] as number));
  return { n: v.length, median: q(0.5), p75: q(0.75), p90: q(0.9), max: q(1) };
}
