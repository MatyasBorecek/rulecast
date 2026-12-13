// Owner: S12. The local UI server: node:http on 127.0.0.1 only, one session, strict request checks (design §17.12).
import { randomBytes, timingSafeEqual } from "node:crypto";
import { lstat, open, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { errDoc, okDoc } from "../skills/envelope.js";
import { SkillsError } from "../skills/errors.js";
import type { ErrDoc, OkDoc, SkillEntry } from "../skills/model.js";
import { toNative } from "../skills/paths.js";
import { createApi, PlanStore } from "./api.js";
import type { ApiResponse, UiDeps } from "./api.js";

/** Sent on every response, errors included. No CORS header is ever sent. */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
};

export const BOOTSTRAP_TTL_MS = 120 * 1000;
export const IDLE_MS = 30 * 60 * 1000;
export const HARD_MS = 8 * 60 * 60 * 1000;
export const BODY_LIMIT = 64 * 1024;
export const TOKEN_HEADER = "x-rulecast-token";

export type StopReason = "shutdown" | "idle" | "hard" | "closed";

export interface UiServerOptions {
  port: number;
  deps: Omit<UiDeps, "token">;
  /** Idle stop after this long without an authenticated API request. Default 30 minutes. */
  idleMs?: number;
  /** Hard stop after this long. Default 8 hours. */
  hardMs?: number;
  /** Clock in ms for the bootstrap code, idle and hard stop, and plan expiry. Default `Date.now`. */
  now?: () => number;
  /** How often the lifetime limits are checked. Default 10 s. */
  checkMs?: number;
}

export interface UiServer {
  /** `http://127.0.0.1:<port>/#<bootstrap code>` */
  url: string;
  port: number;
  /** Stops the server; the session and every plan become invalid. Idempotent. */
  close(): Promise<void>;
  /** Resolves once the server has stopped, with the reason. */
  stopped: Promise<StopReason>;
}

const STATIC_FILES: ReadonlyArray<readonly [route: string, file: string, type: string]> = [
  ["/", "index.html", "text/html; charset=utf-8"],
  ["/app.js", "app.js", "text/javascript; charset=utf-8"],
  ["/style.css", "style.css", "text/css; charset=utf-8"],
];

/** Loads exactly the three static files into memory; no path is ever built from a request. */
async function loadStatic(): Promise<Map<string, { body: Buffer; type: string }>> {
  const dir = new URL("./static/", import.meta.url);
  const map = new Map<string, { body: Buffer; type: string }>();
  for (const [route, file, type] of STATIC_FILES) map.set(route, { body: await readFile(new URL(file, dir)), type });
  return map;
}

class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export async function startUiServer(opts: UiServerOptions): Promise<UiServer> {
  const now = opts.now ?? Date.now;
  const idleMs = opts.idleMs ?? IDLE_MS;
  const hardMs = opts.hardMs ?? HARD_MS;
  const statics = await loadStatic();
  const plans = opts.deps.plans ?? new PlanStore();

  const bootstrap = randomBytes(16).toString("hex");
  const startedAt = now();
  let bootstrapUsed = false;
  let token: string | undefined;
  let api: ReturnType<typeof createApi> | undefined;
  let lastActivity = startedAt;
  let done = false;
  let port = 0;

  let resolveStopped!: (r: StopReason) => void;
  const stopped = new Promise<StopReason>((r) => (resolveStopped = r));

