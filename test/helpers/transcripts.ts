// Builds synthetic Claude Code transcripts for the `audit` and `repeats` tests. Fictional projects only.
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpSkillsEnv, type TmpSkillsEnv } from "./skills.js";

type Obj = Record<string, unknown>;
let serial = 0;

/** Lines of one session. Times are ISO strings; every line gets its own uuid unless given. */
export class Session {
  readonly lines: Obj[] = [];
  constructor(readonly id: string, readonly cwd = "C:\\work\\acme-web") {}

  push(line: Obj): this {
    this.lines.push(line);
    return this;
  }
  private base(at: string): Obj {
    return { uuid: `u-${++serial}`, sessionId: this.id, timestamp: at, cwd: this.cwd };
  }
  /** A prompt typed by a person. */
  typed(at: string, text: string, extra: Obj = {}): this {
    return this.push({ ...this.base(at), type: "user", origin: { kind: "human" }, message: { role: "user", content: text }, ...extra });
  }
  answer(at: string, context: number, content: Obj[] = [{ type: "text", text: "ok" }]): this {
    const usage = { input_tokens: 10, cache_read_input_tokens: context - 10, cache_creation_input_tokens: 0, output_tokens: 5 };
    return this.push({ ...this.base(at), type: "assistant", message: { role: "assistant", model: "claude-test", usage, content } });
  }
  tool(at: string, name: string, input: Obj, error?: string, context = 60_000): this {
    const id = `t-${++serial}`;
    this.answer(at, context, [{ type: "tool_use", id, name, input }]);
    const result = { type: "tool_result", tool_use_id: id, content: error ?? "done", ...(error !== undefined ? { is_error: true } : {}) };
    return this.push({ ...this.base(at), type: "user", message: { role: "user", content: [result] } });
  }
  compact(at: string, preTokens: number, trigger = "auto"): this {
    return this.push({ ...this.base(at), type: "system", subtype: "compact_boundary", compactMetadata: { trigger, preTokens } });
  }
  cost(total: number): this {
    return this.push({ type: "cost-state", sessionId: this.id, totalCostUSD: total });
  }
  /** Starts this session as a fork: a copy of the parent's lines, ids included. */
  forkOf(parent: Session): this {
    this.lines.push(...parent.lines);
    return this;
  }
}

/** Writes sessions and extra files (path below `projects/` -> text) into a fresh fake Claude home. */
export async function transcriptHome(sessions: Session[], extra: Record<string, string> = {}, now = "2026-06-30T12:00:00.000Z"): Promise<TmpSkillsEnv> {
  const t = await tmpSkillsEnv({ RULECAST_NOW: now });
  const files: Record<string, string> = { ...extra };
  for (const s of sessions) files[`C--work-${(s.cwd.split(/[\\/]/).pop() as string).replace(/[^\w-]/g, "-")}/${s.id}.jsonl`] = s.lines.map((l) => `${JSON.stringify(l)}\n`).join("");
  for (const [rel, text] of Object.entries(files)) {
    const p = join(t.claudeHome, "projects", ...rel.split("/"));
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, text);
  }
  return t;
}

export const jsonl = (s: Session): string => s.lines.map((l) => `${JSON.stringify(l)}\n`).join("");
