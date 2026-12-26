// S12: the pure UI API over a fake core (plans, ids, parameter validation).
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { SkillsError } from "../../src/skills/errors.js";
import { doctor } from "../../src/skills/doctor.js";
import { resolve } from "../../src/skills/resolve.js";
import { listDoc } from "../../src/skills/views.js";
import { toNative } from "../../src/skills/paths.js";
import { SKILLS_SCHEMA } from "../../src/skills/model.js";
import type { DiscoverOptions, Inventory, PlanAction, RepoRef, SkillPlan, SkillsEnv } from "../../src/skills/model.js";
import { createApi, MAX_PLANS, PLAN_TTL_MS, PlanStore, sinceOf, SKILL_MD_MAX_BYTES } from "../../src/ui/api.js";
import type { ApiRequest, ApiResponse, UiCore } from "../../src/ui/api.js";
import { makeEntry, makeInventory } from "../helpers/skills.js";

const ENV = { claudeHome: "/tmp/home/.claude" } as unknown as SkillsEnv;
const OPTS: DiscoverOptions = { cwd: "/tmp/work/acme-web/src", roots: [], plugins: [] };
const REPOS: RepoRef[] = [
  { id: "aaaaaaaaaaaa", root: "/tmp/work/acme-web", via: "cwd", isGit: true },
  { id: "bbbbbbbbbbbb", root: "/tmp/work/todo-api", via: "config", isGit: true },
] as RepoRef[];
const RUN = "20260101T120000123-a1b2c3";

interface Fake {
  core: UiCore;
  calls: string[];
  writes: number;
  maxParallel: number;
  stale: boolean;
  blocked: boolean;
  tracked: boolean;
  /** The options the last checkPlan call received. */
  checked: { cwds: string[]; allowTracked: boolean } | undefined;
  /** The `in` of the last disable/enable plan. */
  lastIn: string | undefined;
}

