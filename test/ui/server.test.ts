// S12: the local UI server over HTTP (in-process, port 0, fake core, injected clock).
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import type { IncomingHttpHeaders } from "node:http";
import { createServer as createNetServer } from "node:net";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import { parseCommandLine } from "../../src/cli/options.js";
import type { Run } from "../../src/cli/run-context.js";
import { runUiWith } from "../../src/cli/ui.js";
import { isSkillsError } from "../../src/skills/errors.js";
import { SKILLS_SCHEMA } from "../../src/skills/model.js";
import type { DiscoverOptions, Inventory, PlanAction, SkillEntry, SkillPlan } from "../../src/skills/model.js";
import { SKILL_MD_MAX_BYTES } from "../../src/ui/api.js";
import type { UiCore } from "../../src/ui/api.js";
import { readSkillMd, SECURITY_HEADERS, startUiServer } from "../../src/ui/server.js";
import type { StopReason, UiServer } from "../../src/ui/server.js";
import { itest, makeEntry, makeInventory, posixOf, skillMd, tmpSkillsEnv } from "../helpers/skills.js";
import type { TmpSkillsEnv } from "../helpers/skills.js";

const SECRET_SETTINGS = "SENTINEL-SETTINGS-7f3a";
const SECRET_TRANSCRIPT = "SENTINEL-TRANSCRIPT-91bc";
const SECRET_HELPER = "SENTINEL-HELPER-4d2e";
const STATIC_DIR = new URL("../../src/ui/static/", import.meta.url);

interface Res {
  status: number;
  headers: IncomingHttpHeaders;
  text: string;
  json: { ok: boolean; command?: string; data?: Record<string, unknown>; error?: { code: string } } | undefined;
}

interface ReqOpts {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  /** Omit the Host header entirely. */
  noHost?: boolean;
  /** Send the body chunked (no Content-Length). */
  chunked?: boolean;
}

function http(port: number, path: string, o: ReqOpts = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...(o.noHost ? {} : { host: `127.0.0.1:${port}` }), ...o.headers };
    if (o.body !== undefined && !o.chunked) headers["content-length"] = String(Buffer.byteLength(o.body));
    const req = request({ host: "127.0.0.1", port, path, method: o.method ?? "GET", headers, setHost: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json: Res["json"];
        try {
          json = JSON.parse(text) as Res["json"];
        } catch {
          json = undefined;
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
      });
    });
    req.on("error", reject);
    if (o.body !== undefined) req.write(o.body);
    req.end();
  });
}

/** A client bound to one server: same-origin headers by default. */
function client(server: UiServer) {
  const origin = `http://127.0.0.1:${server.port}`;
  let token = "";
  const c = {
    origin,
    get token() {
      return token;
    },
    raw: (path: string, o: ReqOpts = {}) => http(server.port, path, o),
    get: (path: string, headers: Record<string, string> = {}) => http(server.port, path, { headers: { "x-rulecast-token": token, ...headers } }),
    post: (path: string, body: unknown, headers: Record<string, string> = {}) =>
      http(server.port, path, {
        method: "POST",
        headers: { origin, "content-type": "application/json", "x-rulecast-token": token, ...headers },
        body: JSON.stringify(body),
      }),
    session: async (code = server.url.split("#")[1] as string) => {
      const r = await http(server.port, "/api/session", { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ code }) });
      if (r.status === 200) token = (r.json?.data as { token: string }).token;
      return r;
    },
  };
  return c;
}

