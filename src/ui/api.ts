// Owner: S12. Pure request handling of the UI API over injected core functions (design §17.12).
// No node:fs, no node:http (purity test): every read and write goes through `UiDeps.core`.
import type { CheckOptions } from "../skills/apply.js";
import { isSkillsError } from "../skills/errors.js";
import { errDoc, okDoc } from "../skills/envelope.js";
import { toNative } from "../skills/paths.js";
import { defaultIn } from "../skills/plan.js";
import { isAncestorOrEqual, repoOfCwd } from "../skills/resolve.js";
import type {
  ApplyResult,
  BudgetSettings,
  CostReport,
  DiscoverOptions,
  DoctorReport,
  ErrDoc,
  Inventory,
  ListDoc,
  OkDoc,
  PlanAction,
  PlanContext,
  PosixPath,
  ResolveResult,
  RunJournal,
  RunsDoc,
  ShowDoc,
  SkillEntry,
  SkillPlan,
  SkillsEnv,
  SkillTarget,
  UsageReport,
  WriteDoc,
} from "../skills/model.js";

/**
 * The core functions the API calls (S9, S10, S11), injected so the API stays pure and tests can pass fakes.
 * `src/cli/ui.ts` wires the real ones; `readSkillMd` is the only file read and lives in `server.ts`.
 */
export interface UiCore {
  discover(opts: DiscoverOptions, env: SkillsEnv): Promise<Inventory>;
  resolve(inv: Inventory, cwd: PosixPath): ResolveResult;
  listDoc(inv: Inventory, res: ResolveResult): ListDoc;
  showDoc(inv: Inventory, res: ResolveResult, nameOrId: string): ShowDoc;
  doctor(inv: Inventory, res: ResolveResult): DoctorReport;
  cost(inv: Inventory, res: ResolveResult, contextTokens: number, budget: BudgetSettings): CostReport;
  readBudget(env: SkillsEnv, processEnv: Record<string, string | undefined>, repo?: PosixPath): Promise<BudgetSettings>;
  readUsage(env: SkillsEnv, opts: { since?: Date; cache: boolean; inv?: Inventory }): Promise<UsageReport>;
  listRuns(env: SkillsEnv): Promise<RunsDoc>;
  readJournal(env: SkillsEnv, runId: string): Promise<RunJournal>;
  planMove(inv: Inventory, entry: string, to: SkillTarget, ctx: PlanContext): SkillPlan;
  planCopy(inv: Inventory, entry: string, to: SkillTarget, ctx: PlanContext): SkillPlan;
  planDisable(inv: Inventory, entry: string, how: { in: "personal" | "project"; via: "override" | "archive" }, ctx: PlanContext): SkillPlan;
  planEnable(inv: Inventory, entry: string, how: { in: "personal" | "project" }, ctx: PlanContext): SkillPlan;
  planRestore(journal: RunJournal, ctx: PlanContext): SkillPlan;
  /**
   * The disk checks the CLI runs on every plan (`checkPlan` in `src/skills/apply.ts`): git tracking, cwd, manifests,
   * settings files and their preconditions. Returns the checked plan.
   */
  checkPlan(plan: SkillPlan, inv: Inventory, env: SkillsEnv, opts: CheckOptions): Promise<SkillPlan>;
  /** Takes the lock, runs recovery, re-checks preconditions; throws `E-SKILL-PLAN-STALE` on any change. */
  applyPlan(plan: SkillPlan, env: SkillsEnv): Promise<ApplyResult>;
  /** The entry's `SKILL.md` text, at most `maxBytes` bytes; throws `E-SKILL-NOT-FOUND` when there is none. */
  readSkillMd(entry: SkillEntry, maxBytes: number): Promise<string>;
  /** A fresh run id (`runId()` from `src/engine/runid.ts`). */
  newRunId(): string;
}

export interface UiDeps {
  env: SkillsEnv;
  discoverOpts: DiscoverOptions;
  /** Session token */
  token: string;
  /** The core functions. Required in practice; optional only to keep the contract signature. */
  core?: UiCore;
  /** Clock in ms (plan expiry). Default `Date.now`. */
  now?: () => number;
  /** Process env for `readBudget` (`SLASH_COMMAND_TOOL_CHAR_BUDGET`). Default: empty. */
  processEnv?: Record<string, string | undefined>;
  /**
   * Native directories that must not lie inside a source or target (`E-SKILL-CWD`): the folder the UI was started
   * in and `process.cwd()`, as the CLI's `checkOptions`. Default: the native form of `discoverOpts.cwd`.
   */
  cwds?: string[];
  /** Plan map and write queue; shared between API instances only in tests (foreign-session plans). */
  plans?: PlanStore;
}

