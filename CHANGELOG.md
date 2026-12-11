# Changelog

All notable changes are listed here. The format follows Keep a Changelog; versions follow semver. Sections of
`docs/design.md` marked [frozen] (on-disk and CLI formats) only change deliberately and are called out here.

## Unreleased (0.3.0, S5)

### Added

- `rulecast check [targets...]`: runs the same planning as `sync`, writes nothing, and reports drift per repo as
  `missing`, `modified`, `stale`, `orphaned`, `collision` or `diverged` (design 11.2). Block entries compare by region
  hash; seeds (`unlessExists`), shadowed and damaged-block files are not drift. Exit 0 clean, 1 drift, 2 error (2 wins).
- `check --json` with a stable, [frozen] shape: `schema`, `ok`, `source`, `repos[]` (with `issues[]` and `files[]`),
  `summary`, `diagnostics`.
- `check --strict` (warnings and collisions exit 1) and `--require-pinned` (a floating source is `E-SOURCE-FLOATING`).
- GitHub Action (`action.yml`, composite): runs `rulecast check --json`, fails on exit 1 or 2, writes a job summary.
  See `docs/ci.md`.

### Changed

- `repos[].path` in `--json` of `sync` and `check` is relative to the cwd (forward slashes) when that is shorter,
  otherwise absolute; both commands use the same rule.
- An internal error under `--json` still prints a JSON error document (`E-INTERNAL`) and exits 2.
- Workspace discovery skips the source folder itself (`I-SKIP-SOURCE`).
- Credentials in git URLs are redacted from error messages and diagnostics.

## Unreleased (0.2.0, S4)

### Added

- Workspace mode: `rulecast sync` reads `rulecast.config.json` (found in the cwd or an ancestor, or via `--config`),
  user defaults, and per-repo `<git-dir>/rulecast/local.json`; `targets`, `workspace` discovery and glob positionals;
  per-target adapters / mode / `exclude` / `extraSource` / `disabled`; summary table and `repos[]` / `summary` in `--json`.
- Sources from git (`git+<url>#ref`, `github:org/repo#ref`) and npm (`npm:pkg@range`) with a cache, `--offline`,
  `--concurrency`.
- `init --workspace` prints the discovered repo list; a source on another drive is written as an absolute path.

### Changed

- `--json` of `sync` gains `repos[].reason` and a top-level `diagnostics` array (additive).
- npm sources use the public registry explicitly (design 9.3).

## Unreleased (0.4.0)

### Added

- AGENTS.md adapter (seed-once, or an opt-in managed block with `adapters.agentsmd.mode: "block"` in commit mode).
- Copilot adapter: `.github/instructions/<ns>/<id>.instructions.md` with `applyTo`, seed stub, custom agents behind
  `agents: true`. Copilot skills are unverified and skipped.
- `block` ownership class: a managed region between `<!-- rulecast:begin -->` / `<!-- rulecast:end -->` inside a user
  file; user text outside (and CRLF) is preserved byte for byte; damaged markers skip the file with a warning.
- `rulecast import <repo> --to <dir>`: reads `.claude/`, `.cursor/rules`, `.github/instructions`, AGENTS.md and
  `copilot-instructions.md` into a source folder, dedupes identical rules, never writes into the repo.

### Changed

- **Manifest (additive):** entries may have `kind: "block"`; an older rulecast cannot read such a manifest.
- A generated `CLAUDE.md` stub is no longer created next to a hand-written `AGENTS.md`.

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