function fakeCore(inv: Inventory): Fake {
  const f: Fake = { core: undefined as unknown as UiCore, calls: [], writes: 0, maxParallel: 0, stale: false, blocked: false, tracked: false, checked: undefined, lastIn: undefined };
  let running = 0;
  const plan = (action: PlanAction, entry: string, runId: string): SkillPlan => {
    f.calls.push(`plan:${action}`);
    const diagnostics = [];
    if (f.blocked) diagnostics.push({ code: "E-SKILL-EXISTS", severity: "error" as const, message: "target exists" });
    return {
      schema: SKILLS_SCHEMA,
      id: randomBytes(8).toString("hex"),
      action,
      runId,
      entries: entry ? [entry] : [],
      steps: [{ op: "verify", path: "/tmp/home/.claude/skills/deploy", hash: `sha256:${"3".repeat(64)}` }],
      preconditions: [],
      blocked: diagnostics.length > 0,
      fingerprint: `sha256:${"1".repeat(64)}`,
      diagnostics,
    };
  };
  f.core = {
    discover: async () => (f.calls.push("discover"), inv),
    resolve: (_inv, cwd) => (f.calls.push(`resolve:${cwd}`), { cwd, skills: [], diagnostics: [] }),
    listDoc: (i, res) => ({ claudeHome: i.claudeHome, cwd: res.cwd, repos: i.repos, skills: [], diagnostics: [] }),
    showDoc: (i, res, id) => {
      const winner = i.entries.find((e) => e.id === id)!;
      return { cwd: res.cwd, name: winner.name, winner, shadowed: [], override: "on", visibility: "listed" };
    },
    doctor: () => ({ findings: [], counts: { error: 0, warning: 0, info: 0 } }),
    cost: (_i, _r, contextTokens) => ({
      contextTokens,
      budgetChars: 8000,
      budgetSource: "default",
      budgetEstimated: true,
      maxDescChars: 1536,
      usedChars: 0,
      usedTokens: 0,
      overBudget: false,
      lines: [],
    }),
    readBudget: async () => ({ fraction: 0.01, maxDescChars: 1536, budgetSource: "default" }),
    readUsage: async (_env, o) => (f.calls.push(`usage:${o.since ? "since" : "all"}`), { experimental: true, filesRead: 0, linesRead: 0, linesSkipped: 0, unknown: 0, rows: [], unused: [] }),
    listRuns: async () => ({ runs: [] }),
    readJournal: async (_env, runId) => {
      if (runId !== RUN) throw new SkillsError("E-RESTORE-UNKNOWN-RUN", "no such run");
      return { schema: SKILLS_SCHEMA, runId, action: "move", state: "done", startedAt: "2026-01-01T12:00:00.000Z", plan: plan("move", "", runId), done: 1 };
    },
    planMove: (_i, e, _to, ctx) => plan("move", e, ctx.runId),
    planCopy: (_i, e, _to, ctx) => plan("copy", e, ctx.runId),
    planDisable: (_i, e, how, ctx) => ((f.lastIn = how.in), plan("disable", e, ctx.runId)),
    planEnable: (_i, e, how, ctx) => ((f.lastIn = how.in), plan("enable", e, ctx.runId)),
    planRestore: (_j, ctx) => plan("restore", "", ctx.runId),
    // Like the real checkPlan: git-tracked targets block, or warn with allowTracked.
    checkPlan: async (p, _i, _e, o) => {
      f.calls.push("check");
      f.checked = { cwds: o.cwds, allowTracked: o.allowTracked };
      if (f.tracked) {
        p.diagnostics.push(
          o.allowTracked
            ? { code: "W-SKILL-TRACKED", severity: "warning", message: "tracked by git" }
            : { code: "E-SKILL-TRACKED", severity: "error", message: "tracked by git" },
        );
      }
      p.blocked = p.diagnostics.some((d) => d.severity === "error");
      return p;
    },
    applyPlan: async (p) => {
      f.writes++;
      running++;
      f.maxParallel = Math.max(f.maxParallel, running);
      await new Promise((r) => setImmediate(r));
      running--;
      if (f.stale) throw new SkillsError("E-SKILL-PLAN-STALE", "the source changed since planning");
      return { schema: SKILLS_SCHEMA, planId: p.id, runId: p.runId, ok: true, done: p.steps.length, journal: "/tmp/state/j.json", diagnostics: [] };
    },
    readSkillMd: async (entry, max) => (f.calls.push(`md:${entry.id}:${max}`), "---\nname: deploy\n---\n"),
    newRunId: () => RUN,
  };
  return f;
}

function setup(opts: { token?: string; plans?: PlanStore; now?: () => number } = {}) {
  const deploy = makeEntry({ name: "deploy" });
  const command = makeEntry({ name: "lint", kind: "command", dir: "/tmp/home/.claude/commands/lint.md" });
  const inv = makeInventory([deploy, command], [], { repos: REPOS });
  const fake = fakeCore(inv);
  const api = createApi({ env: ENV, discoverOpts: OPTS, token: opts.token ?? "t1", core: fake.core, ...(opts.now ? { now: opts.now } : {}), ...(opts.plans ? { plans: opts.plans } : {}) });
  const call = (method: string, target: string, body?: unknown): Promise<ApiResponse> => {
    const u = new URL(target, "http://127.0.0.1:1");
    const req: ApiRequest = { method, path: u.pathname, query: u.searchParams, ...(body !== undefined ? { body } : {}) };
    return api(req);
  };
  return { api, call, fake, inv, deploy, command };
}

type Doc = { ok: boolean; command: string; data?: Record<string, unknown>; error?: { code: string; message: string; data?: unknown } };
const doc = (r: ApiResponse) => r.body as unknown as Doc;
const planOf = (r: ApiResponse) => (doc(r).data as { plan: SkillPlan }).plan;