export interface ApiRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  body?: unknown;
}

export interface ApiResponse {
  status: number;
  body: OkDoc<unknown> | ErrDoc<unknown> | string;
}

/** Plans live 5 minutes, at most 20 are held (the oldest is dropped), and SKILL.md is cut at 256 KiB. */
export const PLAN_TTL_MS = 5 * 60 * 1000;
export const MAX_PLANS = 20;
export const SKILL_MD_MAX_BYTES = 256 * 1024;
/** Default `context` for `/api/cost`, as `skills cost`. */
export const DEFAULT_CONTEXT_TOKENS = 200_000;

/** UI-level error codes (HTTP-shaped failures that have no skills code). */
export const UI_CODES = {
  badRequest: "E-UI-BAD-REQUEST",
  notFound: "E-UI-NOT-FOUND",
  planUnknown: "E-UI-PLAN-UNKNOWN",
  internal: "E-INTERNAL",
} as const;

const ID_RE = /^[0-9a-f]{12}$/;
const RUN_ID_RE = /^\d{8}T\d{9}-[0-9a-f]{6}$/;
const PLAN_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const ACTIONS: readonly PlanAction[] = ["move", "copy", "disable", "enable", "restore"];

interface StoredPlan {
  plan: SkillPlan;
  token: string;
  expiresAt: number;
}

/** In-memory plans of one run, plus the queue that applies writes one at a time. */
export class PlanStore {
  readonly plans = new Map<string, StoredPlan>();
  private chain: Promise<unknown> = Promise.resolve();

  /** Runs `fn` after every write queued before it. */
  enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.chain.then(fn);
    this.chain = p.catch(() => undefined);
    return p;
  }

  add(plan: SkillPlan, token: string, now: number): void {
    this.purge(now);
    while (this.plans.size >= MAX_PLANS) {
      const oldest = this.plans.keys().next().value;
      if (oldest === undefined) break;
      this.plans.delete(oldest);
    }
    this.plans.delete(plan.id);
    this.plans.set(plan.id, { plan, token, expiresAt: now + PLAN_TTL_MS });
  }

  /** Takes the plan out of the map when it exists, is unexpired and belongs to `token`; else undefined. */
  take(id: string, token: string, now: number): SkillPlan | undefined {
    this.purge(now);
    const stored = this.plans.get(id);
    if (!stored || stored.token !== token) return undefined;
    this.plans.delete(id);
    return stored.plan;
  }

  purge(now: number): void {
    for (const [id, s] of this.plans) if (s.expiresAt <= now) this.plans.delete(id);
  }

  clear(): void {
    this.plans.clear();
  }
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const bad = (message: string) => new HttpError(400, UI_CODES.badRequest, message);
const notFound = (message: string) => new HttpError(404, UI_CODES.notFound, message);

/** HTTP status of a SkillsError code. */
export function statusOf(code: string): number {
  switch (code) {
    case "E-SKILL-NOT-FOUND":
    case "E-RESTORE-UNKNOWN-RUN":
      return 404;
    case "E-SKILL-PLAN-STALE":
    case "E-SKILL-AMBIGUOUS":
    case "E-SKILL-SOURCE-BUSY":
    case "E-SETTINGS-BUSY":
    case "E-LOCK":
      return 409;
    case "E-NOT-IMPLEMENTED":
      return 501;
    default:
      return 422;
  }
}

const fold = (p: string) => p.normalize("NFC").toLowerCase();

/**
 * Routes (all need the session token, checked by the server):
 * GET /api/repos, /api/inventory, /api/skills/:id, /api/skills/:id/skill-md, /api/doctor, /api/cost, /api/usage,
 * /api/runs; POST /api/plan, /api/apply. `POST /api/session`, `/api/shutdown` and static files are server.ts.
 * `body` is a string only for skill-md.
 */
