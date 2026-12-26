# rulecast

> One source of truth for your AI-agent rules and skills, cast into **many repos** at once, without leaving a trace in git.

rulecast is a small Node.js CLI. You keep your rules, skills and agents in one folder (or a git repo, or an npm
package). `rulecast sync` writes them into the layouts that Claude Code, Codex, Cursor, AGENTS.md readers and GitHub
Copilot expect, in as many repositories as you point it at, and `rulecast check` tells you when any of them drifted. By
default it is invisible to git: generated files are hidden through `.git/info/exclude`, and a hash ledger lets it prune only
what it wrote itself.

> **Status: release candidate for 1.0.** The first npm release is pending; until it is out, build from source
> (`npm ci && npm run build`, then `node dist/cli.js ...`). Where an AI tool's file layout is not verified against that
> tool's official docs, this README says so ([supported tools](#supported-tools)).

![rulecast demo](docs/demo.gif)

## Quickstart (30 seconds)

Requires Node.js 20 or later and git.

```sh
mkdir ai-rules && cd ai-rules
npx rulecast init                  # scaffold an example source and rulecast.config.json
npx rulecast sync ../my-app        # cast it into a repo (add --dry-run to preview)
npx rulecast check ../my-app       # exit 0: in parity, 1: drift, 2: error
```

`git status` in `my-app` stays clean: nothing was added to a tracked file, and the generated files are hidden through
`.git/info/exclude`. Edit a file under `ai-rules/rulecast-source/`, run `sync` again, and every target follows.
To see all of it working on two throwaway repos, use [examples/](examples/).

## Run from a clone

Until the first npm release, run rulecast from a checkout. `npm ci` also builds it (the `prepare` script).

```sh
git clone https://github.com/MatyasBorecek/rulecast.git
cd rulecast
npm ci                             # install and build
npm run ui                         # open the local skills page in your browser
npm run rulecast -- skills list    # any other command: npm run rulecast -- <command> [options]
```

For a global command, run `npm link` in the clone once. After `git pull`, run `npm run build` again.

