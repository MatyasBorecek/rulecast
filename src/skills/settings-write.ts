// Owner: S10. Contract stub: keep the signature, replace the body.
import { notImplemented } from "./errors.js";
import type { Override } from "./model.js";

/**
 * Pure. Sets (or with `null` removes) `skillOverrides[name]` in a settings file's text, keeping key order, indent,
 * EOL and BOM. Throws `SkillsError` `E-SETTINGS-PARSE` on invalid JSON or duplicate keys (design §17.10 rule 13).
 */
export function editSettingsText(text: string, name: string, value: Override | null): string {
  void text;
  void name;
  void value;
  return notImplemented("editSettingsText", "S10");
}