export function createApi(deps: UiDeps): (req: ApiRequest) => Promise<ApiResponse> {
  const now = deps.now ?? Date.now;
  const store = deps.plans ?? new PlanStore();
  const processEnv = deps.processEnv ?? {};

  return async (req: ApiRequest): Promise<ApiResponse> => {
    let command = "ui";
    try {
      const core = deps.core;
      if (!core) throw new HttpError(500, UI_CODES.internal, "the UI was started without its core functions");
      const segs = req.path.split("/").slice(1);
      if (segs[0] !== "api" || segs.length < 2) throw notFound("no such route");
      const route = segs[1] as string;
      const method = req.method.toUpperCase();

      if (method === "GET") {
        switch (route) {
          case "repos": {
            onlyQuery(req, [], segs, 2);
            const inv = await core.discover(deps.discoverOpts, deps.env);
            return ok("ui", { repos: inv.repos, current: currentRepo(inv, deps.discoverOpts.cwd) });
          }
          case "inventory": {
            command = "skills list";
            onlyQuery(req, ["repo"], segs, 2);
            const { inv, res } = await view(core, req);
            return ok(command, core.listDoc(folderInventory(inv, res), res));
          }
          case "skills": {
            command = "skills show";
            const id = segs[2];
            if (id === undefined || !ID_RE.test(id)) throw bad("a skill is addressed by its 12-hex entry id");
            if (segs.length === 4 && segs[3] === "skill-md") {
              onlyQuery(req, [], segs, 4);
              const inv = await core.discover(deps.discoverOpts, deps.env);
              const entry = entryOf(inv, id);
              if (entry.kind !== "skill") throw notFound("only a skill folder has a SKILL.md");
              return { status: 200, body: await core.readSkillMd(entry, SKILL_MD_MAX_BYTES) };
            }
            onlyQuery(req, ["repo"], segs, 3);
            const { inv, res } = await view(core, req);
            entryOf(inv, id);
            return ok(command, core.showDoc(inv, res, id));
          }
          case "doctor": {
            command = "skills doctor";
            onlyQuery(req, ["repo"], segs, 2);
            const { inv, res } = await view(core, req);
            return ok(command, { ...core.doctor(folderInventory(inv, res), res), strict: false });
          }
          case "cost": {
            command = "skills cost";
            onlyQuery(req, ["repo", "context"], segs, 2);
            const context = contextOf(req.query.get("context"));
            const { inv, res } = await view(core, req);
            const budget = await core.readBudget(deps.env, processEnv, res.repo);
            return ok(command, core.cost(inv, res, context, budget));
          }
          case "usage": {
            command = "skills usage";
            onlyQuery(req, ["since"], segs, 2);
            const since = sinceOf(req.query.get("since"), now());
            const inv = await core.discover(deps.discoverOpts, deps.env);
            return ok(command, await core.readUsage(deps.env, { ...(since ? { since } : {}), cache: true, inv }));
          }
          case "runs": {
            command = "skills restore";
            onlyQuery(req, [], segs, 2);
            return ok(command, await core.listRuns(deps.env));
          }
          default:
            throw notFound("no such route");
        }
      }

      if (method === "POST") {
        if (route === "plan") {
          onlyQuery(req, [], segs, 2);
          const body = objectBody(req.body, ["action", "entry", "runId", "to", "in", "via", "replace", "allowTracked"]);
          const action = body["action"];
          if (typeof action !== "string" || !ACTIONS.includes(action as PlanAction)) throw bad(`action must be one of ${ACTIONS.join(", ")}`);
          command = `skills ${action}`;
          const plan = await makePlan(core, action as PlanAction, body);
          store.add(plan, deps.token, now());
          const doc: WriteDoc = { dryRun: true, plan };
          return ok(command, doc);
        }
        if (route === "apply") {
          onlyQuery(req, [], segs, 2);
          const body = objectBody(req.body, ["planId", "fingerprint"]);
          const planId = body["planId"];
          const fingerprint = body["fingerprint"];
          if (typeof planId !== "string" || !PLAN_ID_RE.test(planId)) throw bad("planId is required");
          if (typeof fingerprint !== "string" || fingerprint.length === 0 || fingerprint.length > 256) throw bad("fingerprint is required");
          const plan = store.take(planId, deps.token, now());
          if (!plan) throw new HttpError(404, UI_CODES.planUnknown, "unknown or expired plan; plan again");
          command = `skills ${plan.action}`;
          if (plan.fingerprint !== fingerprint) {
            return { status: 409, body: errDoc(command, "E-SKILL-PLAN-STALE", "the plan does not match its fingerprint", "plan again") };
          }
          if (plan.blocked) {
            const doc: WriteDoc = { dryRun: false, plan };
            const first = plan.diagnostics.find((d) => d.severity === "error");
            return { status: 422, body: errDoc(command, first?.code ?? "E-SKILL-BLOCKED", first?.message ?? "the plan is blocked", undefined, doc) };
          }
          // As the CLI: a checked plan without steps (e.g. the override already has the wanted value) writes nothing.
          if (plan.steps.length === 0) return ok(command, { dryRun: false, plan } satisfies WriteDoc);
          const result = await store.enqueue(() => core.applyPlan(plan, deps.env));
          const doc: WriteDoc = { dryRun: false, plan, result };
          if (!result.ok) {
            const code = result.failed?.code ?? "E-SKILL-JOURNAL";
            return { status: statusOf(code), body: errDoc(command, code, result.failed?.message ?? "the write failed", undefined, doc) };
          }
          return ok(command, doc);
        }
        throw notFound("no such route");
      }
      throw new HttpError(405, "E-UI-METHOD", "method not allowed");
    } catch (err) {
      return failure(command, err);
    }
  };

  async function view(core: UiCore, req: ApiRequest): Promise<{ inv: Inventory; res: ResolveResult }> {
    const inv = await core.discover(deps.discoverOpts, deps.env);
    const cwd = repoRoot(inv, req.query.get("repo")) ?? deps.discoverOpts.cwd;
    return { inv, res: core.resolve(inv, cwd) };
  }

  async function makePlan(core: UiCore, action: PlanAction, body: Record<string, unknown>): Promise<SkillPlan> {
    const replace = optBool(body, "replace");
    const allowTracked = optBool(body, "allowTracked");
    const ctx: PlanContext = { env: deps.env, runId: core.newRunId(), replace };
    let plan: SkillPlan;
    let inv: Inventory;
    if (action === "restore") {
      for (const k of ["entry", "to", "in", "via"]) if (body[k] !== undefined) throw bad(`restore takes no ${k}`);
      const runId = body["runId"];
      if (typeof runId !== "string" || !RUN_ID_RE.test(runId)) throw bad("runId must be a run id from /api/runs");
      const journal = await core.readJournal(deps.env, runId);
      inv = await core.discover(deps.discoverOpts, deps.env);
      plan = core.planRestore(journal, ctx);
    } else {
      if (body["runId"] !== undefined) throw bad(`${action} takes no runId`);
      const id = body["entry"];
      if (typeof id !== "string" || !ID_RE.test(id)) throw bad("entry must be a 12-hex entry id");
      inv = await core.discover(deps.discoverOpts, deps.env);
      const entry = entryOf(inv, id);
      if (action === "move" || action === "copy") {
        for (const k of ["in", "via"]) if (body[k] !== undefined) throw bad(`${action} takes no ${k}`);
        const to = targetOf(inv, body["to"]);
        plan = action === "move" ? core.planMove(inv, id, to, ctx) : core.planCopy(inv, id, to, ctx);
      } else {
        if (body["to"] !== undefined) throw bad(`${action} takes no to`);
        // Optional, with the CLI's default: project for a repo skill, else personal.
        const where = body["in"] ?? defaultIn(entry);
        if (where !== "personal" && where !== "project") throw bad("in must be personal or project");
        if (action === "disable") {
          const via = body["via"] ?? "override";
          if (via !== "override" && via !== "archive") throw bad("via must be override or archive");
          plan = core.planDisable(inv, id, { in: where, via }, ctx);
        } else {
          if (body["via"] !== undefined) throw bad("enable takes no via");
          plan = core.planEnable(inv, id, { in: where }, ctx);
        }
      }
    }
    if (typeof plan.id !== "string" || !PLAN_ID_RE.test(plan.id)) throw new HttpError(500, UI_CODES.internal, "the plan has no usable id");
    // Exactly what the CLI does before showing or applying a plan (src/cli/skills/write-common.ts `finishWrite`).
    const cwds = deps.cwds ?? [toNative(deps.discoverOpts.cwd, deps.env.platform)];
    return core.checkPlan(plan, inv, deps.env, { cwds, allowTracked });
  }
}