  const server = createServer({ requireHostHeader: false }, (req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 500, errDoc("ui", "E-INTERNAL", "internal error"));
      else res.destroy();
    });
  });

  const stop = (reason: StopReason): Promise<void> => {
    if (!done) {
      done = true;
      token = undefined;
      api = undefined;
      plans.clear();
      clearInterval(timer);
      resolveStopped(reason);
    }
    return new Promise<void>((resolve) => {
      if (!server.listening) return resolve();
      server.close(() => resolve());
      server.closeAllConnections();
    });
  };

  const timer = setInterval(() => {
    const t = now();
    if (t - startedAt >= hardMs) void stop("hard");
    else if (t - lastActivity >= idleMs) void stop("idle");
  }, opts.checkMs ?? 10_000);
  timer.unref();

  await new Promise<void>((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      clearInterval(timer);
      done = true;
      if (err.code === "EADDRINUSE" || err.code === "EACCES") {
        reject(new SkillsError("E-UI-PORT", `port ${opts.port} on 127.0.0.1 is not available`, "pass another --port, or --port 0 for any free port"));
      } else reject(err);
    };
    server.once("error", onError);
    server.listen({ port: opts.port, host: "127.0.0.1", exclusive: true }, () => {
      server.off("error", onError);
      resolve();
    });
  });
  const addr = server.address();
  port = typeof addr === "object" && addr ? addr.port : opts.port;
  const host = `127.0.0.1:${port}`;
  const origin = `http://${host}`;

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (done) throw new Refusal(503, "E-UI-STOPPED", "the UI has stopped");
      // 1. Host, before any routing.
      if (req.headers.host !== host) throw new Refusal(421, "E-UI-HOST", "wrong Host header");
      // 2. Cross-site requests, then methods.
      const site = req.headers["sec-fetch-site"];
      if (site === "cross-site" || site === "same-site") throw new Refusal(403, "E-UI-ORIGIN", "cross-site request refused");
      const method = req.method ?? "";
      if (method !== "GET" && method !== "POST") {
        res.setHeader("Allow", "GET, POST");
        throw new Refusal(405, "E-UI-METHOD", "method not allowed");
      }
      // 3. Origin: required on every non-GET request; when present on a GET it must match too.
      const reqOrigin = req.headers.origin;
      if (method !== "GET" ? reqOrigin !== origin : reqOrigin !== undefined && reqOrigin !== origin) {
        throw new Refusal(403, "E-UI-ORIGIN", "missing or foreign Origin");
      }
      const rawUrl = req.url ?? "";
      if (!rawUrl.startsWith("/") || rawUrl.startsWith("//")) throw new Refusal(400, "E-UI-BAD-REQUEST", "bad request target");
      const url = new URL(rawUrl, origin);

      // 4. Static files: a fixed map, GET only.
      if (!url.pathname.startsWith("/api/")) {
        const file = method === "GET" ? statics.get(url.pathname) : undefined;
        if (!file) throw new Refusal(404, "E-UI-NOT-FOUND", "not found");
        return send(res, 200, file.body, file.type);
      }

      // 5. Session bootstrap: the only API route without a token.
      if (url.pathname === "/api/session") {
        if (method !== "POST") throw new Refusal(405, "E-UI-METHOD", "method not allowed");
        if (url.search !== "") throw new Refusal(400, "E-UI-BAD-REQUEST", "no parameters allowed");
        const body = await readJsonBody(req, true);
        const code = (body as Record<string, unknown> | undefined)?.["code"];
        if (bootstrapUsed || token !== undefined) throw new Refusal(403, "E-UI-SESSION", "a session already exists; restart `rulecast ui` for a new one");
        if (now() - startedAt > BOOTSTRAP_TTL_MS) throw new Refusal(403, "E-UI-SESSION", "the start-up code has expired; restart `rulecast ui`");
        if (typeof code !== "string" || !safeEqual(code, bootstrap)) throw new Refusal(401, "E-UI-AUTH", "wrong start-up code");
        bootstrapUsed = true;
        token = randomBytes(32).toString("hex");
        api = createApi({ ...opts.deps, token, now, plans });
        lastActivity = now();
        return sendJson(res, 200, okDoc("ui", { token }));
      }

      // 6. Everything else needs the session token, in its header only.
      const given = req.headers[TOKEN_HEADER];
      if (token === undefined || api === undefined || typeof given !== "string" || !safeEqual(given, token)) {
        throw new Refusal(401, "E-UI-AUTH", "missing or wrong session token");
      }
      const body = method === "POST" ? await readJsonBody(req, false) : undefined;
      lastActivity = now();

      if (url.pathname === "/api/shutdown") {
        if (method !== "POST") throw new Refusal(405, "E-UI-METHOD", "method not allowed");
        sendJson(res, 200, okDoc("ui", {}));
        res.once("finish", () => void stop("shutdown"));
        return;
      }
      const out: ApiResponse = await api({ method, path: url.pathname, query: url.searchParams, ...(body !== undefined ? { body } : {}) });
      if (typeof out.body === "string") return send(res, out.status, Buffer.from(out.body, "utf8"), "text/plain; charset=utf-8");
      return sendJson(res, out.status, out.body);
    } catch (err) {
      if (err instanceof Refusal) {
        sendJson(res, err.status, errDoc("ui", err.code, err.message));
        // Drain an unread body so the client sees the response, without buffering it.
        if (!req.complete) req.resume();
        return;
      }
      throw err;
    }
  }

  return {
    url: `${origin}/#${bootstrap}`,
    port,
    close: () => stop("closed"),
    stopped,
  };
}

