// Turns a `rulecast check --json` report into a Markdown job summary (used by action.yml).
// Usage: node action-summary.mjs <report.json> <exit-code>   → Markdown on stdout. Never fails the step itself.
import { readFileSync } from "node:fs";

const KINDS = ["missing", "modified", "stale", "orphaned", "collision", "diverged"];
const [file, codeText] = process.argv.slice(2);
const code = Number(codeText);
const cell = (text) => String(text).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

export function summary(text, exitCode) {
  const head = exitCode === 0 ? "No drift" : exitCode === 1 ? "Drift found" : "Error";
  const lines = [`## rulecast check: ${head} (exit ${exitCode})`, ""];
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    lines.push("The report could not be read; see the step log.");
    return lines.join("\n");
  }
  if (doc === null || typeof doc !== "object") {
    lines.push("The report could not be read; see the step log.");
    return lines.join("\n");
  }
  if (doc.error && !Array.isArray(doc.repos)) {
    lines.push(`**${cell(doc.error.code)}**: ${cell(doc.error.message)}`);
    return lines.join("\n");
  }
  if (doc.source?.spec) lines.push(`Source: \`${cell(doc.source.spec)}\`${doc.source.resolved ? ` @ \`${cell(doc.source.resolved)}\`` : ""}`, "");
  lines.push(`| repo | ${KINDS.join(" | ")} | status |`, `|---|${KINDS.map(() => "--:").join("|")}|---|`);
  for (const r of Array.isArray(doc.repos) ? doc.repos : []) {
    const counts = r.status === "error" || r.reason ? KINDS.map(() => "-") : KINDS.map((k) => (r.issues ?? []).filter((i) => i.kind === k).length);
    const status = r.status === "error" ? `error ${r.error?.code ?? ""}` : r.reason ? `skipped (${r.reason})` : r.manifest === "absent" ? `${r.status} (no manifest)` : r.status;
    lines.push(`| ${cell(r.path)} | ${counts.join(" | ")} | ${cell(status)} |`);
  }
  const s = doc.summary;
  if (s) lines.push("", `${s.repos} repo(s): ${s.clean} clean, ${s.drift} drifted, ${s.error} error(s).`);
  const issues = doc.repos.flatMap((r) => r.issues.map((i) => `- \`${cell(r.path)}\` ${i.kind} \`${cell(i.path)}\`${i.locallyModified ? " (locally modified)" : ""}`));
  if (issues.length > 0) {
    lines.push("", "<details><summary>Files</summary>", "", ...issues.slice(0, 200));
    if (issues.length > 200) lines.push(`- ... and ${issues.length - 200} more`);
    lines.push("", "</details>");
  }
  if (exitCode === 1) lines.push("", "Run `rulecast sync` to bring the repos back in line with the source.");
  return lines.join("\n");
}

if (file) {
  let text = "";
  try {
    text = readFileSync(file, "utf8");
  } catch {
    // reported as unreadable below
  }
  process.stdout.write(`${summary(text, code)}\n`);
}
