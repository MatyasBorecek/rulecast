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

## Milestones

1. MVP: source → Claude Code + Cursor, single repo, non-destructive write, `.git/info/exclude`.
2. Multi-repo / workspace mode (glob or list of repos).
3. `check` (drift) + CI example.
4. AGENTS.md + Copilot adapters.
5. README with GIF, npm release, write-up article.
