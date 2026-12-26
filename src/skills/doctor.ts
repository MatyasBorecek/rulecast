// Owner: S9. Pure: no node:fs, no node:http.
import type { CostReport, DoctorReport, Inventory, ResolveResult, SkillEntry, SkillFinding } from "./model.js";

const CHECK_PLUGIN = "claude plugin validate";

function dirOf(p: string): string {
  const i = p.lastIndexOf("/");
  return i <= 0 ? "/" : p.slice(0, i);
}

function withPluginHint(f: SkillFinding, e: SkillEntry): SkillFinding {
  if (e.scope !== "plugin") return f;
  const pluginDir = e.root.endsWith("/skills") ? dirOf(e.root) : e.dir;
  const extra = `run \`${CHECK_PLUGIN} ${pluginDir}\` to validate the plugin`;
  return { ...f, hint: f.hint ? `${f.hint}; ${extra}` : extra };
}

function counts(findings: SkillFinding[]): DoctorReport["counts"] {
  const c = { error: 0, warning: 0, info: 0 };
  for (const f of findings) c[f.severity]++;
  return c;
}

/**
 * Findings over the inventory: duplicates, drift, shadowing, reserved names, frontmatter problems.
 * The listing budget is not an input here; `addBudgetFinding` adds `W-SKILL-BUDGET` from a `CostReport`.
 */
export function doctor(inv: Inventory, res: ResolveResult): DoctorReport {
  const findings: SkillFinding[] = [];
  for (const d of inv.diagnostics) findings.push({ ...d });
  for (const e of inv.entries) {
    for (const d of e.diagnostics) findings.push(withPluginHint({ ...d, entry: e.id }, e));
  }
  const byId = new Map(inv.entries.map((e) => [e.id, e]));
  for (const d of res.diagnostics) {
    const f = d as SkillFinding;
    const e = f.entry !== undefined ? byId.get(f.entry) : undefined;
    findings.push(e ? withPluginHint({ ...f }, e) : { ...f });
  }
  // Same name in several places: identical content is a duplicate, differing content is drift.
  const groups = new Map<string, SkillEntry[]>();
  for (const e of inv.entries) {
    if (e.hash === null) continue;
    const k = `${e.kind}\0${e.name.toLowerCase().normalize("NFC")}`;
    groups.set(k, [...(groups.get(k) ?? []), e]);
  }
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    const first = list[0] as SkillEntry;
    const where = list.map((e) => `${e.scope}: ${e.dir}`).join(", ");
    if (new Set(list.map((e) => e.hash)).size === 1) {
      findings.push({ code: "I-SKILL-DUPLICATE", severity: "info", message: `\`${first.name}\` exists ${list.length} times with identical content (${where})`, entry: first.id, path: first.dir });
    } else {
      findings.push({ code: "W-SKILL-DRIFT", severity: "warning", message: `\`${first.name}\` exists ${list.length} times with different content (${where})`, entry: first.id, path: first.dir, hint: "compare the copies with `rulecast skills show`" });
    }
  }
  return { findings, counts: counts(findings) };
}

/** Adds findings that did not come from the inventory. Returns a new report. */
export function addFindings(report: DoctorReport, more: SkillFinding[]): DoctorReport {
  const findings = [...report.findings, ...more];
  return { findings, counts: counts(findings) };
}

/** Adds `W-SKILL-BUDGET` when the start-up listing is over the budget. Returns a new report. */
export function addBudgetFinding(report: DoctorReport, c: CostReport): DoctorReport {
  if (!c.overBudget) return report;
  return addFindings(report, [
    {
      code: "W-SKILL-BUDGET",
      severity: "warning",
      message: `the skill listing needs ${c.usedChars} characters but the budget is ${c.budgetChars}${c.budgetEstimated ? " (estimated)" : ""}`,
      hint: "disable or shorten descriptions; see `rulecast skills cost`",
    },
  ]);
}
