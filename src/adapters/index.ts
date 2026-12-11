import type { Adapter, AdapterRegistry } from "../adapter.js";
import { claudeAdapter } from "./claude.js";
import { cursorAdapter } from "./cursor.js";

export { claudeAdapter, claudeSeedStub, CLAUDE_LAYOUT } from "./claude.js";
export { cursorAdapter, CURSOR_LAYOUT } from "./cursor.js";
export { MANAGED_MARKER, emitFrontmatter, mergePassthrough, planDocs, ruleText, targeted, unsupported } from "./common.js";

/** Adapters used when the CLI is not given a registry; `agentsmd` and `copilot` join in S6. */
export const DEFAULT_ADAPTERS: readonly Adapter[] = [claudeAdapter, cursorAdapter];

export function createDefaultRegistry(): AdapterRegistry {
  return new Map(DEFAULT_ADAPTERS.map((a) => [a.id, a]));
}
