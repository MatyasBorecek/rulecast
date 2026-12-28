# Changelog

All notable changes are listed here. The format follows Keep a Changelog; versions follow semver. Sections of
`docs/design.md` marked [frozen] (on-disk and CLI formats) only change deliberately and are called out here.

## Unreleased (target 1.0.0)

The first public release. Nothing has been published to npm yet; versions 0.1.0 to 0.3.0 below were internal
milestones (S3 to S5) and are folded into this entry.

### Added

- Cast engine: `rulecast sync` plans and applies the cast with `--dry-run`, `--json`, `--strict`, `--mode stealth|commit`,
  `--adapters`, `--no-prune`, `--overwrite-modified`, `--force`, `--rebuild-manifest`. Ownership classes (managed,
  seed, block), hash ledger manifest, `.git/info/exclude` block, safe pruning, write-ahead recovery, lock file.
- Adapters: Claude Code, Cursor (layout unverified), AGENTS.md (seed-once or managed block), GitHub Copilot
  (instructions and custom agents; skills unverified).
- Codex adapter (`codex`, opt-in): rules through `AGENTS.md` (shared with the AGENTS.md adapter), skills in
  `.agents/skills/`, agents converted to `.codex/agents/<ns>--<name>.toml`. Codes `W-CODEX-SKILL-NO-NAME` and
  `I-CODEX-AGENT-FIELDS-DROPPED`.
- Workspace mode: `rulecast.config.json`, `targets` globs, `workspace` discovery, user defaults, per-repo
  `<git-dir>/rulecast/local.json`, per-target overrides and `extraSource` overlays, summary table.
- Sources from a path, git (`git+<url>#ref`, `github:org/repo#ref`) or npm (`npm:pkg@range`) with a cache and `--offline`.
- `rulecast check`: read-only drift report (`missing`, `modified`, `stale`, `orphaned`, `collision`, `diverged`),
  exit 0 / 1 / 2, `--json` (frozen schema 1), `--strict`, `--require-pinned`.
- `rulecast init` (scaffold a source and consumer config) and `rulecast import` (turn existing tool files into a source).
- GitHub Action (`action.yml`, composite) and `docs/ci.md`.
- Launch material: rewritten README, `docs/comparison.md` (rulesync and ruler, dated), `examples/` covered by a smoke
  test, `docs/roadmap.md`, CONTRIBUTING, SECURITY, CODE_OF_CONDUCT, issue and PR templates, a tag-triggered release
  workflow and `docs/releasing.md`.
- Skill inventory and management (design section 17), additive; no existing command, flag, exit code or `--json` field changes:
  - `rulecast skills list`, `show`, `doctor` and `cost`: a read-only inventory of Claude Code skills and commands across
    managed, personal, project and plugin scopes, with `--json` documents (schema 1). `doctor` reports shadowing,
    duplicates, drift, frontmatter, encoding, name and budget problems (exit 1 on an error finding, or on a warning with
    `--strict`). `cost` estimates the skill listing against the character budget.
  - `rulecast skills move`, `copy`, `disable`, `enable` and `restore`, all with `--dry-run` and `--json`. Copies are
    byte-exact, keep the executable bit and are verified by raw tree hash; sources and replaced folders are backed up
    before removal; `disable` sets `skillOverrides.<name>` or archives with `--via archive`; `restore` lists runs and
    puts one back without overwriting. Writes are crash-safe (write-ahead journal in the state folder, staging and trash
    outside the scanned folders, commit by rename, recovery at the start of every write command). Settings edits are
    strict and byte-preserving; files with comments or duplicate keys are refused. Exit 2 means a blocked plan or a
    failed apply.
  - `rulecast skills usage` (experimental): counts skill uses from Claude Code transcripts and reports unused skills
    (`--since`, `--cache`, `--json`). Only skill name, timestamp, hashed session and project basename are kept; names
    outside the inventory count as `unknown`; lines over 1 MiB are discarded without buffering.
  - `rulecast ui` (experimental): a local page for the inventory (copies, `SKILL.md`, diffs, doctor, cost, usage,
    backups) that plans and applies the write commands, always showing the plan first. `--port`, `--open`, `--json`.
    It answers only on `127.0.0.1` with a strict `Host` check, a one-time start-up code, a session token, Origin and
    `Sec-Fetch-Site` checks and opaque ids instead of paths; plans are single use and expire after 5 minutes; it stops
    after 30 minutes idle or 8 hours. A busy port fails with `E-UI-PORT` (exit 2).
  - New diagnostic codes, all registered in `SKILLS_CODES` (design 17.8): `E-USAGE`, `E-TEST-GUARD`,
    `I-SKILL-RECOVERED`, the `E-UI-*` HTTP codes and the skills codes listed there.
