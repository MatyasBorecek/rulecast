// S12: browser launcher and `rulecast ui` start-up. A fake spawn is injected; no real browser is ever opened.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { SpawnOptions } from "node:child_process";
import { describe, it } from "node:test";
import { parseCommandLine } from "../../src/cli/options.js";
import type { Run } from "../../src/cli/run-context.js";
import { runUiWith } from "../../src/cli/ui.js";
import type { UiCore } from "../../src/ui/api.js";
import { launcherArgv, openBrowser, URL_PATTERN } from "../../src/ui/launch.js";
import type { SpawnFn } from "../../src/ui/launch.js";
import type { DiscoverOptions } from "../../src/skills/model.js";
import { tmpSkillsEnv } from "../helpers/skills.js";

const URL_OK = "http://127.0.0.1:43123/#00112233445566778899aabbccddeeff";

function fakeSpawn(outcome: "spawn" | "error" | "throw") {
  const calls: Array<{ command: string; args: readonly string[]; options: SpawnOptions }> = [];
  let unrefs = 0;
  const fn: SpawnFn = (command, args, options) => {
    calls.push({ command, args, options });
    if (outcome === "throw") throw new Error("spawn failed");
    const child = new EventEmitter() as EventEmitter & { unref(): void };
    child.unref = () => void unrefs++;
    setImmediate(() => (outcome === "spawn" ? child.emit("spawn") : child.emit("error", new Error("ENOENT"))));
    return child;
  };
  return { fn, calls, unrefs: () => unrefs };
}

function run(argv: string[]): Run {
  const parsed = parseCommandLine(argv);
  assert.equal(parsed.kind, "run");
  return parsed as Run;
}

describe("S12 launcher", () => {
  it("T-SKL-37 launcher argv per platform, shell false, URL regex enforced", async () => {
    assert.deepEqual(launcherArgv(URL_OK, "win32"), ["rundll32", "url.dll,FileProtocolHandler", URL_OK]);
    assert.deepEqual(launcherArgv(URL_OK, "darwin"), ["open", URL_OK]);
    assert.deepEqual(launcherArgv(URL_OK, "linux"), ["xdg-open", URL_OK]);
    assert.deepEqual(launcherArgv(URL_OK, "freebsd"), ["xdg-open", URL_OK]);

    for (const platform of ["win32", "darwin", "linux"] as const) {
      const spy = fakeSpawn("spawn");
      assert.equal(await openBrowser(URL_OK, platform, spy.fn), true);
      assert.equal(spy.calls.length, 1);
      const call = spy.calls[0]!;
      assert.deepEqual([call.command, ...call.args], launcherArgv(URL_OK, platform));
      assert.equal(call.options.shell, false);
      assert.equal(spy.unrefs(), 1);
    }

    const bad = [
      "http://localhost:43123/#abc",
      "https://127.0.0.1:43123/#abc",
      "http://127.0.0.1:43123/#abc&calc",
      "http://127.0.0.1:43123/#ABC",
      'http://127.0.0.1:43123/#abc" & calc',
      "http://127.0.0.1:43123/x#abc",
      "http://127.0.0.1/#abc",
      "file:///C:/Windows/system32/calc.exe",
    ];
    for (const url of bad) {
      assert.equal(URL_PATTERN.test(url), false, url);
      assert.throws(() => launcherArgv(url, "win32"));
      const spy = fakeSpawn("spawn");
      assert.equal(await openBrowser(url, "win32", spy.fn), false, url);
      assert.equal(spy.calls.length, 0, url);
    }
  });

  it("T-SKL-37 a failed launch reports false (the printed URL is the fallback)", async () => {
    assert.equal(await openBrowser(URL_OK, "linux", fakeSpawn("error").fn), false);
    assert.equal(await openBrowser(URL_OK, "linux", fakeSpawn("throw").fn), false);
  });

  it("T-SKL-37 rulecast ui opens a browser only with --open", async () => {
    const t = await tmpSkillsEnv();
    try {
      const opts: DiscoverOptions = { cwd: "/tmp/work/acme-web", roots: [], plugins: [] };
      const core = {} as UiCore; // never called: the server is stopped before any request
      const start = async (argv: string[], openResult = true) => {
        const opened: string[] = [];
        let stdout = "";
        let stderr = "";
        const code = await runUiWith(
          run(argv),
          { stdout: (s) => (stdout += s), stderr: (s) => (stderr += s), cwd: t.root, env: t.env },
          {
            context: async () => ({ env: t.skills, opts }),
            core,
            open: async (url) => {
              opened.push(url);
              return openResult;
            },
            handleSignals: false,
            onStarted: (server) => void server.close(),
          },
        );
        return { code, opened, stdout, stderr };
      };

      const plain = await start(["ui", "--json"]);
      assert.equal(plain.code, 0);
      assert.deepEqual(plain.opened, []);
      const doc = JSON.parse(plain.stdout) as { ok: boolean; command: string; data: { url: string; port: number } };
      assert.equal(doc.ok, true);
      assert.equal(doc.command, "ui");
      assert.match(doc.data.url, URL_PATTERN);
      assert.ok(doc.data.port > 0);
      assert.ok(doc.data.url.startsWith(`http://127.0.0.1:${doc.data.port}/#`));
      assert.ok(plain.stderr.includes(doc.data.url), "the URL is printed on stderr");
      assert.match(plain.stderr, /experimental/);

      const withOpen = await start(["ui", "--open"]);
      assert.equal(withOpen.code, 0);
      assert.equal(withOpen.opened.length, 1);
      assert.match(withOpen.opened[0]!, URL_PATTERN);
      assert.equal(withOpen.stdout, "");

      const failed = await start(["ui", "--open"], false);
      assert.equal(failed.code, 0);
      assert.match(failed.stderr, /open the URL above by hand/);
    } finally {
      await t.cleanup();
    }
  });
});
