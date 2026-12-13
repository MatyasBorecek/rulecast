# rulecast

Open-source CLI: one source of truth for AI-agent rules and skills, cast into every tool and every repo.

## Problem

Teams use several AI coding agents (Claude Code, Cursor, Copilot, tools reading AGENTS.md). Each one wants its own
layout (`.claude/`, `.cursor/rules/`, `AGENTS.md`, `.github/copilot-instructions.md`). In practice the rules get copied
by hand, drift apart, and never reach the repos or ticket workspaces where the real work happens.

## Core idea

- **One source**: a `rulecast` source folder (rules, skills, agents, docs) versioned like any package.
- **Adapters per target**: Claude Code, Cursor, AGENTS.md, Copilot. Add a target = add an adapter.
- **Cast into N repos / a workspace**: `rulecast sync` writes the target layouts into each repo.
- **Never clobber**: files the repo owns (e.g. a hand-written `CLAUDE.md`) are only created when missing; managed
  folders are namespaced and safe to overwrite.
- **Keep git clean**: managed files are hidden via `.git/info/exclude` (not the tracked `.gitignore`) unless the user
  opts in to committing them.
- **Parity check**: `rulecast check` reports drift between source and targets (CI-friendly exit code).

## Non-goals (for now)

- No hosted service, no telemetry.
- Not a prompt library; content is the user's, rulecast only distributes it.

## Hard rules for this repo

- **Clean-room.** Written from scratch. No code, names, docs or examples from Unicorn, Mimosa, Fingrid, UAF or any
  client project. Examples use neutral fictional repos.
- English for code, README and commits.
- No AI attribution in commits, PRs or docs.

## Tech

- Node.js (>= 20), ESM, TypeScript, zero/low runtime deps.
- Tests: node:test or vitest; every adapter has golden-file tests.
- Cross-platform paths (Windows is a first-class target).

## Design

`docs/design.md` is the authoritative spec (source layout, ownership model, manifest, adapter interface, config,
CLI, required test scenarios). Implement from it; if reality contradicts it, update the doc in the same change.
Sections marked **[frozen]** are on-disk or CLI formats: change them deliberately and note it in the changelog.

## Milestones (match the phases in docs/design.md §14)

0. Design and positioning (done): `docs/design.md`, README.
1. Foundation (S1): TypeScript toolchain, CLI shell on `parseArgs`, source loader + frontmatter, CI on 3 OS.
2. MVP (S2, S3): cast engine (plan/apply, ownership, manifest, `.git/info/exclude`), then Claude Code + Cursor
   adapters, `init`, release 0.1.0. Cursor layout must be verified first (design §15).
3. Multi-repo (S4): `targets`/workspace, source from path / git / npm. 0.2.0.
4. Drift (S5): `check`, `--json`, exit 0/1/2, GitHub Action. 0.3.0.
5. More adapters (S6): AGENTS.md + Copilot, `import`. 0.4.0.
6. Launch (S7, S8): README with GIF, example repo, 1.0, write-up article.
7. Skill management (S9–S12, planned, design §17): read-only inventory and lint, then move / copy / disable,
   experimental usage report, local web UI. Additive commands only; the frozen CLI stays.