- `rulecast audit` (experimental, design section 18), additive: compares a period of local Claude Code sessions with the
  one before: sessions, context size at start and at peak, compactions by month and size, API-equivalent cost and the
  most expensive sessions, tool errors by kind, and coding sessions that committed without running a check (`--since`,
  `--until`, `--json`). Copied history of forked and resumed sessions is counted once.
- `rulecast repeats` (experimental, design section 18), additive: lists instructions typed in several sessions, also when
  worded differently or misspelled (Czech and English), as candidates for a rule, hook or skill, with the number of
  prompts and sessions and the first and last date (`--since`, `--until`, `--min-sessions`, `--json`). Local and
  deterministic: no model, no network; text injected by tools or other sessions is left out and credentials are redacted.
- `rulecast skills doctor` also checks the encoding of `CLAUDE.md`, `AGENTS.md`, Copilot instructions and rule files in
  every known repo and the personal scope: UTF-16, NUL bytes or invalid UTF-8 is `W-FILE-ENCODING` (warning).
- `rulecast skills usage` also reads the transcripts of subagents started by a workflow, so counts can be higher.

### Fixed

- `skills` commands and `ui`: a working directory reached through a link or a Windows short (8.3) name is now recognised as
  part of its repo. Before, the repo's skills lost their place in the resolution and `E-SKILL-CWD` did not protect it.
- `skills doctor`: frontmatter that is not valid YAML (for example an unquoted `: ` in `description`) is no longer also
  reported as a missing description. The finding now says that strict YAML parsers and other tools cannot read it, and
  suggests quoting.
- Skill discovery: a branch deeper than the depth limit no longer ends the search for nested `.claude/skills` in the
  rest of the repo, and `W-SCAN-TRUNCATED` names the limit that was hit.
- `rulecast ui`: the Skills and Doctor pages show only the selected repo plus the personal, managed and plugin scopes.

### Changed (frozen formats)

- Manifest (`schema` stays 1): seed entries may carry `deleted: true` (tombstone); entries may have `kind: "block"`
  (an older rulecast cannot read such a manifest).
- `--json` of `sync` and `check`: `repos[].path` is relative to the cwd when shorter, `repos[].reason` and a top-level
  `diagnostics` array exist (additive; `schema` stays 1).
- A generated `CLAUDE.md` stub is no longer created next to a hand-written `AGENTS.md`.
- Credentials in git URLs are redacted from errors and diagnostics.
- Claude adapter: the manifest `origin` of a skill file is now `skills/<folder>/<file>` (was `skills/<file>`).

### Known limitations

See [docs/roadmap.md](docs/roadmap.md): Cursor layout and Copilot skills unverified, stealth-mode `check` in a fresh
CI clone, subdirectory targets, and the other open items from `docs/design.md` sections 15 and 16.

## 0.1.0

First usable release: cast one rule source into Claude Code and Cursor layouts.

### Added

- `rulecast sync --source <folder> [repo...]`: plans and applies the cast with `--dry-run`, `--json`, `--strict`,
  `--mode stealth|commit`, `--adapters`, `--no-prune`, `--overwrite-modified`, `--force`, `--rebuild-manifest`.
- Claude Code adapter: `.claude/rules/<ns>/**`, `.claude/skills/<folder>/**`, `.claude/agents/<ns>/**`, seed-once
  `CLAUDE.md`. Scoped rules map to `paths`; requestable rules degrade to always-loaded with a warning.
- Cursor adapter: flat `.cursor/rules/<ns>--<id>.mdc` with `description` / `globs` / `alwaysApply`; agents behind an
  unverified flag; skills are skipped with `W-SKILL-UNSUPPORTED`. **The Cursor layout is not verified against
  official docs yet** (design §6.1, §15).
- `rulecast init [dir]`: scaffolds an example source (fictional content) and a consumer `rulecast.config.json`;
  never overwrites; `--config-only`, `--workspace`, `--json`.
- Cast engine: ownership model (managed / seed), manifest, `.git/info/exclude` block, never clobbers user files,
  safe pruning, write-ahead recovery after an interrupted run, lock file, worktree-aware exclude union.
- `docs/adapters.md`: how to write an adapter.

### Changed (frozen formats)

- Manifest (`schema` stays 1): seed entries may carry `deleted: true` as a tombstone, so a seed the user deleted
  is not recreated by later syncs.

### Known limitations

- No `check`, `import`, AGENTS.md or Copilot adapters yet.
- Open review findings are listed in docs/design.md section 16 (S3): seed CLAUDE.md vs AGENTS.md, Cursor brace globs, `--` id collisions.
