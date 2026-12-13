// Owner: contract. Schema-1 JSON documents for every `skills` subcommand and `ui`.
import type { ErrDoc, OkDoc } from "./model.js";

/** `command` is the subcommand ("list") or a full name ("skills list", "skills", "ui"); bare subcommands get the "skills " prefix. */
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
  return command === "ui" || command === "skills" || command.startsWith("skills ") ? command : `skills ${command}`;
}

/** One line of JSON for stdout. */
export function jsonLine(doc: OkDoc<unknown> | ErrDoc<unknown>): string {
  return `${JSON.stringify(doc)}\n`;
}