The skills commands and the page show your personal skills, plugins and the repo of the working directory. `npm run`
starts in the clone, so point it at your work with `--cwd`: `npm run ui -- --cwd ../my-app`. To cover more repos, pass
`--root <dir>` to a `skills` command, or put a `rulecast.config.json` with `targets` in a parent folder of your
checkouts ([Many repos](#many-repos-the-workspace-config)); a config without `source` is enough for the inventory.

## How it works

**Source.** A folder with `rules/`, `skills/`, `agents/` and `docs/` (all optional). Rules are Markdown with a small
frontmatter (`description`, `globs`, `alwaysApply`, `targets`). Skills and agents are copied byte for byte. A source
can also be `github:org/repo#v3.1.0`, `git+https://...#ref` or `npm:@acme/ai-rules@3.1.0`.

**Adapters.** One adapter per tool turns the source into that tool's layout. What a tool cannot express is skipped
with a warning (`W-SKILL-UNSUPPORTED`, ...), never silently dropped.

**Stealth by default.** In the default mode rulecast changes no tracked file. It adds one marked block to
`.git/info/exclude` and keeps its state in `.git/rulecast/`. Consequences worth knowing: the state is per machine (a
fresh clone has no manifest), and tools that read only the pushed repository (Copilot cloud agent and code review)
never see stealth files. Use `--mode commit` (or `"mode": "commit"` in the config) when you want the files tracked.

**Ownership.** Every path rulecast touches has one of three classes:

| Class | Example | Rule |
|---|---|---|
| seed | `CLAUDE.md`, `AGENTS.md` | created only when missing, then yours forever |
| managed | `.claude/rules/<namespace>/...` | rulecast owns the folder; hash-verified |
| block | a region inside `AGENTS.md` (opt-in) | only the text between the markers is touched |

A ledger (`manifest.json`) records the hash of every file rulecast wrote. `sync` prunes a file only if the ledger lists
it **and** it is unmodified. A managed file you edited by hand is skipped with a warning; `--overwrite-modified`
replaces it after taking a backup, and `check` reports it as `modified`. The ledger is a record, not a proof: a lost
manifest, `--force`, `--rebuild-manifest` and `--overwrite-modified` are the opt-in operations that can go beyond it.
Full rules: [docs/design.md §5](docs/design.md#5-ownership-model-frozen).

## Supported tools

Status comes from [docs/design.md §6.1](docs/design.md#61-what-each-tool-reads-today-verification-status).

| Tool | Rules | Skills | Agents | Layout status |
|---|---|---|---|---|
| Claude Code | `.claude/rules/<ns>/**` (globs become `paths`), seed `CLAUDE.md` | `.claude/skills/<name>/` | `.claude/agents/<ns>/` | **Verified** against Claude Code docs |
| Codex | `AGENTS.md` (shared with the AGENTS.md adapter) | `.agents/skills/<name>/` | `.codex/agents/<ns>--<name>.toml` (converted from Markdown) | **Verified** against the Codex docs (skills, subagents, AGENTS.md); opt-in: `"adapters": ["claude", "codex"]` |
| AGENTS.md | seed `AGENTS.md`, or an opt-in managed block (commit mode) | not supported | not supported | **Verified** (agents.md) |
| GitHub Copilot | `.github/instructions/<ns>/*.instructions.md` with `applyTo`, seed `copilot-instructions.md` | skipped: path **unverified** | `.github/agents/`, opt-in (`agents: true`) | Instructions and agents **verified** (GitHub docs); skills unverified |
| Cursor | `.cursor/rules/<ns>--<id>.mdc` (flat) | skipped | `.cursor/agents/<ns>/`, flagged unverified | **Unverified** against official docs (secondary sources only); the flat layout is chosen because it is safe either way |

Not verified for any tool: that it loads files hidden by `.git/info/exclude` (local editors and CLIs read the working
tree, so it very likely works; Cursor's indexer may honour ignore rules). If something does not show up, try
`--mode commit`.

## Many repos: the workspace config

A `rulecast.config.json` can live outside every repo, for example in the folder that holds your checkouts:

```json
{
  "schema": 1,
  "source": "github:acme/ai-rules#v3.1.0",
  "adapters": ["claude", "cursor", "agentsmd", "copilot"],
  "targets": ["./repos/*"]
}
```

```sh
cd workspace
npx rulecast sync          # every repo under repos/, one summary table
```

```text
repo             created  updated  unchanged  pruned  skipped  warnings  status
repos/notes-web       12        0          0       0        0         0  ok
repos/todo-api        12        0          0       0        0         0  ok
```

A failing repo is reported and the others still run (exit 2 at the end). Per-repo overrides (`adapters`, `mode`,
`exclude`, `disabled`) go in the `targets` entries or in `<git-dir>/rulecast/local.json`; the full schema is
[schema/config.schema.json](schema/config.schema.json), the precedence rules are in
[docs/design.md §9–10](docs/design.md#9-configuration-and-source-resolution). The ready-to-run version of this is
[examples/workspace](examples/workspace).

## CI

`rulecast check --json` gives a stable report and an exit code (0 clean, 1 drift, 2 error); a composite GitHub Action
wraps it. For a fresh-clone gate use commit mode, since stealth state lives only on the machine that ran `sync`.
Details, the drift kinds and a workflow: [docs/ci.md](docs/ci.md).

## Commands

| Command | What it does |
|---|---|
| `rulecast init [dir]` | scaffold an example source and a consumer config (never overwrites) |
| `rulecast sync [targets...]` | cast the source into the target repos (`--dry-run`, `--mode`, `--adapters`, `--no-prune`, ...) |
| `rulecast check [targets...]` | report drift, write nothing (`--strict`, `--require-pinned`, `--json`) |
| `rulecast import [repo] --to <dir>` | turn an existing `.claude/`, `.cursor/rules`, `.github/instructions` or `AGENTS.md` setup into a source folder |
| `rulecast skills list` | every Claude Code skill and command on this machine, with scope, owner and override (`--scope`, `--root`, `--plugins`) |
| `rulecast skills show <name\|id>` | the winning copy, shadowed copies and a per-file comparison |
| `rulecast skills doctor` | duplicates, drift, shadowing, frontmatter and listing-budget problems, instruction files that are not UTF-8 (`--strict`; exit 1 on findings) |
| `rulecast skills cost` | the size of the always-loaded skill listing against the budget (`--context`) |
| `rulecast skills move <name\|id> --to <dest>` | move a skill between personal scope and a repo (`--dry-run`, `--replace`, `--allow-tracked`) |
| `rulecast skills copy <name\|id> --to <dest>` | the same, keeping the original |
| `rulecast skills disable <name\|id>` | turn a skill off with a `skillOverrides` entry, or archive it with `--via archive` |
| `rulecast skills enable <name\|id>` | undo `disable` |
| `rulecast skills restore [run-id]` | list write runs, or put one run's backups back |
| `rulecast skills usage` | count skill uses in your local Claude Code transcripts (experimental; `--since`, `--cache`) |
| `rulecast audit` | how your Claude Code sessions went against the period before: context size, compactions, cost, tool errors, commits without a check (experimental; `--since`, `--until`) |
| `rulecast repeats` | instructions you keep retyping, as candidates for a rule, hook or skill (experimental; `--since`, `--until`, `--min-sessions`) |
| `rulecast ui` | a local web page over the same inventory (experimental; `--port`, `--open`) |

`rulecast <command> --help` lists every flag. Writing a new adapter: [docs/adapters.md](docs/adapters.md).

## Skills inventory

Skills pile up in the personal folder, in every repo, in nested folders and in plugins. The skills commands show
what exists, which copy wins for a name, which copies drifted apart and what the skill listing costs. They are
independent of `sync`: they work on whatever is on this machine. Add `--json` for one stable document per command.

```sh
rulecast skills list                 # everything, with scope, owner and override
rulecast skills doctor --strict      # exit 1 on findings
rulecast skills move deploy --to project --dry-run
```

- **Read-only:** `list`, `show`, `doctor`, `cost` and `usage` never write anything.
- **Writing is planned first:** `move`, `copy`, `disable`, `enable` and `restore` build a plan and check it against
  the disk. `--dry-run` prints it and writes nothing. A blocked plan exits 2.
- **Backups:** folders are copied byte for byte, verified, and backed up before anything is removed. Backups live in
  rulecast's state folder, not in your repos. `rulecast skills restore` lists the runs, and `restore <run-id>` puts one
  back. It never overwrites. An interrupted run is finished or rolled back when the next write command starts.
- **Settings edits are strict:** `disable` changes only `skillOverrides.<name>`, keeps the rest of the file as it was,
  and refuses files with comments or duplicate keys.
- **Experimental:** `skills usage` reads Claude Code's undocumented transcript format and may miss uses; it shows only
  skill names that exist in your inventory. `rulecast ui` is a local page for the same operations; it listens on
  `127.0.0.1` only, is reachable only through the one-time link it prints, and stops after 30 minutes without use.

Full specification: [docs/design.md §17](docs/design.md#17-skill-inventory-and-management-s9s12).

## Transcript reports (experimental)

Rules and skills only help when you see what goes wrong. `rulecast audit` reads your local Claude Code transcripts and
compares a period with the one before it, so a bad setting or a growing context shows up as a changed number.
`rulecast repeats` finds what you type again and again, so you can write it down once:

```sh
rulecast audit                       # the last 30 days against the 30 before
rulecast audit --since 7d --json
rulecast repeats                     # everything typed in 3 or more sessions
```

```text
  1. "do not write anything to Jira"
     hook: 12 prompt(s) in 11 session(s), 2026-05-04 to 2026-06-26
     also "dont comment in jira", "nic nepiš do Jiry"
```

- **Local and read-only:** nothing is sent, stored or changed, and no model is involved. The audit prints numbers, tool
  names, project folder names and session ids, never prompt text, commands or paths. `repeats` prints your own wording
  (credentials redacted), so look before you share its output.
- **Words, not meaning:** `repeats` groups by a small Czech and English word list and tolerates typos. Other languages
  only group when the words are the same. The suggested home is a hint; rulecast writes nothing for you.
- **Experimental:** the transcript format is undocumented and may change. The cost is Claude Code's own API-equivalent
  figure, not a bill. Claude Code deletes transcripts after 30 days by default (`cleanupPeriodDays`), which also limits
  the comparison.

Definitions: [docs/design.md §18](docs/design.md#18-transcript-reports-audit-and-repeats-s13-experimental).

## How it compares

Read on 2026-12-11 from each project's public README and docs (versions below); sources, caveats and "not found"
cells are spelled out in [docs/comparison.md](docs/comparison.md). "Not found" means not found in the pages read, not
"does not exist".

| | [rulesync](https://github.com/dyoshikawa/rulesync) 46.0.0 | [ruler](https://github.com/intellectronica/ruler) 0.3.46 | rulecast 0.3.0 |
|---|---|---|---|
| Tools supported | ~80 table entries (rules, MCP, commands, subagents, skills, hooks, permissions per tool) | 32 agents plus an `AGENTS.md` pseudo-target | **5** (Claude Code, Codex, Cursor, AGENTS.md, Copilot) |
| MCP, hooks, permissions | yes | MCP yes | **no** (out of scope) |
| One command into many separate repos | not found (`outputRoots` is for directories inside one project) | not found | **yes** (list, globs or workspace folder; per-repo report; failure isolation) |
| Source from git / npm | yes (`github`, `git`, `npm` experimental) with lockfiles | not found | yes (`github:`, `git+`, `npm:`), no lockfile: pin the ref and use `--require-pinned` |
| Hide generated files from git | optional (`gitignoreDestination: "gitexclude"`) | optional (`--gitignore-local`) | default (`.git/info/exclude`, state in `.git/`); both others can also use `.git/info/exclude` |
| Drift check | `generate --check` (exit 1) | no check command; CI pattern: apply, then `git status` | `check`: typed drift kinds, `--json`, exit 0/1/2, across repos |
| Import existing files | yes (`import`, `convert`) | not found | yes (`import`) |
| Pre-existing files | root files replaced unless `preserveUnmanagedRuleContent`; `--delete` sweeps orphans | `.bak` backups, `ruler revert` | per-file hash ledger: prune only what it wrote and is unmodified; backup before overwrite; **no revert command** |
| GitHub Action | not found | not found (example workflows) | yes (composite, in this repo) |
| Runtime dependencies | 15 | 4 | 1 (`yaml`) |
| Node.js | >= 22.22 | ^20.19, ^22.12 or >= 23 | >= 20 |
| Maturity | version 46.0.0 on npm | version 0.3.46; README banner says "Beta Research Preview" | new; first release pending |
| License | MIT | MIT | MIT |

Ties and gaps, plainly: for **one repo, many tools, config committed**, rulesync or ruler is the better choice, since
they support far more tools and rulesync also does MCP, hooks and permissions. All three can write to
`.git/info/exclude`; all three are MIT. Choose rulecast when the unit of work is **many repos** you may not be able to
commit AI config into, when you want one versioned team package cast everywhere with zero git footprint, and a
drift report across all of them.

## FAQ

**Does it touch my tracked files?** Not in stealth mode (the default). Seeds (`CLAUDE.md`, `AGENTS.md`) are created only if
missing and are hidden through `.git/info/exclude` too, until you edit one: from then on it is yours, and after the next `sync` it shows up in
`git status` like any file you wrote. In commit mode everything rulecast writes is tracked.

**What if someone edits a generated file?** `check` reports `modified`; `sync` skips it with a warning. Move the edit
into the source, then `sync --overwrite-modified` (it backs the file up first).

**How do I stop a repo from being cast?** `{"disabled": true}` in `<git-dir>/rulecast/local.json`, or `disabled: true`
on its `targets` entry. `rulecast sync` reports it as skipped.

**Why is my skill or agent missing in Cursor or Copilot?** Those layouts are unverified, so rulecast skips skills there
and gates agents. The warning names the code and how to silence it (`targets: { exclude: [...] }` in the skill's
frontmatter).

**Can CI check a stealth cast?** Not from a fresh clone, because the manifest lives in `.git/`. Use commit mode for the
CI repo. See [docs/ci.md](docs/ci.md).

**Does it send anything anywhere?** No telemetry and no service. The only network access is fetching a git or npm
source you configured.

**Windows?** First-class: the test suite and CI run on Windows, macOS and Linux.

**Known gaps?** See [docs/roadmap.md](docs/roadmap.md).

## Contributing

[CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## License

MIT