function ok(command: string, data: unknown): ApiResponse {
  return { status: 200, body: okDoc(command, data) };
}

function failure(command: string, err: unknown): ApiResponse {
  if (err instanceof HttpError) return { status: err.status, body: errDoc(command, err.code, err.message) };
  if (isSkillsError(err)) return { status: statusOf(err.code), body: errDoc(command, err.code, err.message, err.hint) };
  // Never echo an unexpected message: it may carry paths or file content.
  return { status: 500, body: errDoc(command, UI_CODES.internal, "internal error; see the terminal running `rulecast ui`") };
}

/** Rejects extra path segments and any query parameter outside `allowed`. */
function onlyQuery(req: ApiRequest, allowed: string[], segs: string[], length: number): void {
  if (segs.length !== length) throw notFound("no such route");
  for (const key of new Set(req.query.keys())) {
    if (!allowed.includes(key)) throw bad(`unknown parameter ${JSON.stringify(key.slice(0, 40))}`);
    if (req.query.getAll(key).length > 1) throw bad(`parameter ${key} given twice`);
  }
}

function objectBody(body: unknown, allowed: string[]): Record<string, unknown> {
  if (body === null || typeof body !== "object" || Array.isArray(body)) throw bad("the body must be a JSON object");
  const rec = body as Record<string, unknown>;
  for (const key of Object.keys(rec)) if (!allowed.includes(key)) throw bad(`unknown field ${JSON.stringify(key.slice(0, 40))}`);
  return rec;
}

