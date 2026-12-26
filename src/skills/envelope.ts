// Owner: contract. Schema-1 JSON documents for every `skills` subcommand and `ui`.
import type { ErrDoc, OkDoc } from "./model.js";

/** Top-level commands that use this envelope. */
const TOP_LEVEL = new Set(["ui", "skills", "audit", "repeats"]);

/** `command` is a skills subcommand ("list") or a full name ("skills list", "ui", "audit", "repeats"); bare subcommands get the "skills " prefix. */
export function okDoc<T>(command: string, data: T): OkDoc<T> {
  return { schema: 1, ok: true, command: fullCommand(command), data };
}

/** `data` is passed only for a blocked write plan (its `WriteDoc`). */
export function errDoc<T = never>(command: string, code: string, message: string, hint?: string, data?: T): ErrDoc<T> {
  return {
    schema: 1,
    ok: false,
    command: fullCommand(command),
    error: { code, message, ...(hint ? { hint } : {}) },
    ...(data !== undefined ? { data } : {}),
  };
}

function fullCommand(command: string): string {
  return TOP_LEVEL.has(command) || command.startsWith("skills ") ? command : `skills ${command}`;
}

/** One line of JSON for stdout. */
export function jsonLine(doc: OkDoc<unknown> | ErrDoc<unknown>): string {
  return `${JSON.stringify(doc)}\n`;
}
