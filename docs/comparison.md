# Comparison with rulesync and ruler

Checked on **2026-12-11** against the public READMEs, docs sites and npm registry metadata (no source code was read;
clean-room). Versions: **rulesync 46.0.0** (npm `latest`), **ruler 0.3.46** (npm `latest`, published
2026-10-22T15:40:52Z), **rulecast 0.3.0** (this repository). "Not found" means not found in the pages listed below,
not "does not exist". Counts and "experimental" labels go stale; re-check before quoting them.

## Sources

rulesync:

- README: https://github.com/dyoshikawa/rulesync (tools tables, deprecation notes, install paths)
- npm metadata: https://registry.npmjs.org/rulesync/latest (version, MIT, `engines.node >=22.22.0`, 15 runtime dependencies)
- https://rulesync.dyoshikawa.com/reference/cli-commands (`generate --check`, `import`, `convert`, `install`, `gitignore`, `--delete`)
- https://rulesync.dyoshikawa.com/guide/configuration (`outputRoots`, `gitignoreDestination` with `gitexclude`, `preserveUnmanagedRuleContent`)
- https://rulesync.dyoshikawa.com/guide/declarative-sources (`github`, `git`, `npm` experimental, lockfiles, `install --frozen|--outdated`)
- https://rulesync.dyoshikawa.com/guide/separate-input-root (`--input-roots`)
- Pages **not** read: global-mode, dry-run, supported-tools, MCP server, FAQ.

ruler:

- README: https://github.com/intellectronica/ruler (supported agents table, `.ruler/` layout, `apply` / `init` / `revert`, nested mode, `.gitignore` handling, backups, CI examples, MCP)
- npm metadata: https://registry.npmjs.org/@intellectronica/ruler/latest and https://registry.npmjs.org/@intellectronica/ruler (publish time)

rulecast: this repository, `docs/design.md` and the CLI itself.

## Cell by cell

| Claim in the README table | Source | Note |
|---|---|---|
| rulesync supports ~80 table entries | README tools tables | The README gives no total; 78 tool rows plus 2 open-standard rows were counted by hand. Some rows are variants or plugins. |
| ruler supports 32 agents + `AGENTS.md` pseudo-target | README "Supported AI Agents" table (33 rows) | The `agentsmd` row only ensures a root `AGENTS.md` exists. |
| rulesync does MCP, hooks, permissions | README tables, cli-commands | |
| ruler does MCP, not hooks/permissions | README | No hooks or permissions found. |
| rulesync: no one-command multi-repo | configuration, separate-input-root, cli-commands | `outputRoots` lists directories (monorepo packages) inside one project; `--input-roots` reads a shared source from any cwd but writes to the current project. A loop over repos with `--input-roots` is possible; it is just not a built-in with a per-repo report. |
| ruler: no multi-repo | README | "Nested" mode (experimental) discovers several `.ruler/` folders inside one project. |
| rulesync sources: `github`, `git`, `npm` (experimental), lockfiles | declarative-sources | `install --frozen` / `--outdated` exist. |
| ruler: no remote sources | README | Remote URLs appear only for MCP servers. Not found. |
| rulesync `gitexclude` | configuration | `gitignoreDestination: "gitexclude"` writes `.git/info/exclude`; the default is `.gitignore`. |
| ruler `--gitignore-local` | README | Default edits `.gitignore` in a marked block; `--no-gitignore` opts out. |
| rulesync `generate --check` | cli-commands | Exit 1 when files are out of date. |
| ruler: no check command | README | Has `--dry-run`; the README's CI example runs `apply` and fails on a dirty `git status`. |
| rulesync `import`, `convert` | cli-commands, quick-start | |
| ruler: no import | README | `init` only scaffolds. Not found. |
| rulesync pre-existing files | configuration, cli-commands | Root files replaced unless `preserveUnmanagedRuleContent`; `--delete` is opt-in. |
| ruler backups | README | `.bak` copies (default on) and `ruler revert`. |
| GitHub Action: not found for either | README, docs | Both document example workflow YAML; neither names a reusable action. |
| Runtime dependencies: 15 / 4 / 1 | npm `latest` metadata (`npm view <pkg> dependencies`); rulecast: `package.json` | ruler: zod, yargs, js-yaml, @iarna/toml. |
| Node versions | npm metadata | rulesync `>=22.22.0`; ruler `^20.19.0 || ^22.12.0 || >=23`; rulecast `>=20`. |
| ruler "beta research preview" | README banner | |
| Maturity row | npm `latest` versions; ruler README banner | Only versions and the banner are stated; no judgement on activity or popularity. |
| License MIT (rulesync, ruler) | npm `latest` metadata `license` field; rulecast: `LICENSE` | |
| rulecast: 4 tools, hide by default, many repos | `docs/design.md` §5, §6, §11 and the test suite | Own product, stated from this repository. |

## Where rulecast is behind

- Four tools versus dozens; no MCP, hooks or permissions.
- No lockfile for git/npm sources (pin a ref and use `check --require-pinned`).
- No `revert` command (backups exist for `--overwrite-modified` / `--force`).
- A brand-new project: neither tool's maturity, ecosystem or issue history.
- The Cursor layout is unverified against official docs ([design.md §6.1](design.md)).