function safeEqual(given: string, expected: string): boolean {
  const a = Buffer.from(given, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Reads a JSON body: `Content-Type: application/json` (415), at most 64 KiB (413). Undefined when there is none. */
async function readJsonBody(req: IncomingMessage, required: boolean): Promise<unknown> {
  const length = req.headers["content-length"];
  const hasBody = (length !== undefined && length !== "0") || req.headers["transfer-encoding"] !== undefined;
  if (!hasBody) {
    if (required) throw new Refusal(400, "E-UI-BAD-REQUEST", "a JSON body is required");
    return undefined;
  }
  const type = (req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") throw new Refusal(415, "E-UI-MEDIA-TYPE", "the body must be application/json");
  if (length !== undefined && !(Number(length) <= BODY_LIMIT)) throw new Refusal(413, "E-UI-TOO-LARGE", "the body is over 64 KiB");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > BODY_LIMIT) throw new Refusal(413, "E-UI-TOO-LARGE", "the body is over 64 KiB");
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Refusal(400, "E-UI-BAD-REQUEST", "the body is not valid JSON");
  }
}

function send(res: ServerResponse, status: number, body: Buffer, type: string): void {
  res.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": type, "Content-Length": String(body.length) });
  res.end(body);
}

function sendJson(res: ServerResponse, status: number, doc: OkDoc<unknown> | ErrDoc<unknown>): void {
  send(res, status, Buffer.from(JSON.stringify(doc), "utf8"), "application/json; charset=utf-8");
}

/**
 * The entry's `SKILL.md`, at most `maxBytes` bytes (cut there). Only `<dir>/SKILL.md` of a skill folder is ever
 * read; a link or a non-file is refused as not found.
 */
export async function readSkillMd(entry: SkillEntry, maxBytes: number): Promise<string> {
  const missing = () => new SkillsError("E-SKILL-NOT-FOUND", `skill \`${entry.name}\` has no readable SKILL.md`);
  if (entry.kind !== "skill") throw missing();
  const file = toNative(`${entry.dir}/SKILL.md`);
  const st = await lstat(file).catch(() => undefined);
  if (!st || !st.isFile()) throw missing();
  const fh = await open(file, "r");
  try {
    const buf = Buffer.alloc(Math.min(maxBytes, st.size));
    let read = 0;
    while (read < buf.length) {
      const { bytesRead } = await fh.read(buf, read, buf.length - read, read);
      if (bytesRead === 0) break;
      read += bytesRead;
    }
    return new TextDecoder("utf-8").decode(buf.subarray(0, read));
  } finally {
    await fh.close();
  }
}