describe("S12 API routes", () => {
  it("keeps global and selected repo diagnostics in Skills and Doctor", async () => {
    const paths = [REPOS[0]!.root, REPOS[1]!.root + "/.claude/skills", ENV.claudeHome + "/skills"];
    const diagnostics = paths.map((path) => ({ code: "W-SCAN-TRUNCATED", severity: "warning" as const, path, message: "partial" }));
    const inv = makeInventory([], [], { repos: REPOS, diagnostics });
    const core = { ...fakeCore(inv).core, resolve, listDoc, doctor };
    const api = createApi({ env: ENV, discoverOpts: OPTS, token: "t1", core });
    for (const [index, repo] of REPOS.entries()) {
      const query = new URLSearchParams({ repo: repo.id });
      for (const [path, field] of [["/api/inventory", "diagnostics"], ["/api/doctor", "findings"]] as const) {
        const response = await api({ method: "GET", path, query });
        assert.deepEqual(doc(response).data?.[field], [diagnostics[index], diagnostics[2]]);
      }
    }
    assert.equal(inv.diagnostics.length, 3);
  });

  it("keeps personal diagnostics when the home folder is itself a known repository", async () => {
    const home = ENV.claudeHome.slice(0, ENV.claudeHome.lastIndexOf("/"));
    const repos: RepoRef[] = [...REPOS, { id: "0123456789ab", root: home, via: "root-scan", isGit: true }];
    const at = (path: string) => ({ code: "W-SCAN-TRUNCATED", severity: "warning" as const, path, message: "partial" });
    const personal = at(`${ENV.claudeHome}/skills`);
    const inv = makeInventory([], [], { claudeHome: ENV.claudeHome, repos, diagnostics: [personal, at(`${home}/notes`)] });
    const core = { ...fakeCore(inv).core, resolve, listDoc, doctor };
    const api = createApi({ env: ENV, discoverOpts: OPTS, token: "t1", core });
    const response = await api({ method: "GET", path: "/api/doctor", query: new URLSearchParams({ repo: REPOS[0]!.id }) });
    assert.deepEqual(doc(response).data?.["findings"], [personal]);
  });

  it("limits inventory to the selected repository while keeping personal and shadowed skills", async () => {
    const personal = makeEntry({ name: "deploy" });
    const projects = REPOS.map(({ root }) => makeEntry({
      name: "deploy", scope: "project", repo: root, root: `${root}/.claude/skills`,
    }));
    const inv = makeInventory([personal, ...projects], [], { repos: REPOS });
    const core = { ...fakeCore(inv).core, resolve, listDoc };
    const api = createApi({ env: ENV, discoverOpts: OPTS, token: "t1", core });
    for (const [index, repo] of REPOS.entries()) {
      const query = new URLSearchParams({ repo: repo.id });
      const response = await api({ method: "GET", path: "/api/inventory", query });
      const skills = doc(response).data?.["skills"] as ReturnType<typeof listDoc>["skills"];
      assert.deepEqual(skills.map((s) => s.id), [personal.id, projects[index]!.id]);
      assert.equal(skills[1]!.shadowedBy, personal.id);
    }
    assert.equal(listDoc(inv, resolve(inv, OPTS.cwd)).skills.length, 3);
  });

  it("serves the read routes with envelopes", async () => {
    const s = setup();
    const repos = await s.call("GET", "/api/repos");
    assert.equal(repos.status, 200);
    assert.equal(doc(repos).data?.["current"], "aaaaaaaaaaaa");

    const inv = await s.call("GET", "/api/inventory?repo=bbbbbbbbbbbb");
    assert.equal(inv.status, 200);
    assert.equal(doc(inv).command, "skills list");
    assert.ok(s.fake.calls.includes("resolve:/tmp/work/todo-api"));

    const show = await s.call("GET", `/api/skills/${s.deploy.id}`);
    assert.equal(show.status, 200);
    assert.equal(doc(show).command, "skills show");

    const md = await s.call("GET", `/api/skills/${s.deploy.id}/skill-md`);
    assert.equal(md.status, 200);
    assert.equal(typeof md.body, "string");
    assert.ok(s.fake.calls.includes(`md:${s.deploy.id}:${SKILL_MD_MAX_BYTES}`));

    const cmdMd = await s.call("GET", `/api/skills/${s.command.id}/skill-md`);
    assert.equal(cmdMd.status, 404, "a command file is not a SKILL.md");

    assert.equal((await s.call("GET", "/api/doctor")).status, 200);
    const cost = await s.call("GET", "/api/cost?context=100000");
    assert.equal((doc(cost).data as { contextTokens: number }).contextTokens, 100000);
    assert.equal((await s.call("GET", "/api/usage?since=7d")).status, 200);
    assert.ok(s.fake.calls.includes("usage:since"));
    assert.equal((await s.call("GET", "/api/runs")).status, 200);
    assert.equal((await s.call("GET", "/api/nope")).status, 404);
    assert.equal((await s.call("DELETE", "/api/runs")).status, 405);
  });

  it("parses since like the CLI", () => {
    const now = Date.UTC(2026, 0, 31, 12);
    assert.equal(sinceOf("2d", now)?.getTime(), now - 2 * 86_400_000);
    assert.equal(sinceOf("2026-01-02", now)?.getDate(), 2);
    assert.equal(sinceOf(null, now), undefined);
    assert.throws(() => sinceOf("2026-02-30", now));
    assert.throws(() => sinceOf("yesterday", now));
  });

  it("every plan goes through checkPlan; allowTracked is passed on", async () => {
    const s = setup();
    s.fake.tracked = true;
    const blocked = await s.call("POST", "/api/plan", { action: "move", entry: s.deploy.id, to: { scope: "personal" } });
    assert.equal(planOf(blocked).blocked, true);
    assert.equal(planOf(blocked).diagnostics[0]?.code, "E-SKILL-TRACKED");
    assert.deepEqual(s.fake.checked, { cwds: [toNative(OPTS.cwd, ENV.platform)], allowTracked: false });
    const allowed = await s.call("POST", "/api/plan", { action: "move", entry: s.deploy.id, to: { scope: "personal" }, allowTracked: true });
    assert.equal(planOf(allowed).blocked, false);
    assert.equal(planOf(allowed).diagnostics[0]?.code, "W-SKILL-TRACKED");
    assert.equal(s.fake.checked?.allowTracked, true);
    s.fake.checked = undefined;
    assert.equal((await s.call("POST", "/api/plan", { action: "restore", runId: RUN })).status, 200);
    assert.ok(s.fake.checked, "restore plans are checked too");
  });

  it("in is optional for disable/enable and defaults like the CLI", async () => {
    const s = setup();
    assert.equal((await s.call("POST", "/api/plan", { action: "disable", entry: s.deploy.id })).status, 200);
    assert.equal(s.fake.lastIn, s.deploy.repo ? "project" : "personal");
    assert.equal((await s.call("POST", "/api/plan", { action: "enable", entry: s.deploy.id, in: "project" })).status, 200);
    assert.equal(s.fake.lastIn, "project");
  });

  it("a plan with no steps applies as nothing to do", async () => {
    const s = setup();
    const p = planOf(await s.call("POST", "/api/plan", { action: "move", entry: s.deploy.id, to: { scope: "personal" } }));
    p.steps.length = 0; // the store holds the same object
    const r = await s.call("POST", "/api/apply", { planId: p.id, fingerprint: p.fingerprint });
    assert.equal(r.status, 200);
    assert.equal(s.fake.writes, 0);
  });
});

