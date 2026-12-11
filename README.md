# rulecast

> One source of truth for your AI-agent rules and skills, cast into **many repos** at once, without leaving a trace in git.

**Status:** pre-1.0: `init`, multi-repo `sync`, `check` and `import` work for **Claude Code**, **Cursor**, **AGENTS.md** and **Copilot** (the Cursor layout is not yet verified against official docs, see [docs/design.md](docs/design.md#61-what-each-tool-reads-today-verification-status)). Writing your own adapter: [docs/adapters.md](docs/adapters.md).

## The problem

Your team uses more than one AI coding agent (Claude Code, Cursor, Copilot, anything that reads `AGENTS.md`), and each
wants its rules somewhere different. Tools exist that turn one folder into every layout *inside one repo whose config
you commit*. The harder situation is a team with dozens of repositories, some of which you do not own or may not add
AI config to, where the rules must stay identical and current everywhere.

## What rulecast does differently

1. **Cast into N repos.** `rulecast sync ../services/*` writes every target layout into every repo, prints one
   summary table, and one failing repo does not stop the others.
2. **Source as a versioned package.** The source is a local folder, a git ref, or `npm:@your-org/ai-rules@^3`. Repos
   just pull it; the resolved commit or version is recorded.
3. **Zero git footprint.** Generated files are hidden through `.git/info/exclude` and the bookkeeping lives in
   `.git/rulecast/`. `git status` stays clean, there is nothing to commit into someone else's repo. (Opt in to commit
   mode when you do want the files tracked.)
4. **A conservative ownership contract.** Every path is *seed-once* (created only if missing, like `CLAUDE.md`, then
   yours) or *managed* (inside a `rulecast/` namespace). A hash ledger records what rulecast wrote, so it prunes only
   files it wrote that are still unmodified, and a locally edited managed file is skipped (with a warning) unless you
   pass `--overwrite-modified`, which backs it up first.
5. **Drift check.** `rulecast check` exits 0 / 1 / 2 and speaks `--json`, across all repos. In the default stealth mode
   the state lives in `.git/`, so it suits developer machines and workspaces that ran `sync`; for a fresh-clone CI
   gate use commit mode.
6. **Import.** `rulecast import` turns an existing `.claude/`, `.cursor/` or `AGENTS.md` setup into a source folder.

## Usage

Working: `init`, `sync` for one repo or many (`rulecast.config.json`, `targets`, `workspace`, globs; sources from a folder, git or npm), `check` (drift report, exit 0 / 1 / 2, `--json`) and `import`. For a CI gate there is a GitHub Action: see [docs/ci.md](docs/ci.md).

```sh
npx rulecast init                        # scaffold a source folder and a config pointing at it
npx rulecast sync                        # cast into this repo
npx rulecast sync ../services/*          # ...or into many repos
npx rulecast sync --dry-run              # show the plan, write nothing
npx rulecast check --json                # exit 1 if any repo drifted from the source
npx rulecast import ../old-repo --to ./team-rules
```

```json
{
  "source": "npm:@acme/ai-rules@^3.1.0",
  "adapters": ["claude", "cursor"],
  "targets": ["../acme-shop", "../services/*"]
}
```

Targets at launch: Claude Code, Cursor, AGENTS.md, GitHub Copilot. Skills and agents go where the tool supports them;
elsewhere they are skipped with a warning, never silently dropped.

## Why not rulesync or ruler?

Use them when they fit; they are good tools and much broader than this one.

- **[rulesync](https://github.com/dyoshikawa/rulesync)** supports far more tools (and MCP, hooks, permissions), has
  import, a `--check` mode, remote sources and an option to use `.git/info/exclude`. If you work in one repo, want
  many tools, and commit the config, choose it.
- **[ruler](https://github.com/intellectronica/ruler)** is the simplest path from one `AGENTS.md`-style source to many
  agents in one repo, with backups and revert.

Choose rulecast when the unit of work is *many repos*, you cannot or do not want to commit AI config into them, and you
want a verifiable record of exactly which files rulecast wrote, plus a drift check. rulecast deliberately supports
four targets and no MCP/hooks so those four are done well. Comparison details (with caveats) are in
[docs/design.md](docs/design.md#1-positioning).

## Roadmap

See [CLAUDE.md](CLAUDE.md) for milestones. 0.1: single repo, Claude Code + Cursor. 0.2: multi-repo and remote sources.
0.3: `check`. 0.4: AGENTS.md, Copilot, `import`. 1.0: docs, example repo, release.

## License

MIT