function optBool(body: Record<string, unknown>, key: string): boolean {
  const v = body[key];
  if (v === undefined) return false;
  if (typeof v !== "boolean") throw bad(`${key} must be true or false`);
  return v;
}

function entryOf(inv: Inventory, id: string): SkillEntry {
  const entry = inv.entries.find((e) => e.id === id);
  if (!entry) throw new HttpError(404, "E-SKILL-NOT-FOUND", "no skill with this id in the inventory");
  return entry;
}

/** Keep the folder's resolved copies and any diagnostics not owned by another repo. */
function folderInventory(inv: Inventory, res: ResolveResult): Inventory {
  const ids = new Set(res.skills.flatMap((skill) => [skill.winner, ...skill.shadowed]));
  const entries = inv.entries.filter((entry) => ids.has(entry.id));
  const diagnostics = inv.diagnostics.filter((d) => {
    // The personal scope belongs to every view, also when the home folder is itself a known repo (dotfiles, `--root ~`).
    if (d.path && isAncestorOrEqual(inv.claudeHome, d.path)) return true;
    const owner = d.path && repoOfCwd(inv, d.path);
    return !owner || owner === res.repo;
  });
  return { ...inv, entries, diagnostics };
}

/** Root of the repo with id `id`; undefined when no id is given. */
function repoRoot(inv: Inventory, id: string | null): PosixPath | undefined {
  if (id === null) return undefined;
  if (!ID_RE.test(id)) throw bad("repo must be a 12-hex repo id from /api/repos");
  const repo = inv.repos.find((r) => r.id === id);
  if (!repo) throw notFound("no repo with this id");
  return repo.root;
}

function targetOf(inv: Inventory, to: unknown): SkillTarget {
  if (to === null || typeof to !== "object" || Array.isArray(to)) throw bad('to must be {"scope":"personal"} or {"scope":"project","repo":<id>}');
  const rec = to as Record<string, unknown>;
  if (rec["scope"] === "personal" && Object.keys(rec).length === 1) return { scope: "personal" };
  if (rec["scope"] === "project" && Object.keys(rec).length === 2 && typeof rec["repo"] === "string") {
    return { scope: "project", repo: repoRoot(inv, rec["repo"]) as PosixPath };
  }
  throw bad('to must be {"scope":"personal"} or {"scope":"project","repo":<id>}');
}

/** Id of the repo the UI was started in: the deepest repo root containing `cwd`, else null. */
function currentRepo(inv: Inventory, cwd: PosixPath): string | null {
  const c = fold(cwd);
  let best: { id: string; len: number } | null = null;
  for (const r of inv.repos) {
    const root = fold(r.root).replace(/\/+$/, "");
    if ((c === root || c.startsWith(`${root}/`)) && (!best || root.length > best.len)) best = { id: r.id, len: root.length };
  }
  return best?.id ?? null;
}

function contextOf(v: string | null): number {
  if (v === null) return DEFAULT_CONTEXT_TOKENS;
  if (!/^\d{1,9}$/.test(v) || Number(v) <= 0) throw bad("context must be a positive integer number of tokens");
  return Number(v);
}

/** `YYYY-MM-DD` (local midnight, as the CLI) or `<N>d` (N days before now). */
export function sinceOf(v: string | null, nowMs: number): Date | undefined {
  if (v === null || v === "") return undefined;
  const days = /^(\d{1,5})d$/.exec(v);
  if (days) return new Date(nowMs - Number(days[1]) * 86_400_000);
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (date) {
    const d = new Date(Number(date[1]), Number(date[2]) - 1, Number(date[3]));
    if (!Number.isNaN(d.getTime()) && d.getMonth() === Number(date[2]) - 1) return d;
  }
  throw bad("since must be YYYY-MM-DD or a number of days such as 30d");
}