/** Fixture: a fake Claude home with a skill, settings and a transcript, all under a temp dir. */
async function fixture(t: TmpSkillsEnv) {
  const skillsDir = join(t.claudeHome, "skills");
  await mkdir(join(skillsDir, "deploy"), { recursive: true });
  await writeFile(join(skillsDir, "deploy", "SKILL.md"), skillMd("deploy", "Deploys acme-web. <img src=x onerror=alert(1)>"));
  await writeFile(join(skillsDir, "deploy", "helper.txt"), SECRET_HELPER);
  await mkdir(join(skillsDir, "big"), { recursive: true });
  await writeFile(join(skillsDir, "big", "SKILL.md"), skillMd("big", "Large.", "x".repeat(SKILL_MD_MAX_BYTES + 50_000)));
  await mkdir(join(skillsDir, "nomd"), { recursive: true });
  await writeFile(join(skillsDir, "nomd", "README.md"), SECRET_HELPER);
  await writeFile(join(t.claudeHome, "settings.json"), JSON.stringify({ note: SECRET_SETTINGS }));
  await mkdir(join(t.claudeHome, "projects", "acme-web"), { recursive: true });
  await writeFile(join(t.claudeHome, "projects", "acme-web", "s1.jsonl"), `{"text":"${SECRET_TRANSCRIPT}"}\n`);
  const root = posixOf(skillsDir);
  const entries: SkillEntry[] = [
    makeEntry({ name: "deploy", root, dir: `${root}/deploy`, description: "Deploys acme-web. <img src=x onerror=alert(1)>" }),
    makeEntry({ name: "big", root, dir: `${root}/big` }),
    makeEntry({ name: "nomd", root, dir: `${root}/nomd` }),
    // An entry whose folder is the Claude home itself: only `<dir>/SKILL.md` may ever be read.
    makeEntry({ name: "home", root, dir: posixOf(t.claudeHome) }),
  ];
  return makeInventory(entries, [], { claudeHome: posixOf(t.claudeHome), repos: [{ id: "aaaaaaaaaaaa", root: "/tmp/work/acme-web", via: "cwd", isGit: true }] });
}

function fakeCore(inv: Inventory, counter: { writes: number }): UiCore {
  const plan = (action: PlanAction, entry: string, runId: string): SkillPlan => ({
    schema: SKILLS_SCHEMA,
    id: randomBytes(8).toString("hex"),
    action,
    runId,
    entries: [entry],
    steps: [],
    preconditions: [],
    blocked: false,
    fingerprint: "fp",
    diagnostics: [],
  });
  return {
    discover: async () => inv,
    resolve: (_i, cwd) => ({ cwd, skills: [], diagnostics: [] }),
    listDoc: (i, res) => ({ claudeHome: i.claudeHome, cwd: res.cwd, repos: i.repos, skills: [], diagnostics: [] }),
    showDoc: (i, res, id) => {
      const winner = i.entries.find((e) => e.id === id)!;
      return { cwd: res.cwd, name: winner.name, winner, shadowed: [], override: "on", visibility: "listed" };
    },
    doctor: () => ({ findings: [], counts: { error: 0, warning: 0, info: 0 } }),
    cost: (_i, _r, contextTokens) => ({ contextTokens, budgetChars: 8000, budgetSource: "default", budgetEstimated: true, maxDescChars: 1536, usedChars: 0, usedTokens: 0, overBudget: false, lines: [] }),
    readBudget: async () => ({ fraction: 0.01, maxDescChars: 1536, budgetSource: "default" }),
    readUsage: async () => ({ experimental: true, filesRead: 1, linesRead: 1, linesSkipped: 0, unknown: 0, rows: [], unused: [] }),
    listRuns: async () => ({ runs: [] }),
    readJournal: async () => {
      throw new Error("not used");
    },
    planMove: (_i, e, _t, ctx) => plan("move", e, ctx.runId),
    planCopy: (_i, e, _t, ctx) => plan("copy", e, ctx.runId),
    planDisable: (_i, e, _h, ctx) => plan("disable", e, ctx.runId),
    planEnable: (_i, e, _h, ctx) => plan("enable", e, ctx.runId),
    planRestore: (_j, ctx) => plan("restore", "", ctx.runId),
    applyPlan: async (p) => {
      counter.writes++;
      return { schema: SKILLS_SCHEMA, planId: p.id, runId: p.runId, ok: true, done: 0, journal: "/tmp/j.json", diagnostics: [] };
    },
    readSkillMd,
    newRunId: () => "20260101T120000123-a1b2c3",
  };
}

const OPTS: DiscoverOptions = { cwd: "/tmp/work/acme-web", roots: [], plugins: [] };