describe("S12 plans", () => {
  it("T-SKL-29 a plan is single use", async () => {
    const s = setup();
    const r = await s.call("POST", "/api/plan", { action: "copy", entry: s.deploy.id, to: { scope: "project", repo: "aaaaaaaaaaaa" } });
    assert.equal(r.status, 200);
    assert.equal((doc(r).data as { dryRun: boolean }).dryRun, true);
    assert.equal(s.fake.writes, 0, "planning writes nothing");
    const p = planOf(r);
    const first = await s.call("POST", "/api/apply", { planId: p.id, fingerprint: p.fingerprint });
    assert.equal(first.status, 200);
    assert.equal((doc(first).data as { dryRun: boolean }).dryRun, false);
    const again = await s.call("POST", "/api/apply", { planId: p.id, fingerprint: p.fingerprint });
    assert.equal(again.status, 404);
    assert.equal(doc(again).error?.code, "E-UI-PLAN-UNKNOWN");
    assert.equal(s.fake.writes, 1);
  });

  it("T-SKL-29 a plan expires after 5 minutes", async () => {
    let t = 1_000_000;
    const s = setup({ now: () => t });
    const p = planOf(await s.call("POST", "/api/plan", { action: "disable", entry: s.deploy.id, in: "personal" }));
    t += PLAN_TTL_MS;
    const r = await s.call("POST", "/api/apply", { planId: p.id, fingerprint: p.fingerprint });
    assert.equal(r.status, 404);
    assert.equal(s.fake.writes, 0);
  });

  it("T-SKL-29 a plan of another session is unknown", async () => {
    const plans = new PlanStore();
    const a = setup({ token: "session-a", plans });
    const b = setup({ token: "session-b", plans });
    const p = planOf(await a.call("POST", "/api/plan", { action: "enable", entry: a.deploy.id, in: "project" }));
    const foreign = await b.call("POST", "/api/apply", { planId: p.id, fingerprint: p.fingerprint });
    assert.equal(foreign.status, 404);
    assert.equal(b.fake.writes, 0);
    assert.equal((await a.call("POST", "/api/apply", { planId: p.id, fingerprint: p.fingerprint })).status, 200);
  });

  it("T-SKL-29 at most 20 plans are held; the 21st drops the oldest", async () => {
    const s = setup();
    const made: SkillPlan[] = [];
    for (let i = 0; i < MAX_PLANS + 1; i++) made.push(planOf(await s.call("POST", "/api/plan", { action: "move", entry: s.deploy.id, to: { scope: "personal" } })));
    const oldest = made[0]!;
    const newest = made[MAX_PLANS]!;
    assert.equal((await s.call("POST", "/api/apply", { planId: oldest.id, fingerprint: oldest.fingerprint })).status, 404);
    assert.equal((await s.call("POST", "/api/apply", { planId: newest.id, fingerprint: newest.fingerprint })).status, 200);
  });

  it("T-SKL-29 stale plans give 409 E-SKILL-PLAN-STALE", async () => {
    const s = setup();
    const p1 = planOf(await s.call("POST", "/api/plan", { action: "move", entry: s.deploy.id, to: { scope: "personal" } }));
    const wrong = await s.call("POST", "/api/apply", { planId: p1.id, fingerprint: `sha256:${"2".repeat(64)}` });
    assert.equal(wrong.status, 409);
    assert.equal(doc(wrong).error?.code, "E-SKILL-PLAN-STALE");
    assert.equal((await s.call("POST", "/api/apply", { planId: p1.id, fingerprint: p1.fingerprint })).status, 404, "a refused plan is gone");

    s.fake.stale = true;
    const p2 = planOf(await s.call("POST", "/api/plan", { action: "move", entry: s.deploy.id, to: { scope: "personal" } }));
    const changed = await s.call("POST", "/api/apply", { planId: p2.id, fingerprint: p2.fingerprint });
    assert.equal(changed.status, 409);
    assert.equal(doc(changed).error?.code, "E-SKILL-PLAN-STALE");
  });

  it("T-SKL-29 a blocked plan is refused with 422", async () => {
    const s = setup();
    s.fake.blocked = true;
    const p = planOf(await s.call("POST", "/api/plan", { action: "copy", entry: s.deploy.id, to: { scope: "personal" } }));
    assert.equal(p.blocked, true);
    const r = await s.call("POST", "/api/apply", { planId: p.id, fingerprint: p.fingerprint });
    assert.equal(r.status, 422);
    assert.equal(doc(r).error?.code, "E-SKILL-EXISTS");
    assert.equal(s.fake.writes, 0);
  });

  it("T-SKL-29 writes are applied one at a time", async () => {
    const s = setup();
    const ps: SkillPlan[] = [];
    for (let i = 0; i < 4; i++) ps.push(planOf(await s.call("POST", "/api/plan", { action: "move", entry: s.deploy.id, to: { scope: "personal" } })));
    const rs = await Promise.all(ps.map((p) => s.call("POST", "/api/apply", { planId: p.id, fingerprint: p.fingerprint })));
    assert.deepEqual(rs.map((r) => r.status), [200, 200, 200, 200]);
    assert.equal(s.fake.maxParallel, 1);
  });

  it("restore plans address runs by run id only", async () => {
    const s = setup();
    assert.equal((await s.call("POST", "/api/plan", { action: "restore", runId: RUN })).status, 200);
    assert.equal((await s.call("POST", "/api/plan", { action: "restore", runId: "20260101T120000123-ffffff" })).status, 404);
  });
});

