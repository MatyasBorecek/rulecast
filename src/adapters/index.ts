import type { Adapter, AdapterRegistry } from "../adapter.js";
import { claudeAdapter } from "./claude.js";
import { agentsmdAdapter } from "./agentsmd.js";
import { copilotAdapter } from "./copilot.js";
import { cursorAdapter } from "./cursor.js";

export { claudeAdapter, claudeSeedStub, CLAUDE_LAYOUT } from "./claude.js";
export { cursorAdapter, CURSOR_LAYOUT } from "./cursor.js";
export { agentsmdAdapter, AGENTSMD_LAYOUT } from "./agentsmd.js";
export { copilotAdapter, COPILOT_LAYOUT, applyToOf } from "./copilot.js";
export { MANAGED_MARKER, emitFrontmatter, mergePassthrough, planDocs, ruleText, targeted, unsupported } from "./common.js";

/** Adapters used when the CLI is not given a registry. */
export const DEFAULT_ADAPTERS: readonly Adapter[] = [claudeAdapter, cursorAdapter, agentsmdAdapter, copilotAdapter];

export function createDefaultRegistry(): AdapterRegistry {
  return new Map(DEFAULT_ADAPTERS.map((a) => [a.id, a]));
}