async function snapshot(dir: string): Promise<string> {
  const h = createHash("sha256");
  const walk = async (d: string): Promise<void> => {
    for (const e of (await readdir(d, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = join(d, e.name);
      h.update(p);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile()) h.update(await readFile(p));
    }
  };
  await walk(dir);
  return h.digest("hex");
}

describe("S12 server", () => {
  let t: TmpSkillsEnv;
  let inv: Inventory;
  const counter = { writes: 0 };
  const servers: UiServer[] = [];
  const start = async (extra: { now?: () => number; idleMs?: number; hardMs?: number; checkMs?: number } = {}) => {
    const s = await startUiServer({ port: 0, deps: { env: t.skills, discoverOpts: OPTS, core: fakeCore(inv, counter) }, ...extra });
    servers.push(s);
    return s;
  };

  before(async () => {
    t = await tmpSkillsEnv();
    inv = await fixture(t);
  });
  after(async () => {
    for (const s of servers) await s.close();
    await t.cleanup();
  });

  it("T-SKL-26 a wrong or missing Host gives 421 before routing", async () => {
    const s = await start();
    const c = client(s);
    for (const host of ["evil.test", `evil.test:${s.port}`, `localhost:${s.port}`, `[::1]:${s.port}`, "127.0.0.1", `127.0.0.1:${s.port + 1}`, `127.0.0.1:${s.port}.evil.test`]) {
      for (const path of ["/", "/app.js", "/api/session", "/api/repos", "/nope"]) {
        const r = await c.raw(path, { headers: { host } });
        assert.equal(r.status, 421, `${host} ${path}`);
        assert.equal(r.json?.error?.code, "E-UI-HOST");
      }
    }
    const missing = await c.raw("/", { noHost: true });
    assert.equal(missing.status, 421);
    assert.equal((await c.raw("/")).status, 200, "the exact Host is served");
  });

  it("T-SKL-27 Origin, Sec-Fetch-Site, OPTIONS, media type and body size", async () => {
    const s = await start();
    const c = client(s);
    assert.equal((await c.session()).status, 200);
    const body = { action: "move", entry: inv.entries[0]!.id, to: { scope: "personal" } };

    for (const origin of ["null", "http://evil.test", `http://localhost:${s.port}`, `https://127.0.0.1:${s.port}`, `http://127.0.0.1:${s.port + 1}`]) {
      const r = await c.post("/api/plan", body, { origin });
      assert.equal(r.status, 403, origin);
      assert.equal(r.json?.error?.code, "E-UI-ORIGIN");
    }
    const noOrigin = await c.raw("/api/plan", { method: "POST", headers: { "content-type": "application/json", "x-rulecast-token": c.token }, body: JSON.stringify(body) });
    assert.equal(noOrigin.status, 403, "a POST without Origin");
    assert.equal((await c.get("/api/repos", { origin: "http://evil.test" })).status, 403, "a GET with a foreign Origin");

    for (const site of ["cross-site", "same-site"]) {
      assert.equal((await c.raw("/", { headers: { "sec-fetch-site": site } })).status, 403, site);
      assert.equal((await c.get("/api/repos", { "sec-fetch-site": site })).status, 403, site);
      assert.equal((await c.post("/api/plan", body, { "sec-fetch-site": site })).status, 403, site);
    }
    assert.equal((await c.get("/api/repos", { "sec-fetch-site": "same-origin" })).status, 200);

    for (const method of ["OPTIONS", "PUT", "DELETE", "PATCH"]) {
      const r = await c.raw("/api/plan", {
        method,
        headers: { origin: c.origin, "access-control-request-method": "POST", "access-control-request-headers": "x-rulecast-token" },
      });
      assert.equal(r.status, 405, method);
      for (const h of Object.keys(r.headers)) assert.ok(!h.startsWith("access-control-"), `${method} sent ${h}`);
    }

    const plain = await c.post("/api/plan", body, { "content-type": "text/plain" });
    assert.equal(plain.status, 415);
    const form = await c.post("/api/plan", body, { "content-type": "application/x-www-form-urlencoded" });
    assert.equal(form.status, 415);

    const huge = JSON.stringify({ action: "move", pad: "x".repeat(64 * 1024) });
    const big = await c.raw("/api/plan", { method: "POST", headers: { origin: c.origin, "content-type": "application/json", "x-rulecast-token": c.token }, body: huge });
    assert.equal(big.status, 413);
    const bigChunked = await c.raw("/api/plan", {
      method: "POST",
      headers: { origin: c.origin, "content-type": "application/json", "x-rulecast-token": c.token, "transfer-encoding": "chunked" },
      body: huge,
      chunked: true,
    });
    assert.equal(bigChunked.status, 413);
    const sessionBig = await c.raw("/api/session", { method: "POST", headers: { origin: c.origin, "content-type": "application/json" }, body: huge });
    assert.ok(sessionBig.status === 413 || sessionBig.status === 403, `session body ${sessionBig.status}`);
    assert.equal(counter.writes, 0);
  });

  it("T-SKL-28 the bootstrap code is single use and valid 120 s; the token only works in its header", async () => {
    let now = 1_000_000;
    const s = await start({ now: () => now });
    const c = client(s);
    assert.match(s.url, /^http:\/\/127\.0\.0\.1:\d+\/#[0-9a-f]{32}$/);
    assert.equal((await c.get("/api/repos")).status, 401, "no session yet");
    assert.equal((await c.session("0".repeat(32))).status, 401, "wrong code");
    const ok = await c.session();
    assert.equal(ok.status, 200);
    assert.match(c.token, /^[0-9a-f]{64}$/);
    for (const h of Object.keys(ok.headers)) assert.ok(h !== "set-cookie", "no cookie is ever set");
    assert.equal((await c.session()).status, 403, "the code is single use");

    const good = await c.get("/api/repos");
    assert.equal(good.status, 200);
    const tok = c.token;
    const bare = (path: string, headers: Record<string, string>) => c.raw(path, { headers });
    assert.equal((await bare("/api/repos", {})).status, 401, "no token");
    assert.equal((await bare("/api/repos", { cookie: `token=${tok}; x-rulecast-token=${tok}` })).status, 401, "cookie");
    assert.equal((await bare(`/api/repos?token=${tok}`, {})).status, 401, "query token");
    assert.equal((await bare(`/api/repos?x-rulecast-token=${tok}`, {})).status, 401, "query token");
    assert.equal((await bare("/api/repos", { authorization: `Bearer ${tok}` })).status, 401, "Authorization header");
    assert.equal((await bare("/api/repos", { "x-rulecast-token": `${tok.slice(0, -1)}${tok.endsWith("0") ? "1" : "0"}` })).status, 401, "wrong token");
    assert.equal((await bare("/api/repos", { "x-rulecast-token": tok.slice(0, 10) })).status, 401, "short token");

    // Expiry: a second server, code used after 120 s.
    now = 5_000_000;
    const late = await start({ now: () => now });
    now += 120_001;
    const r = await client(late).session();
    assert.equal(r.status, 403);
    assert.equal(r.json?.error?.code, "E-UI-SESSION");
    now = 9_000_000;
    const onTime = await start({ now: () => now });
    now += 119_000;
    assert.equal((await client(onTime).session()).status, 200);
  });

  it("T-SKL-30 idle stop counts only authenticated requests; hard stop; the session dies with the server", async () => {
    let now = 0;
    const tick = () => new Promise((r) => setTimeout(r, 30));
    const settled = async (s: UiServer): Promise<StopReason | "running"> => Promise.race([s.stopped, tick().then(() => "running" as const)]);

    const s = await start({ now: () => now, idleMs: 1000, hardMs: 100_000, checkMs: 2 });
    const c = client(s);
    await c.session();
    assert.equal(await settled(s), "running", "the clock has not moved");
    now = 900;
    assert.equal((await c.get("/api/runs")).status, 200);
    now = 1800;
    assert.equal(await settled(s), "running", "the authenticated request reset the idle timer");
    await c.raw("/");
    await c.raw("/api/runs");
    await c.raw("/app.js", { headers: { host: "evil.test" } });
    now = 1900;
    assert.equal(await s.stopped, "idle", "static and refused requests do not keep the UI alive");
    await assert.rejects(c.get("/api/runs"), "the server is gone after the idle stop");

    now = 0;
    const h = await start({ now: () => now, idleMs: 1000, hardMs: 3000, checkMs: 2 });
    const hc = client(h);
    await hc.session();
    for (now = 500; now < 3000; now += 500) {
      assert.equal((await hc.get("/api/runs")).status, 200);
      assert.equal(await settled(h), "running");
    }
    now = 3000;
    assert.equal(await h.stopped, "hard");
    await assert.rejects(hc.get("/api/runs"));

    now = 0;
    const q = await start({ now: () => now, checkMs: 2 });
    const qc = client(q);
    await qc.session();
    const plan = await qc.post("/api/plan", { action: "move", entry: inv.entries[0]!.id, to: { scope: "personal" } });
    assert.equal(plan.status, 200);
    const shut = await qc.post("/api/shutdown", {});
    assert.equal(shut.status, 200);
    assert.equal(await q.stopped, "shutdown");
    await assert.rejects(qc.post("/api/apply", { planId: (plan.json?.data as { plan: SkillPlan }).plan.id, fingerprint: "fp" }));
    assert.equal(counter.writes, 0);
  });

  it("T-SKL-38 hostile values over HTTP give 400/404 and leave the fixture untouched", async () => {
    const s = await start();
    const c = client(s);
    await c.session();
    const before = await snapshot(t.root);
    const id = inv.entries[0]!.id;
    const targets = [
      "/../../settings.json",
      "/..%2f..%2fsettings.json",
      "/%2e%2e/%2e%2e/settings.json",
      "/static/app.js",
      "/index.html",
      "/C:/Windows/win.ini",
      "/C:%5CWindows%5Cwin.ini",
      "/%5C%5Cserver%5Cshare",
      `/api/skills/${id}/..%2f..%2fsettings.json`,
      `/api/skills/${id}/helper.txt`,
      `/api/skills/${id}/skill-md/../../settings.json`,
      "/api/skills/..%2f..%2fsettings.json/skill-md",
      "/api/skills/C:%5CWindows/skill-md",
      "/api/skills/%5C%5Cserver%5Cshare/skill-md",
      "/api/inventory?repo=..%2F..",
      "/api/inventory?repo=%2Fetc",
      "/api/inventory?repo=C%3A%5CUsers",
      "/api/inventory?repo=%5C%5Cserver%5Cshare",
      "/api/doctor?repo=../",
      "/api/cost?context=../1",
      "/api/usage?since=..%2F..%2Fprojects",
      "/api/usage?since=C:%5Cx",
      "/api/runs?dir=%2Ftmp",
    ];
    for (const path of targets) {
      const r = await c.get(path);
      assert.ok(r.status === 400 || r.status === 404, `${path}: ${r.status}`);
    }
    const r = await c.raw("http://127.0.0.1/settings.json", { headers: { "x-rulecast-token": c.token } });
    assert.ok(r.status === 400 || r.status === 404, `absolute-form target: ${r.status}`);
    for (const v of ["../", "/etc", "C:\\Windows", "C:/Users", "\\\\server\\share", "//server/share"]) {
      for (const body of [
        { action: "move", entry: v, to: { scope: "personal" } },
        { action: "copy", entry: id, to: { scope: "project", repo: v } },
        { action: "disable", entry: id, in: v },
        { action: "restore", runId: v },
        { action: "move", entry: id, to: { scope: "personal" }, path: v },
      ]) {
        const p = await c.post("/api/plan", body);
        assert.ok(p.status === 400 || p.status === 404, `${JSON.stringify(body)}: ${p.status}`);
      }
      const a = await c.post("/api/apply", { planId: v, fingerprint: v });
      assert.ok(a.status === 400 || a.status === 404, `apply ${v}: ${a.status}`);
    }
    assert.equal(await snapshot(t.root), before);
    assert.equal(counter.writes, 0);
  });

  it("T-SKL-39 the full header set is on every response; no CORS header", async () => {
    const s = await start();
    const c = client(s);
    const responses: Array<[string, Res]> = [];
    const push = async (label: string, p: Promise<Res>) => responses.push([label, await p]);
    await push("421", c.raw("/", { headers: { host: "evil.test" } }));
    await push("401 before session", c.get("/api/repos"));
    await push("session", c.session());
    await push("index", c.raw("/"));
    await push("app.js", c.raw("/app.js"));
    await push("style.css", c.raw("/style.css"));
    await push("404 static", c.raw("/favicon.ico"));
    await push("403 cross-site", c.raw("/", { headers: { "sec-fetch-site": "cross-site" } }));
    await push("405", c.raw("/", { method: "OPTIONS" }));
    for (const p of ["/api/repos", "/api/inventory", `/api/skills/${inv.entries[0]!.id}`, `/api/skills/${inv.entries[0]!.id}/skill-md`, "/api/doctor", "/api/cost", "/api/usage", "/api/runs", "/api/nope"]) {
      await push(p, c.get(p));
    }
    await push("plan", c.post("/api/plan", { action: "move", entry: inv.entries[0]!.id, to: { scope: "personal" } }));
    await push("apply 404", c.post("/api/apply", { planId: "abc", fingerprint: "fp" }));
    await push("415", c.post("/api/plan", {}, { "content-type": "text/plain" }));
    await push("400", c.post("/api/plan", { nope: 1 }));
    await push("shutdown", c.post("/api/shutdown", {}));
    for (const [label, r] of responses) {
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) assert.equal(r.headers[name.toLowerCase()], value, `${label}: ${name}`);
      for (const h of Object.keys(r.headers)) assert.ok(!h.startsWith("access-control-"), `${label}: ${h}`);
      assert.ok(r.headers["set-cookie"] === undefined, `${label}: cookie`);
    }
    assert.equal(responses.find(([l]) => l === "index")![1].headers["content-type"], "text/html; charset=utf-8");
    assert.equal(responses.find(([l]) => l === "app.js")![1].headers["content-type"], "text/javascript; charset=utf-8");
  });

  it("T-SKL-39 the page renders data as text only", async () => {
    const js = await readFile(new URL("app.js", STATIC_DIR), "utf8");
    const html = await readFile(new URL("index.html", STATIC_DIR), "utf8");
    for (const banned of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "eval(", "new Function", "setTimeout(\"", "srcdoc"]) {
      assert.ok(!js.includes(banned), `app.js uses ${banned}`);
      assert.ok(!html.includes(banned), `index.html uses ${banned}`);
    }
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, "no inline script");
    assert.doesNotMatch(html, /\son[a-z]+\s*=|\sstyle\s*=|<style/i, "no inline handler or style");
    assert.doesNotMatch(html + js, /https?:\/\/(?!127\.0\.0\.1)/, "no external resource");

    // A DOM-free fake document: innerHTML throws, so only text nodes and safe attributes can be used.
    interface FakeNode {
      tag?: string;
      data?: string;
      attrs: Record<string, string>;
      props: Record<string, unknown>;
      children: FakeNode[];
      listeners: string[];
    }
    const make = (tag?: string, data?: string): FakeNode => {
      const node: FakeNode = { attrs: {}, props: {}, children: [], listeners: [], ...(tag ? { tag } : {}), ...(data !== undefined ? { data } : {}) };
      return new Proxy(node, {
        set(target, key, value) {
          if (key === "innerHTML" || key === "outerHTML") throw new Error(`${String(key)} used`);
          (target.props as Record<string, unknown>)[String(key)] = value;
          return true;
        },
        get(target, key) {
          if (key === "setAttribute") return (k: string, v: string) => void (target.attrs[k] = v);
          if (key === "appendChild") return (ch: FakeNode) => (target.children.push(ch), ch);
          if (key === "addEventListener") return (ev: string) => void target.listeners.push(ev);
          return (target as unknown as Record<string | symbol, unknown>)[key];
        },
      });
    };
    const doc = { createElement: (tag: string) => make(tag), createTextNode: (data: string) => make(undefined, data) };
    const sandbox: Record<string, unknown> = {};
    runInNewContext(js, sandbox);
    const ui = sandbox["RulecastUi"] as {
      h: (tag: string, props?: Record<string, unknown>, children?: unknown) => unknown;
      render: (d: unknown, desc: unknown) => FakeNode;
      lineDiff: (a: string, b: string) => Array<{ op: string; text: string }>;
    };
    const evil = "<img src=x onerror=alert(1)>";
    const node = ui.render(
      doc,
      ui.h("p", { class: "desc", onerror: "alert(1)", src: "x", href: "javascript:alert(1)", style: "x", title: evil, onClick: () => {} }, [evil, ui.h("b", {}, evil)]),
    );
    assert.equal(node.tag, "p");
    assert.deepEqual(node.attrs, { class: "desc", title: evil });
    assert.deepEqual(node.listeners, ["click"]);
    assert.equal(node.children[0]?.data, evil, "the description stays literal text");
    assert.equal(node.children[0]?.tag, undefined);
    assert.equal(node.children[1]?.tag, "b");
    assert.equal(node.children[1]?.children[0]?.data, evil);
    assert.deepEqual(
      Array.from(ui.lineDiff("a\nb\nc", "a\nc\nd"), (l) => l.op + l.text),
      [" a", "-b", " c", "+d"],
    );
  });

  it("T-SKL-40 only SKILL.md is served, cut at 256 KiB; never settings or transcripts", async () => {
    const s = await start();
    const c = client(s);
    await c.session();
    const [deploy, big, nomd, home] = inv.entries as [SkillEntry, SkillEntry, SkillEntry, SkillEntry];

    const md = await c.get(`/api/skills/${deploy.id}/skill-md`);
    assert.equal(md.status, 200);
    assert.equal(md.headers["content-type"], "text/plain; charset=utf-8");
    assert.ok(md.text.includes("<img src=x onerror=alert(1)>"));

    const large = await c.get(`/api/skills/${big.id}/skill-md`);
    assert.equal(large.status, 200);
    assert.equal(Buffer.byteLength(large.text), SKILL_MD_MAX_BYTES);

    assert.equal((await c.get(`/api/skills/${nomd.id}/skill-md`)).status, 404, "a folder without SKILL.md");
    assert.equal((await c.get(`/api/skills/${home.id}/skill-md`)).status, 404, "the Claude home itself");

    const seen: string[] = [];
    for (const p of ["/api/repos", "/api/inventory", "/api/doctor", "/api/cost", "/api/usage", "/api/runs", ...inv.entries.flatMap((e) => [`/api/skills/${e.id}`, `/api/skills/${e.id}/skill-md`])]) {
      seen.push((await c.get(p)).text);
    }
    for (const p of ["/settings.json", "/projects/acme-web/s1.jsonl", `/api/skills/${deploy.id}/helper.txt`, `/api/skills/${nomd.id}/README.md`]) {
      const r = await c.get(p);
      assert.equal(r.status, 404, p);
      seen.push(r.text);
    }
    for (const text of seen) {
      assert.ok(!text.includes(SECRET_SETTINGS), "settings content served");
      assert.ok(!text.includes(SECRET_TRANSCRIPT), "transcript content served");
      assert.ok(!text.includes(SECRET_HELPER), "a non-SKILL.md file served");
    }
  });

  it("T-SKL-40 a SKILL.md that is a link is refused", async (ctx) => {
    const dir = join(t.root, "linked");
    await mkdir(dir, { recursive: true });
    try {
      await symlink(join(t.claudeHome, "settings.json"), join(dir, "SKILL.md"), "file");
    } catch {
      ctx.skip("creating file symlinks is not permitted here");
      return;
    }
    const entry = makeEntry({ name: "linked", root: posixOf(t.root), dir: posixOf(dir) });
    await assert.rejects(readSkillMd(entry, SKILL_MD_MAX_BYTES), (e: unknown) => isSkillsError(e) && e.code === "E-SKILL-NOT-FOUND");
  });

  it("T-SKL-40 a busy port gives E-UI-PORT", async () => {
    const blocker = createNetServer();
    await new Promise<void>((r) => blocker.listen({ port: 0, host: "127.0.0.1" }, () => r()));
    const port = (blocker.address() as AddressInfo).port;
    try {
      await assert.rejects(
        startUiServer({ port, deps: { env: t.skills, discoverOpts: OPTS, core: fakeCore(inv, counter) } }),
        (e: unknown) => isSkillsError(e) && e.code === "E-UI-PORT",
      );
      const parsed = parseCommandLine(["ui", "--port", String(port), "--json"]) as Run;
      await assert.rejects(
        runUiWith(parsed, { stdout: () => {}, stderr: () => {}, cwd: t.root, env: t.env }, {
          context: async () => ({ env: t.skills, opts: OPTS }),
          core: fakeCore(inv, counter),
          open: async () => true,
          handleSignals: false,
        }),
        (e: unknown) => isSkillsError(e) && e.code === "E-UI-PORT",
      );
    } finally {
      await new Promise((r) => blocker.close(r));
    }
  });
});

