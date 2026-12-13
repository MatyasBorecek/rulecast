// Owner: S12. `rulecast ui`: starts the local UI server over the real skills core (design §17.12).
import { resolve as resolvePath } from "node:path";
import { runId } from "../engine/runid.js";
import { applyPlan, checkPlan } from "../skills/apply.js";
import { cost } from "../skills/cost.js";
import { discover } from "../skills/discover.js";
import { doctor } from "../skills/doctor.js";
import { jsonLine, okDoc } from "../skills/envelope.js";
import { listRuns, readJournal } from "../skills/journal.js";
import type { DiscoverOptions, SkillsEnv, UiDoc } from "../skills/model.js";
import { planCopy, planDisable, planEnable, planMove, planRestore } from "../skills/plan.js";
import { resolve } from "../skills/resolve.js";
import { readBudget } from "../skills/settings.js";
import { readUsage } from "../skills/transcripts.js";
import { listDoc, showDoc } from "../skills/views.js";
import type { UiCore } from "../ui/api.js";
import { openBrowser } from "../ui/launch.js";
import { readSkillMd, startUiServer } from "../ui/server.js";
import type { UiServer } from "../ui/server.js";
import { skillsContext } from "./skills/context.js";
import type { CliIo } from "./main.js";
import type { Run } from "./run-context.js";

/** The real core functions (S9, S10, S11) behind the UI API. */
export function realCore(): UiCore {
  return {
    discover,
    resolve,
    listDoc,
    showDoc,
    doctor,
    cost,
    readBudget,
    readUsage,
    listRuns,
    readJournal,
    planMove,
    planCopy,
    planDisable,
    planEnable,
    planRestore,
    checkPlan,
    applyPlan,
    readSkillMd,
    newRunId: () => runId(),
  };
}

/** What `runUi` uses from the outside world; tests replace parts of it. */
export interface UiRuntime {
  context(parsed: Run, io: CliIo): Promise<{ env: SkillsEnv; opts: DiscoverOptions }>;
  core: UiCore;
  open(url: string): Promise<boolean>;
  /** Called once the server listens (tests stop it from here). */
  onStarted?(server: UiServer): void;
  /** Stop on Ctrl+C. Default true. */
  handleSignals?: boolean;
}

/** `rulecast ui` (experimental): URL on stderr (`{url, port}` with --json); browser only with --open (design §17.12). */
export async function runUi(parsed: Run, io: CliIo): Promise<number> {
  return runUiWith(parsed, io, {});
}

export async function runUiWith(parsed: Run, io: CliIo, overrides: Partial<UiRuntime>): Promise<number> {
  const rt: UiRuntime = {
    context: async (p, i) => {
      const ctx = await skillsContext(p, i);
      return { env: ctx.env, opts: ctx.opts };
    },
    core: realCore(),
    open: (url) => openBrowser(url),
    handleSignals: true,
    ...overrides,
  };
  const json = parsed.global.json;
  const port = typeof parsed.options["port"] === "string" ? Number(parsed.options["port"]) : 0;
  const { env, opts } = await rt.context(parsed, io);

  // A busy port is a SkillsError (`E-UI-PORT`): main prints it and exits 2.
  // `E-SKILL-CWD` guards the same directories as the CLI: the start folder and the process cwd.
  const cwds = [...new Set([resolvePath(io.cwd), process.cwd()])];
  const server = await startUiServer({
    port,
    deps: { env, discoverOpts: opts, core: rt.core, processEnv: io.env, cwds },
    log: (line) => io.stderr(`${line}\n`),
  });
  const doc: UiDoc = { url: server.url, port: server.port };
  if (json) io.stdout(jsonLine(okDoc("ui", doc)));
  if (!parsed.global.quiet) io.stderr("rulecast ui is experimental. It serves 127.0.0.1 only; stop it with Ctrl+C.\n");
  io.stderr(`Open ${server.url}\n`);
  if (parsed.options["open"] === true) {
    const opened = await rt.open(server.url);
    if (!opened) io.stderr("Could not open a browser; open the URL above by hand.\n");
  }

  const onSignal = () => void server.close();
  if (rt.handleSignals) process.once("SIGINT", onSignal);
  rt.onStarted?.(server);
  const reason = await server.stopped;
  if (rt.handleSignals) process.off("SIGINT", onSignal);
  await server.close();
  if (!parsed.global.quiet) io.stderr(`rulecast ui stopped (${reason}).\n`);
  return 0;
}
