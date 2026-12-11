import { commandHelp, topLevelHelp, usageLine } from "./help.js";
import { parseCommandLine } from "./options.js";
import type { CommandName } from "./options.js";
import { VERSION } from "../version.js";
import type { AdapterRegistry } from "../adapter.js";
import { runCheck } from "./check.js";
import { runImport } from "./import.js";
import { runInit } from "./init.js";
import { runSync } from "./sync.js";
import { createDefaultRegistry } from "../adapters/index.js";

/** Everything the CLI touches in the outside world, so tests can run it in-process. */
export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  cwd: string;
  env: Record<string, string | undefined>;
  /** Adapters available to `sync`. Default: the built-in registry (claude, cursor, agentsmd, copilot, codex); tests inject fakes. */
  registry?: AdapterRegistry;
}

export const EXIT_OK = 0;
export const EXIT_DRIFT = 1;
export const EXIT_ERROR = 2;

const PHASES: Record<CommandName, string> = {
  sync: "S4" /* implemented */,
  check: "S5" /* implemented */,
  init: "S3" /* implemented */,
  import: "S6" /* implemented */,
};

/** Runs the CLI and returns the exit code. Never calls `process.exit` and never throws for user errors. */
export async function main(argv: readonly string[], io: CliIo): Promise<number> {
  const parsed = parseCommandLine(argv);

  switch (parsed.kind) {
    case "version":
      io.stdout(`${VERSION}\n`);
      return EXIT_OK;
    case "help":
      io.stdout(parsed.command ? commandHelp(parsed.command) : topLevelHelp());
      return EXIT_OK;
    case "usage-error":
      if (argv.includes("--json")) {
        io.stdout(`${JSON.stringify({ schema: 1, ok: false, error: { code: "E-USAGE", message: parsed.message } })}\n`);
      }
      io.stderr(`E-USAGE: ${parsed.message}\n${usageLine(parsed.command)}\nRun \`rulecast ${parsed.command ?? ""}${parsed.command ? " " : ""}--help\` for details.\n`);
      return EXIT_ERROR;
    case "run": {
      try {
        if (parsed.command === "sync") return await runSync(parsed, { ...io, registry: io.registry ?? createDefaultRegistry() });
        if (parsed.command === "check") return await runCheck(parsed, { ...io, registry: io.registry ?? createDefaultRegistry() });
        if (parsed.command === "init") return await runInit(parsed, io);
        if (parsed.command === "import") return await runImport(parsed, io);
      } catch (err) {
        // An unexpected failure still honours the output contract: one JSON document under --json, exit 2.
        const message = err instanceof Error ? err.message : String(err);
        if (parsed.global.json) io.stdout(`${JSON.stringify({ schema: 1, ok: false, error: { code: "E-INTERNAL", message } })}\n`);
        io.stderr(`E-INTERNAL: ${err instanceof Error ? (err.stack ?? err.message) : message}\n`);
        return EXIT_ERROR;
      }
      const message = `\`rulecast ${parsed.command}\` is not implemented yet (planned for phase ${PHASES[parsed.command]}).`;
      if (parsed.global.json) {
        io.stdout(`${JSON.stringify({ schema: 1, ok: false, error: { code: "E-NOT-IMPLEMENTED", message } })}\n`);
      }
      io.stderr(`E-NOT-IMPLEMENTED: ${message}\n`);
      return EXIT_ERROR;
    }
  }
}