/** Waits for the server; fails fast when the command ends before it starts. */
async function started(done: Promise<number>, get: () => UiServer | undefined): Promise<UiServer> {
  let ended = false;
  let failure: unknown;
  done.then(() => (ended = true), (e: unknown) => ((ended = true), (failure = e)));
  for (;;) {
    const s = get();
    if (s) return s;
    if (ended) throw failure ?? new Error("rulecast ui ended before the server started");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("S12 server over the real core", () => {
  itest("T-SKL-40 rulecast ui --json prints {url, port} and serves a real inventory", async () => {
    const t = await tmpSkillsEnv();
    let live: UiServer | undefined;
    try {
      await mkdir(join(t.claudeHome, "skills", "deploy"), { recursive: true });
      await writeFile(join(t.claudeHome, "skills", "deploy", "SKILL.md"), skillMd("deploy", "Deploys acme-web."));
      let server: UiServer | undefined;
      let stdout = "";
      const done = runUiWith(parseCommandLine(["ui", "--json"]) as Run, { stdout: (s) => (stdout += s), stderr: () => {}, cwd: t.root, env: t.env }, {
        handleSignals: false,
        open: async () => false,
        onStarted: (s) => (server = s),
      });
      server = await started(done, () => server);
      live = server;
      const c = client(server);
      assert.equal((await c.session()).status, 200);
      const inv = await c.get("/api/inventory");
      assert.equal(inv.status, 200);
      const skills = (inv.json?.data as { skills: Array<{ name: string; id: string }> }).skills;
      const deploy = skills.find((s) => s.name === "deploy");
      assert.ok(deploy);
      const md = await c.get(`/api/skills/${deploy.id}/skill-md`);
      assert.ok(md.text.includes("Deploys acme-web."));
      await c.post("/api/shutdown", {});
      assert.equal(await done, 0);
      assert.equal((JSON.parse(stdout) as { data: { port: number } }).data.port, server.port);
    } finally {
      await live?.close();
      await t.cleanup();
    }
  });

  itest("T-SKL-29 plan and apply a disable through the real core; the plan is then gone", async () => {
    const t = await tmpSkillsEnv();
    let live: UiServer | undefined;
    try {
      await mkdir(join(t.claudeHome, "skills", "deploy"), { recursive: true });
      await writeFile(join(t.claudeHome, "skills", "deploy", "SKILL.md"), skillMd("deploy", "Deploys acme-web."));
      let server: UiServer | undefined;
      const done = runUiWith(parseCommandLine(["ui"]) as Run, { stdout: () => {}, stderr: () => {}, cwd: t.root, env: t.env }, {
        handleSignals: false,
        open: async () => false,
        onStarted: (s) => (server = s),
      });
      server = await started(done, () => server);
      live = server;
      const c = client(server);
      await c.session();
      const list = await c.get("/api/inventory");
      const deploy = (list.json?.data as { skills: Array<{ name: string; id: string }> }).skills.find((s) => s.name === "deploy")!;
      const plan = await c.post("/api/plan", { action: "disable", entry: deploy.id, in: "personal" });
      assert.equal(plan.status, 200);
      const p = (plan.json?.data as { plan: SkillPlan }).plan;
      assert.equal(p.blocked, false);
      const applied = await c.post("/api/apply", { planId: p.id, fingerprint: p.fingerprint });
      assert.equal(applied.status, 200, applied.text);
      assert.equal((applied.json?.data as { result: { ok: boolean } }).result.ok, true);
      assert.equal((await c.post("/api/apply", { planId: p.id, fingerprint: p.fingerprint })).status, 404);
      await c.post("/api/shutdown", {});
      assert.equal(await done, 0);
    } finally {
      await live?.close();
      await t.cleanup();
    }
  });
});