describe("S12 parameter fuzz", () => {
  const HOSTILE = [
    "../",
    "..",
    "../../etc/passwd",
    "..\\..\\Windows",
    "/etc/passwd",
    "/tmp/home/.claude/settings.json",
    "C:\\Windows\\System32",
    "C:/Users",
    "c:",
    "\\\\server\\share\\x",
    "//server/share",
    "%2e%2e%2f",
    "aaaaaaaaaaaa/../bbbbbbbbbbbb",
    "aaaaaaaaaaa\u0000",
    "~/.claude",
  ];

  it("T-SKL-38 path-like values in every parameter give 400/404 and reach no core write", async () => {
    const s = setup();
    const id = s.deploy.id;
    const expectRefused = async (r: Promise<ApiResponse>, label: string) => {
      const res = await r;
      assert.ok(res.status === 400 || res.status === 404, `${label}: ${res.status}`);
      assert.equal(doc(res).ok, false, label);
    };
    for (const v of HOSTILE) {
      const e = encodeURIComponent(v);
      await expectRefused(s.call("GET", `/api/inventory?repo=${e}`), `inventory repo ${v}`);
      await expectRefused(s.call("GET", `/api/doctor?repo=${e}`), `doctor repo ${v}`);
      await expectRefused(s.call("GET", `/api/cost?repo=${e}`), `cost repo ${v}`);
      await expectRefused(s.call("GET", `/api/cost?context=${e}`), `cost context ${v}`);
      await expectRefused(s.call("GET", `/api/usage?since=${e}`), `usage since ${v}`);
      await expectRefused(s.call("GET", `/api/skills/${id}?repo=${e}`), `show repo ${v}`);
      await expectRefused(s.call("GET", `/api/skills/${e}`), `show id ${v}`);
      await expectRefused(s.call("GET", `/api/skills/${e}/skill-md`), `skill-md id ${v}`);
      await expectRefused(s.call("GET", `/api/runs?path=${e}`), `runs extra ${v}`);
      await expectRefused(s.call("POST", "/api/plan", { action: "move", entry: v, to: { scope: "personal" } }), `plan entry ${v}`);
      await expectRefused(s.call("POST", "/api/plan", { action: "move", entry: id, to: { scope: "project", repo: v } }), `plan to.repo ${v}`);
      await expectRefused(s.call("POST", "/api/plan", { action: "move", entry: id, to: { scope: "personal", path: v } }), `plan to.path ${v}`);
      await expectRefused(s.call("POST", "/api/plan", { action: "move", entry: id, to: v }), `plan to ${v}`);
      await expectRefused(s.call("POST", "/api/plan", { action: "disable", entry: id, in: v }), `plan in ${v}`);
      await expectRefused(s.call("POST", "/api/plan", { action: "disable", entry: id, in: "personal", via: v }), `plan via ${v}`);
      await expectRefused(s.call("POST", "/api/plan", { action: v, entry: id }), `plan action ${v}`);
      await expectRefused(s.call("POST", "/api/plan", { action: "restore", runId: v }), `plan runId ${v}`);
      await expectRefused(s.call("POST", "/api/plan", { action: "move", entry: id, to: { scope: "personal" }, dir: v }), `plan extra ${v}`);
      await expectRefused(s.call("POST", "/api/apply", { planId: v, fingerprint: "x" }), `apply planId ${v}`);
      await expectRefused(s.call("POST", "/api/apply", { planId: "abc", fingerprint: v }), `apply fingerprint ${v}`);
    }
    assert.equal(s.fake.writes, 0);
    assert.ok(!s.fake.calls.some((c) => c.startsWith("md:")), "no SKILL.md was read");
  });
});
