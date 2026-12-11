# Changelog

All notable changes are listed here. The format follows Keep a Changelog; versions follow semver. Sections of
`docs/design.md` marked [frozen] (on-disk and CLI formats) only change deliberately and are called out here.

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

- `--source` is a local folder; git and npm sources and the consumer config (`rulecast.config.json`) are read from 0.2.0.
- No `check`, `import`, AGENTS.md or Copilot adapters yet.
- Open review findings are listed in docs/design.md section 16 (S3): seed CLAUDE.md vs AGENTS.md, Cursor brace globs, `--` id collisions.
