# rulecast design

Status: **decided in phase S0** (2026-12-11). Later phases implement this; changes to anything marked **[frozen]**
need a note in the changelog because they alter on-disk formats or the public CLI.

Contents: 1 Positioning · 2 Concepts and vocabulary · 3 Source layout · 4 Rule frontmatter · 5 Ownership model ·
6 Targets, namespaces, capabilities · 7 Manifest and git hygiene · 8 Adapter interface · 9 Configuration and
source resolution · 10 Multi-repo mode · 11 CLI surface · 12 Dependencies · 13 Test scenarios · 14 Phase map ·
15 Open questions · 16 Changelog · 17 Skill inventory and management (S9–S12)

---

## 1. Positioning

### 1.1 Landscape (public READMEs and docs only, read 2026-12-11)

| | rulesync (dyoshikawa) | ruler (intellectronica) | rulecast |
|---|---|---|---|
| Source folder | `.rulesync/` (`rules/`, `commands/`, `subagents/`, `skills/`, plus `mcp.jsonc`, `hooks.jsonc`, `permissions.jsonc`) | `.ruler/` (`AGENTS.md`, other `*.md` read recursively, `skills/`, `agents/`, `ruler.toml`) | A folder or package: `rules/`, `skills/`, `agents/`, `docs/`, optional `seed/` + `rulecast.source.json` |
| Config | `rulesync.jsonc` (+ `rulesync.local.jsonc`) | `.ruler/ruler.toml` | `rulecast.config.json` (consumer side may live outside the repo) |
| Rule metadata | Rich frontmatter: `root`, `localRoot`, `targets`, `description`, `globs`, per-tool blocks | Plain Markdown, no documented frontmatter; files concatenated with `<!-- Source: -->` comments | `description`, `globs`, `alwaysApply`, `targets` include/exclude, optional per-adapter passthrough |
| Targets | Very many tools (~80 README table entries at 2026-12-11; rules / ignore / MCP / commands / subagents / skills per tool) | Dozens of agents (~33 at 2026-12-11), mostly via a concatenated `AGENTS.md`/`CLAUDE.md`; native skills and subagents for some | 4 deliberately: Claude Code, Cursor, AGENTS.md, Copilot |
| MCP / hooks / permissions | Yes | MCP yes | Out of scope (non-goal until 1.0) |
| Multi-repo | No documented first-class support. `outputRoots` writes into several directories (monorepo packages); `--input-roots` / `sources` let one repo consume shared content; global mode targets `~` | None documented. "Nested" mode finds several `.ruler/` dirs inside one repo (experimental); global config fallback | **First-class**: one command casts into N repos (list/globs/workspace dir), per-repo report, one failure does not stop the rest |
| Source from elsewhere | `fetch`, declarative `sources` (github/git; npm marked experimental) + `install`, lockfile | Not documented | Path / git URL+ref / npm `pkg@range`, resolved commit/version recorded in the manifest |
| Git hygiene | `rulesync gitignore` subcommand; `.gitignore` by default, optional `gitexclude` (`.git/info/exclude`) or `gitattributes`; shared settings files deliberately not ignored | Edits `.gitignore` by default (managed block); `--gitignore-local` uses `.git/info/exclude`; opt-out flag | Default **stealth**: `.git/info/exclude` block + manifest in `.git/`. Opt-in **commit** mode. Nothing tracked is ever touched in stealth mode |
| Existing files | `init` never overwrites; `generate` overwrites generated outputs; root files replaced wholesale unless `preserveUnmanagedRuleContent` (fenced markers); `--delete` sweeps orphans in managed dirs | `.bak` backups of pre-existing files (default on), `revert` restores/removes | **Ownership model**: owned (never touched), seed-once, managed (own namespace, hash-verified). Prune only what the manifest says we wrote and that is still unmodified |
| Drift check | `generate --check` (exit 1), `install --outdated`, `doctor` | None documented (CI pattern: apply + `git status`) | `check` with typed drift kinds, `--json`, exit 0/1/2, across many repos |
| Import | `import --targets <tool>`, `convert --from --to` | Not documented | `import` into the source folder, dedupe |

Caveats: rulesync's docs were only partly read (supported-tools and global-mode pages were not; declarative-sources was read in S7);
ruler's README was read in part (the tail came back summarised); neither project's code was read, and none will be
(clean-room). "None documented" / "Not documented" means *not found in the parts read on 2026-12-11*, not "does not
exist"; counts and "experimental" labels go stale. rulesync's `rulesync.local.jsonc` plus `gitexclude` already covers
part of the "do not commit the config" case. **S7 re-verified this table on 2026-12-11 (rulesync 46.0.0, ruler 0.3.46); cell-level sources and wording are in [comparison.md](comparison.md).** No cell changed.

### 1.2 What this means

The earlier assumption "nobody does sources from git/npm or `check`" is **wrong**: rulesync has declarative
git/npm sources, a lockfile, `--check`, `gitexclude` and `import`. Claiming those as unique would be dishonest and
easy to disprove. What neither tool treats as the core design problem:

1. **N repos as the unit of work.** One invocation, a per-repo result table, failure isolation, per-repo overrides,
   a workspace config that lives *outside* the repos. (rulesync's `outputRoots` targets directories inside one repo.)
2. **No tracked or visible files by default.** Stealth is the default: no tracked file changes and `git status`
   stays clean; state lives in `.git/` and the footprint is one marked block in `.git/info/exclude`. Caveats, stated
   once: seeds become visible on purpose once the user edits them; commit mode adds tracked files; manifests are lost
   when a repo is re-cloned (stealth casts are per machine).
3. **A verifiable, conservative ownership contract.** rulecast writes only (a) files in its own namespace, (b) seed
   files that did not exist, and deletes only files that the manifest records *and* that are byte-identical to what it
   wrote. It is a ledger, not a proof: it can be weakened by a lost/rebuilt manifest, `--force`, `--rebuild-manifest`
   adoption and `--overwrite-modified` (the only operations that can delete or overwrite something the ledger does
   not vouch for; each is opt-in). rulesync (`--delete` is opt-in) and ruler (`.bak` backups, `revert`) have their
   own safety nets; the difference is that rulecast's is a per-file hash ledger shared by `sync`, `check` and prune.
4. **Small and boring.** Four targets, no MCP/hooks, ~1 dependency. Quality of those four (golden-tested) over breadth.

Honest guidance (goes in the README): one repo, many tools, you commit the config → use rulesync (or ruler if you
like plain AGENTS.md). Many repos you cannot or do not want to commit AI config into, from one versioned team
package, with CI drift detection → rulecast.

---

## 2. Concepts and vocabulary

- **Source**: a directory tree (see §3) that holds the content. Comes from a path, a git ref or an npm package (§9).
- **Source model**: the parsed, validated in-memory representation of a source (§8). Adapters consume only this.
- **Adapter**: pure function from source model + options to *planned files* for one tool (§8).
- **Planned file**: `{path, content, ownership, …}` – what an adapter wants on disk. Never touches the disk.
- **Plan**: planned files compared with disk + manifest; produces actions (create, update, unchanged, prune, skip-*).
- **Target repo**: a directory that receives casts (a git repo, or a plain directory with the fallback manifest).
- **Cast** = one `sync` run. **Drift** = disagreement between disk, manifest and what a fresh plan would write.
- **Stealth mode** (default) and **commit mode** (opt-in): see §7.

All paths in model, manifest and JSON output are **POSIX-style, repo-relative, case-preserving**. The engine converts
to native paths only at the I/O boundary.

---

## 3. Source layout [frozen]

```text
<source root>/
  rulecast.source.json      optional; source-level defaults (see §9.4). NOT the consumer config (§9.1)
  rules/
    <any/nesting>/<name>.md       one rule per file; id = path without extension, POSIX ("style/naming")
  skills/
    <name>/SKILL.md               Claude/Agent-Skills layout; siblings (scripts, refs) travel with it
    <name>/...
  agents/
    <name>.md                     subagent definition (frontmatter + body); id = file stem
  docs/
    **/*                          reference material, copied verbatim (rules may link to it)
  seed/
    CLAUDE.md  AGENTS.md  .github/copilot-instructions.md   optional content for seed-once files (see §5);
                                  the path mirrors the repo-relative target path
```

Rules:

- Every top-level folder is optional. An empty source is valid (sync then prunes everything we wrote earlier).
- File types: `rules/**/*.md` only (`.mdc` is a *target* format, not a source format). Other files in `rules/` are
  an error `E-SRC-UNKNOWN-FILE` (typos should not be silently ignored); files and directories starting with `.` or `_` are
  ignored in `rules/` (and in `agents/`, and as top-level entries of `skills/`). In `seed/` only the known seed paths (`CLAUDE.md`, `AGENTS.md`, `.github/copilot-instructions.md`) are
  accepted; anything else is `E-SRC-UNKNOWN-FILE`. Inside skill dirs `.DS_Store`, `Thumbs.db`, `__pycache__/` and
  `.git/` are skipped.
- **Id charset.** Each `/`-separated rule id segment matches `[a-z0-9][a-z0-9._-]*` (NFC, lowercase), must not end in
  `.` and its part before the first `.` must not be a Windows reserved device name (`aux.txt` is reserved too, as on Windows) (`con`, `prn`, `aux`, `nul`, `com1`–`9`, `lpt1`–`9`); violations
  are `E-SRC-BAD-ID`. Ids are therefore unique case-insensitively by construction. Skill and agent names:
  `[a-z0-9][a-z0-9-]*`, same reserved-name rule. Duplicate skill or agent names → error.
- **Symlinks and junctions in a source tree are rejected** (`E-SRC-SYMLINK`): a git source can contain a link to
  `~/.ssh/…` which would otherwise be copied into repos (on Windows git often checks links out as plain files,
  so behaviour must not depend on the OS). `path` (§9.3) and `extraSource` must not contain `..` segments or resolve
  outside the fetched tree (`E-SRC-PATH`); the S1 source config has no such keys, so this check ships with S4.
- A skill directory must contain `SKILL.md`; the whole directory is copied, bytes unchanged (binary safe).
- An agent must have `name` (equal to the file stem) and `description` in its frontmatter (Claude Code skips agents
  without them, so rulecast validates early).
- **Skills and agents are passthrough**: rulecast copies bytes and never re-serialises their frontmatter. It parses
  them only to validate and to read `name`/`description`/`targets`. This keeps Claude-only fields (`allowed-tools`,
  `model`, `hooks`, …) working without rulecast having to know them.
- `docs/` is cast to `.rulecast/docs/` in each repo (all adapters, managed, excluded in stealth mode). Rules reference
  it by relative path (`.rulecast/docs/api-style.md`); Claude can `@`-import it. It is the only place not tied to
  one tool's layout.
- `seed/` holds optional bodies for seed-once files. If missing, adapters generate a minimal seed (a short
  pointer/index; see §6.4).

Source model (TypeScript, in `src/source/model.ts`):

```ts
interface SourceModel {
  root: string;                         // absolute, informational only
  rules: Rule[];                        // sorted by id
  skills: Skill[];                      // sorted by name
  agents: Agent[];                      // sorted by name
  docs: SourceFile[];                   // sorted by path
  seeds: Record<string, string>;        // key = repo-relative path, e.g. "CLAUDE.md", ".github/copilot-instructions.md"
  config: SourceConfig;                 // §9.4
  diagnostics: Diagnostic[];            // loader warnings (never errors; errors are thrown as one `SourceLoadError` carrying every error and warning found, `errors: Diagnostic[]`)
}
interface Rule   { id: string; origin: string; meta: RuleMeta; body: string; }
interface Skill  { name: string; description: string; origin: string; targets: TargetFilter;
                   files: SourceFile[]; }                 // includes SKILL.md
interface Agent  { name: string; description: string; origin: string; targets: TargetFilter;
                   raw: Uint8Array; }                     // full file bytes, unchanged
interface SourceFile { path: string; bytes: Uint8Array; }  // path relative to its folder, POSIX
```

Everything is sorted so adapter output is deterministic. **Rule files** are normalised on load (LF, BOM stripped)
because rulecast re-emits them. **Skills, agents and docs keep their raw bytes** in the model (a BOM or CRLF inside
them is preserved on disk); they are decoded (BOM stripped) only for frontmatter parsing. Line-ending
normalisation exists only inside the *hash function* (§5), and only for text files.

---

### 3.1 Loader behaviour fixed in S1

Details the sections above left open; the loader (`src/source/load.ts`) implements exactly this.

- **Errors are collected, not fail-fast.** `loadSource` reports every problem it can find in one pass.
- **Skills.** The name is the directory name (charset above). `SKILL.md` is required (`E-SRC-SKILL-NO-SKILLMD`).
  A frontmatter `name` that differs from the directory is `W-SKILL-NAME-MISMATCH`; two skills declaring the same
  name are `E-SRC-DUPLICATE-NAME`. A missing `description` is `W-SKILL-NO-DESCRIPTION` (description `""`).
- **Agents.** `agents/<name>.md`, flat. Frontmatter needs `name` (equal to the file stem, else
  `E-AGENT-NAME-MISMATCH`) and `description` (`E-AGENT-MISSING-FIELD`).
- **Rules.** Non-manual rules need a non-empty body (`E-RULE-EMPTY-BODY`); `W-RULE-NO-DESCRIPTION` only fires for
  manual rules. Unknown frontmatter keys are `W-RULE-UNKNOWN-FIELD` and kept in `meta.extra`.
- **Encoding.** Text files that the loader parses must be valid UTF-8 (`E-SRC-ENCODING`). YAML alias expansion is
  capped (100) so an alias bomb is an `E-FM-YAML`, not a hang.
- **Source config** (`rulecast.source.json`): `E-CONFIG-BAD-JSON`, `E-CONFIG-BAD-VALUE`,
  `E-CONFIG-UNKNOWN-KEY` (with did-you-mean), `W-CONFIG-IGNORED-KEY` for consumer-only keys, `E-SOURCE-TOO-NEW`.
- **Ordering** of every list is by Unicode code point, never by locale.

---

## 4. Rule frontmatter [frozen]

```markdown
---
description: Naming conventions for TypeScript sources
globs: ["src/**/*.ts", "test/**/*.ts"]     # string (comma separated) or list
alwaysApply: false                          # default false
targets:                                    # optional; default = all configured adapters
  include: [claude, cursor]                 # shorthand: targets: [claude, cursor]
  exclude: [copilot]
claude:  { }                                # optional per-adapter passthrough, see below
---
Rule body in Markdown.
```

| Field | Type | Meaning |
|---|---|---|
| `description` | string | One line. Used by Cursor "agent requested" and Copilot/Claude as human-readable context. Warning `W-RULE-NO-DESCRIPTION` only for `requestable`/`manual` rules (scoped and always rules do not need one). |
| `globs` | string \| string[] | File globs the rule applies to (Cursor `globs`, Claude `paths`, Copilot `applyTo`). rulecast **does not evaluate** globs. A string is split on commas **outside `{}`** (so `src/**/*.{ts,tsx}` stays one glob). Adapters translate syntax: Claude/Cursor receive the list as is; Copilot `applyTo` is the comma-join with brace globs kept intact; a leading `./` is stripped; negation (`!`) is `E-RULE-BAD-GLOB` (no target supports it uniformly). |
| `alwaysApply` | boolean | Loaded in every session. |
| `targets` | list \| `{include, exclude}` | Adapter ids. `include` empty/missing = all; `exclude` wins over `include`. Unknown id = `E-RULE-UNKNOWN-TARGET`. |
| `claude`, `cursor`, `copilot`, `agentsmd` | map | Optional adapter passthrough, merged into that adapter's emitted frontmatter (adapter validates keys, unknown keys → warning). **It can add keys but never override a key derived from the common fields** (`paths`/`globs`/`applyTo`/`alwaysApply`/`description`); an attempt is `W-RULE-PASSTHROUGH-IGNORED`. These are *rule frontmatter* keys, unrelated to config keys of the same name (adapter options live only under `adapters.<id>` in the config, §9.2). |

Any other top-level key is `W-RULE-UNKNOWN-FIELD` (kept in `meta.extra`, not emitted anywhere).

**Derived rule kind** (the one concept every adapter maps from):

| Kind | Condition | Cursor equivalent |
|---|---|---|
| `always` | `alwaysApply: true` | Always |
| `scoped` | not always, `globs` non-empty | Auto Attached |
| `requestable` | not always, no globs, has `description` | Agent Requested |
| `manual` | none of the above | Manual (`@rule`) |

Validation (all with `file:line` positions from the loader): `globs` entries non-empty strings; no `..` or absolute
globs; `alwaysApply` must be boolean; body may be empty only for `manual`. Duplicate ids → error.

---

## 5. Ownership model [frozen]

Every path rulecast plans to write is `managed` or `seed` (declared by the adapter per planned file) or `block`. **`owned` is not declared by anyone: it is the derived state of every path that is neither
planned nor in the manifest.**

| Class | Meaning | Create | Overwrite | Prune |
|---|---|---|---|---|
| **owned** (derived) | Anything not in the manifest and not planned. e.g. hand-written `.claude/rules/team.md`, `.cursor/rules/foo.mdc` | never | **never** | never |
| **seed** | Starter file that the repo should own afterwards (`CLAUDE.md`, `AGENTS.md`, `.github/copilot-instructions.md`) | only if the path does not exist | only while unmodified and in the manifest (source seed changed → `update`) | never deleted; de-listed (see lifecycle) |
| **managed** | Inside rulecast's namespace (§6) | yes | yes if disk == manifest hash; a locally modified file is **kept** (`skip-modified`) unless `--overwrite-modified` | yes, if listed in manifest and unmodified |
| **block** *(opt-in, S6)* | A marked region inside a user file (AGENTS.md `block` mode, §6.4); manifest `kind: "block"` with the hash of the region and `block: <id>` | only in commit mode; appended after a blank line when the file has no markers, the file is created when missing | only the text between the markers, never a byte outside; the region is replaced only while it equals the manifest hash (`--overwrite-modified` backs it up first) | removes the region (and the blank line before it) only; the rest of the file stays |

**Block rules (S6).** A marker is a whole line, `<!-- <id>:begin -->` / `<!-- <id>:end -->` (default id `rulecast`), compared after
removing the line ending and trailing blanks; an indented marker is user text (marker lines inside fenced code blocks are *not* recognised: do not put them there). A BOM before a first-line marker is ignored. The region is
hashed as LF-normalised text, so CRLF never counts as an edit, and writes use the file's own line ending (the first one
found). Damaged markers (a lone begin or end, duplicates, end before begin) are never repaired: that file is skipped with
`W-BLOCK-MARKERS` and left byte-identical, the rest of the repo is processed. If the manifest knows the block but the
markers are gone, the user removed it on purpose: `W-BLOCK-REMOVED`, not re-inserted; the entry stays and the warning repeats on every sync until the block is restored by hand or `--overwrite-modified` appends it again. A region edited by
hand is kept (`W-MODIFIED-SKIPPED`) unless `--overwrite-modified`. A block file is never added to `.git/info/exclude`
(the file is the user's and tracked). The engine action is `skip-block` for every refusal above. An unplannable block
(`E-BLOCK-INVALID`) is an adapter bug. A block body that contains a marker line of its own is refused (`E-BLOCK-INVALID`), because it would corrupt the pair. Switching an AGENTS.md that rulecast created as a `seed` to `block` mode does not append a second copy: `W-BLOCK-AFTER-SEED`, file untouched (`--overwrite-modified` appends anyway). Known edge: switching from `block` (commit) to `seed` (stealth) de-lists the
entry and leaves the old region in the file.

Decision procedure per planned file (engine, §8.2). **Step 0, directory pre-pass (skills):** a skill is owned or
managed *as a unit*. If `.claude/skills/<name>/` exists and **none** of its files is in the manifest, the whole
skill is `skip-collision` (all its planned files; a half-merged skill would be worse). If some are in the manifest the
skill is ours and the per-file steps below apply; files inside the directory that are neither planned nor in the
manifest are owned (never touched, and the directory is never removed while they exist).

1. Path exists and is **not** in the manifest and class is `managed` → `skip-collision` (warning
   `W-COLLISION`): an owned file occupies a managed path. Never overwritten. (Rare in namespaced dirs; the usual case
   is skills/agents which live in flat directories.) *Exception:* a manifest entry marked `pending` is resolved first
   (§7.2 write-ahead rule), so a crashed run converges instead of colliding with its own files.
2. Path exists, class `seed` → `skip-exists` (no warning, this is the normal case).
3. Path missing → `create`.
4. Managed + in manifest + disk hash == manifest hash == planned hash → `unchanged`.
5. Managed + in manifest + disk hash == manifest hash ≠ planned hash → `update` (source changed).
6. Managed + in manifest + disk hash ≠ manifest hash → local edit. Default `skip-modified` with warning
   `W-MODIFIED-SKIPPED` (a developer's local tweak must not vanish silently from one of 30 repos). With
   `--overwrite-modified` it becomes `update`, after the old bytes are copied to
   `<git-dir>/rulecast/backup/<run-id>/<path>` (`.rulecast/backup/…` outside git) and a warning
   `W-OVERWROTE-MODIFIED`. `check` always reports it as `modified`.
7. In manifest, not planned any more → `prune` if disk hash == manifest hash; if the file is gone → just drop the
   manifest entry; if modified → `skip-prune-modified` (warning `W-PRUNE-MODIFIED`), kept and **removed from the
   manifest** (it is now the user's) unless `--force`, which deletes it.
8. After pruning, remove empty parent directories **only if** rulecast created them (tracked in the manifest as
   `dirs`) and they are now empty. Never `rmdir` a directory that held user files.

**Seed lifecycle.** A seed file we created is recorded in the manifest with `kind: "seed"` and its hash. In stealth
mode it is excluded from git *only while its hash still equals the manifest hash*.

| Seed state | Action |
|---|---|
| in manifest, disk == manifest hash, planned content changed | `update` (it is still ours; `check` reports `stale`) |
| in manifest, disk ≠ manifest hash (user edited) | **adoption**: entry and exclude line dropped, the file is the user's (shows as untracked in `git status`: "this file is now yours, commit it"). Not drift. |
| in manifest, file missing | the user removed it: **do not recreate**, not drift. S3: for a seed the entry stays as a tombstone (`deleted: true`, no hash) so later syncs do not recreate it either; the tombstone is not excluded and is dropped if the user re-creates the file |
| in manifest, its adapter is no longer configured | de-listed and un-excluded, never deleted, not `orphaned` |
| not in manifest, exists | `skip-exists`, silent |
| not in manifest, missing | `create` |

`sync` persists adoption; **`check` computes it in memory and writes nothing**. Config `seed.exclude: false` makes
seeds visible from the start.

Hard safety rules (engine, tested):

- Every planned path must normalise to inside the repo root; reject `..`, absolute paths, drive letters, and any path
  under `.git/`. The containment check uses `realpath` of the existing parent chain and compares case-insensitively
  on Windows (and macOS); 8.3 short names are resolved through `realpath` before comparing.
- Refuse to write through a symlink or junction that resolves outside the repo root (`E-UNSAFE-PATH`).
- Reject two planned files that collide after **case-folding and Unicode NFC** (`E-PLAN-CASE-COLLISION`), regardless
  of host OS, so output is identical on Windows, macOS and Linux. Reject a file-vs-directory conflict (`a` planned
  as a file and `a/b` as a file) as `E-PLAN-PATH-CONFLICT`. Windows-hostile planned paths (reserved names, trailing
  dot/space, `:`) are `E-UNSAFE-PATH`.
- Apply order: **prunes first, then creates/updates**; a prune whose case-folded path equals a planned path is
  turned into an update (a rule id changing only in case must not delete the new file on a case-insensitive disk).
  Writes are atomic per file (temp file `.rulecast-tmp-<rand>` in the same directory + rename; rename-over retries
  3× with backoff on `EBUSY`/`EPERM`, e.g. a file open in an editor). Leftover temp files are removed at the start of
  the next run, and the exclude block carries the line `.rulecast-tmp-*`. The plan is applied only after the whole
  plan is built and validated.
- **Hashing.** sha256 over the file bytes; for *text* files (extension in `.md .mdc .json .txt .yml .yaml`, and no NUL
  byte) `\r\n` is normalised to `\n` first, so CRLF conversion by `core.autocrlf` in commit mode does not read as
  drift. All other files (binary skill assets) are hashed raw. Generated text is written with LF; passthrough
  files keep their bytes (§3).

---

## 6. Targets, namespaces, capabilities

### 6.1 What each tool reads today (verification status)

| Fact | Status |
|---|---|
| Claude Code loads `.claude/rules/**/*.md` **recursively**; no frontmatter = always loaded at launch; only `paths` (globs) frontmatter is read; unknown fields ignored | Confirmed (Claude Code docs, memory page) |
| Claude Code skills: `.claude/skills/<name>/SKILL.md`, **flat** (only one level documented). The folder name is the default identity; a frontmatter `name`, when set, becomes the invoke name. Reserved names: `synced`, `anthropic-skills` | Confirmed (S3); no namespacing by folder |
| Claude Code subagents: `.claude/agents/**/*.md` scanned **recursively**, identity = `name` frontmatter (`name` and `description` required), names must be unique (on a duplicate one wins) | Confirmed |
| Claude Code `CLAUDE.md` at root or `.claude/CLAUDE.md`, `@path` imports (max 4 hops), `CLAUDE.local.md` is not auto-ignored | Confirmed |
| Claude Code reads `AGENTS.md` | **Confirmed (S3, Claude Code docs)**: only as a fallback, when no `CLAUDE.md`, `CLAUDE.local.md` or `.claude/CLAUDE.md` exists. Because rulecast seeds a `CLAUDE.md`, the seed `@AGENTS.md`-imports it when the `agentsmd` or `codex` adapter is enabled (imports work, max 4 hops) |
| Tools read git-excluded files (stealth mode) | **Unverified per tool** (S3: the Claude Code docs do not say; the working tree is read directly, so it very likely works): local editors/CLIs normally read the working tree regardless of git ignore, but indexing features (Cursor) may honour ignore rules, and Copilot cloud agent / code review run on the *pushed* repo, which never contains stealth files. Checklist item in §15; diagnostic `I-STEALTH-INERT` is emitted for Copilot in stealth mode |
| Copilot: `.github/copilot-instructions.md` (repo-wide); `.github/instructions/**/NAME.instructions.md` (subdirs allowed) with `applyTo` (comma separated globs) and optional `excludeAgent` (`code-review` or `cloud-agent`); both kinds apply together | **Confirmed in S6** (docs.github.com, read 2026-12-11, no cross-host redirect) |
| Copilot also reads `AGENTS.md` (nearest wins), or a root `CLAUDE.md` / `GEMINI.md`, in the cloud agent, code review and CLI; VS Code Chat reads only `AGENTS.md`. Code review reads from the PR head branch, so stealth files never reach it | **Confirmed in S6** |
| Copilot custom agents `.github/agents/NAME.agent.md` (frontmatter `description` required, `name`, `target`, `tools`, `model` optional; prompt body max 30,000 chars) | **Confirmed in S6** (GitHub docs). Subfolder support was not stated, so the adapter uses a flat `<ns>--<name>.agent.md`, behind the `agents` flag because the body format is Copilot's own and rulecast copies Claude agents verbatim |
| Copilot agent skills `.github/skills/` | **Unverified** (not found in the official docs in S6): skipped with `W-SKILL-UNSUPPORTED` |
| Copilot reads `.claude/` paths | **Not verified**; nothing relies on it |
| AGENTS.md: plain Markdown, no frontmatter, repo root, nested files allowed, nearest wins | Confirmed (agents.md, re-read in S6) |
| Codex reads `AGENTS.md` from the repo root down to the working directory, one file per directory (`AGENTS.override.md` wins in its directory), concatenated up to `project_doc_max_bytes` (32 KiB by default) | **Confirmed** (developers.openai.com/codex/guides/agents-md, read 2026-12-11) |
| Codex skills: `.agents/skills/<folder>/SKILL.md`, scanned in every directory from the working directory up to the repo root; frontmatter `name` and `description` are required; optional `scripts/`, `references/`, `assets/`, `agents/openai.yaml`. Nested folders inside `.agents/skills/` are not documented | **Confirmed** (developers.openai.com/codex/skills, read 2026-12-11). Flat layout, like Claude skills |
| Codex custom agents: one standalone TOML file per agent in `.codex/agents/` (project) or `~/.codex/agents/` (personal); required keys `name`, `description`, `developer_instructions`; optional `model`, `model_reasoning_effort` and others. `name` is the identity, not the file name. Subfolders are not stated | **Confirmed** (developers.openai.com/codex/subagents, read 2026-12-11). Flat `<ns>--<name>.toml` |
| Cursor: `.cursor/rules/*.mdc` with `description`, `globs`, `alwaysApply`; four rule types as in §4; subfolders; `.cursor/agents/`; reads `AGENTS.md` | **Still unverified after S3**: the cursor.com docs again answered with a redirect to a foreign host and were not followed. Only secondary sources were seen: `.mdc` with `description`/`globs`/`alwaysApply`, four rule types, plain `.md` without frontmatter ignored, reports that a `RULE.md`-folder format does not work. Subfolders, `.cursor/agents/`, skills, `AGENTS.md` reading and `globs` as string vs list are **not confirmed**, so the adapter ships the safe flat layout and emits agents behind an *unverified* flag. The maintainer must check with an installed Cursor (§15) |

Because several facts are unverified, each adapter exposes its layout as **data** (`namespace` strategy, capability
flags, file extension) rather than scattering paths through code, so a wrong assumption is a one-line fix plus
golden-file update.

### 6.2 Managed namespace per target

`<ns>` is the literal folder name `rulecast` (config `namespace`, default `"rulecast"`, `[a-z0-9-]+`).

| Target | Rules | Skills | Agents | Docs | Seed-once files |
|---|---|---|---|---|---|
| **claude** | `.claude/rules/<ns>/<id>.md` | `.claude/skills/<name>/…` (flat, see below) | `.claude/agents/<ns>/<name>.md` | `.rulecast/docs/…` | `CLAUDE.md` |
| **cursor** | **default (unverified layout): `.cursor/rules/<ns>--<flat id>.mdc`**, flat id = id with `/` replaced by `--` (`style/naming` → `rulecast--style--naming.mdc`); `E-PLAN-DUPLICATE` is checked *after* flattening. Folder layout `.cursor/rules/<ns>/<id>.mdc` becomes the default only once S3 verifies it | skip + warning (no confirmed skills concept) | `.cursor/agents/<ns>/<name>.md` *(capability flag, unverified)* | shared | none (Cursor reads AGENTS.md; no own seed) |
| **agentsmd** | one `AGENTS.md` (§6.4) | skip + warning | skip + warning | shared | `AGENTS.md` |
| **codex** | `AGENTS.md` (§6.4), planned by codex only when `agentsmd` is not enabled; otherwise the agentsmd adapter owns it | `.agents/skills/<name>/…` (flat, like Claude) | `.codex/agents/<ns>--<name>.toml` (converted to TOML, see below) | shared | `AGENTS.md` (when planned by codex) |
| **copilot** | `.github/instructions/<ns>/<id>.instructions.md`; `alwaysApply` rules go to the same folder with `applyTo: "**"` | skip + warning (`.github/skills/` unverified) | `.github/agents/<ns>--<name>.agent.md` *(flag `agents: true`; flat because subfolders are not documented)* | shared | `.github/copilot-instructions.md` |

Namespacing exceptions (tools whose loader is flat):

- **Claude skills** are flat, so there is no folder to own. A managed skill occupies `.claude/skills/<name>/`;
  ownership comes from the **manifest**, not the path. If `<name>/` exists and is not in the manifest →
  `skip-collision` for the *whole skill directory* + warning (§5 step 0). Optional `adapters.claude.skillPrefix`
  (e.g. `"rc-"`) renames the **folder** to `rc-<folder>`; `SKILL.md` bytes are passthrough. **Decided in S3:** Claude
  Code uses the folder name as the invoke name unless `SKILL.md` sets `name:`. So the prefix always avoids folder
  clashes, and it also renames the command for skills without `name:`; a skill that sets `name:` keeps its invoke
  name, so a clash on `name` is not avoided by the prefix. The option stays. Agents: the engine warns `W-AGENT-NAME-CLASH` if another
  `.claude/agents/**` file in the repo has the same `name` (agent identity is `name`, not the path).
- Any adapter whose subfolder support turns out to be false falls back to a **filename prefix** `<ns>--<id>`. The
  prefix form is also covered by the pruning rules because pruning is manifest-driven, not pattern-driven.
- **Codex skills** are flat too and follow the Claude rules above (`adapters.codex.skillPrefix`). Codex identifies a
  skill by its `name` frontmatter, so a `SKILL.md` without `name` gets `W-CODEX-SKILL-NO-NAME` (through
  `onUnsupported`); it is still copied.
- **Codex agents** are TOML, not Markdown: the adapter converts the Claude-format source. `name` and `description`
  become TOML basic strings (DEL and lone surrogates escaped or replaced), the Markdown body becomes `developer_instructions` (a multi-line basic string with `\`,
  `"""` and control characters escaped). Line 1 is a `# managed by rulecast` comment. Other frontmatter keys (`tools`,
  `model`, …) have no safe Codex mapping (Claude model ids are not Codex ones) and are left out with the info
  `I-CODEX-AGENT-FIELDS-DROPPED`.
- `docs/` always lands in `.rulecast/docs/`, one shared copy regardless of how many adapters are on.

Every managed path is excluded **per file** (never per directory), so a user-owned file placed inside a namespace
folder stays visible in `git status` and committable; the "owned files are visible" story holds everywhere.

### 6.3 Capability mapping (what happens to a feature a target lacks)

| Source feature | claude | cursor | agentsmd | copilot | codex |
|---|---|---|---|---|---|
| rule `always` | rule file, no `paths` | `.mdc` `alwaysApply: true` | included in AGENTS.md | instructions file `applyTo: "**"` | as agentsmd |
| rule `scoped` | rule file, `paths: [globs]` | `.mdc` `globs:` | **degraded**: included in AGENTS.md under a heading "Applies to: <globs>" (AGENTS.md has no scoping) + info | instructions file `applyTo: "<globs joined by ,>"` | as agentsmd |
| rule `requestable` | **degraded**: no equivalent; emitted as always-loaded rule + warning `W-RULE-DEGRADED` (config `adapters.claude.requestable: "skip"` to drop; this raises context cost, so teams may prefer `skip`) | `.mdc` with `description` only | **degraded**: included, with its description as heading | **degraded**: `applyTo: "**"` + warning (config `skip`) | as agentsmd |
| rule `manual` | skip + warning (`W-RULE-UNSUPPORTED`) | `.mdc` with no fields | skip + warning | skip + warning | as agentsmd |
| skill | native | skip + warning `W-SKILL-UNSUPPORTED` | skip + warning, **none** when `codex` is also enabled and the skill targets it (it reaches Codex there) | skip + warning | native (`.agents/skills/`) |
| agent | native | native *(flag)* | skip + warning `W-AGENT-UNSUPPORTED`, none when `codex` delivers it | skip + `W-AGENT-UNSUPPORTED` unless `agents: true` (verbatim copy + `I-COPILOT-AGENTS-UNVERIFIED`) | converted to TOML (§6.2) |
| docs | `.rulecast/docs/` | same | same | same | same |

**codex and agentsmd together.** Both would write `AGENTS.md`, so only one does: when `agentsmd` is enabled the codex
adapter leaves the file (and its rule diagnostics) to it; a rule lands in the file when it targets `agentsmd` or
`codex`, so `targets: [codex]` is not lost (`adapters.codex.mode` is then not read: `adapters.agentsmd.mode` decides).
When only `codex` is enabled it plans the same file itself, reading `targets`, `adapters.codex.mode` and diagnostics
under `codex`. The Claude `CLAUDE.md` stub `@AGENTS.md`-imports the file when either adapter is enabled.

Policy: **skip + warning**, never silently drop and never fail by default. Config `onUnsupported: "warn" | "error" |
"silent"` (default `warn`); with `error` the sync aborts for that repo before writing anything. Each skip is one
diagnostic per (feature, item, adapter) so output stays greppable. A rule or skill with explicit `targets` that
exclude the adapter produces **no** warning (that is intent, not loss). Simulating unsupported features (skills as
rules) is a deliberate non-goal.

### 6.4 The AGENTS.md adapter (S6, implemented)

- Default: **seed-once** `AGENTS.md` at the repo root. Body = `seed/AGENTS.md` if the source has one, else a generated
  document built from `always`/`scoped`/`requestable` rules (inlined, deterministic order, each under `## <id>`).
  Because it is seed-once, an existing `AGENTS.md` is never touched. This is the safe default for repos that already
  have one.
- Opt-in `agentsmd.mode: "block"`: manage a marked region
  `<!-- rulecast:begin -->` … `<!-- rulecast:end -->` inside `AGENTS.md`, creating the file if missing (set via
  `adapters.agentsmd.mode`). Because this
  edits a file git may track, it is **only allowed in commit mode**; in stealth mode it degrades to `seed`
  with the info diagnostic `I-AGENTSMD-BLOCK-DEGRADED`. The block carries the generated sections (or `seed/AGENTS.md`);
  ownership rules are in §5.
- Generated sections: `always` → `## <id>`; `scoped` → `## <id>` + a line ``Applies to: `glob` `` (info
  `I-RULE-DEGRADED`); `requestable` → `## <description>` (warning `W-RULE-DEGRADED`); `manual` → skipped
  (`W-RULE-UNSUPPORTED`).
- **Seed shadowing (S3 open item, fixed in S6).** Claude Code reads `AGENTS.md` only when no `CLAUDE.md` exists, so a
  generated `CLAUDE.md` stub would hide a hand-written `AGENTS.md`. The Claude adapter marks its *generated* stub with
  `PlannedFile.unlessExists: ["AGENTS.md"]` (§8.1); the engine then does not create it while a hand-written `AGENTS.md`
  exists (`skip-shadow`, info `I-SEED-SHADOW`). An `AGENTS.md` that rulecast itself created (it has a manifest entry)
  is not hand-written, and a stub that already exists follows the normal seed lifecycle. A `seed/CLAUDE.md` from the
  source is the user's explicit choice and is never suppressed.
- Nested AGENTS.md per directory is out of scope.

### 6.5 Seed content defaults

If `seed/<file>` does not exist in the source, adapters generate:

- `CLAUDE.md`: a short header comment-free Markdown stub: a line saying rules live in `.claude/rules/<ns>/`
  and a `@AGENTS.md` import only when `agentsmd` is in `AdapterOptions.enabledAdapters` (adapters stay pure: the decision uses the
  config, never the disk). The seed is create-once, so a later change of the adapter set is not reflected in an
  adopted seed.
- `.github/copilot-instructions.md`: a one-paragraph stub pointing at `.github/instructions/<ns>/`. In stealth mode the
  adapter adds the info diagnostic `I-STEALTH-INERT` (GitHub-side features only see pushed files).

Seed bodies are deterministic text; golden-tested.

---

## 7. Manifest and git hygiene

### 7.1 Locations

| Situation | Manifest | Exclude |
|---|---|---|
| git repo, **stealth** (default) | `<git-dir>/rulecast/manifest.json` | block in `<common-git-dir>/info/exclude` |
| git repo, **commit** mode | `<repo>/.rulecast/manifest.json` (committed, so CI in a fresh clone can run `check` fully) | none; an existing block is removed |
| not a git repo | `<dir>/.rulecast/manifest.json`, no exclude (warning `W-NOT-GIT`; `sync` of a plain directory requires `--allow-non-git` unless it is named explicitly in config) | none |

`<git-dir>` and `<common-git-dir>` come from `git rev-parse --git-dir` / `--git-common-dir` (not from assuming
`.git/` is a directory), which handles **worktrees** (manifest per worktree, because the files are per worktree) and
**submodules** (`.git` is a file). Exclude patterns are rooted (`/path`) and git reads the *common* `info/exclude`
for all worktrees, so the block is built as the **union of every worktree's manifest** (the main
`<common>/rulecast/manifest.json` plus `<common>/worktrees/*/rulecast/manifest.json`, ignoring entries whose worktree
directory no longer exists). Syncing worktree A therefore never removes the lines of worktree B. The `git` binary is
required only to locate these dirs; if it is missing the fallback is a `.git` directory check, and a `.git` file is
parsed (`gitdir:`).

**Locking.** A run takes `<git-dir>/rulecast/lock` (create-exclusive, holds pid + start time, considered stale if the
pid is gone or older than 10 minutes) for the manifest, and `<common>/rulecast/exclude.lock` while rewriting the
shared exclude block. A busy lock waits up to 10 s, then `E-LOCK` for that repo. The source cache is populated in a
temp dir and renamed into place (atomic), so concurrent runs are safe.

### 7.2 Manifest format [frozen]

```json
{
  "schema": 1,
  "generation": 7,
  "tool": { "name": "rulecast", "version": "0.1.0" },
  "mode": "stealth",
  "source": {
    "spec": "git+https://example.com/acme/team-rules.git#v3",
    "kind": "git",
    "resolved": "9f2c1e4…",
    "treeHash": "sha256:…",
    "overlay": { "spec": "./overlays/billing", "treeHash": "sha256:…" }
  },
  "adapters": ["claude", "cursor"],
  "files": {
    ".claude/rules/rulecast/style/naming.md": {
      "kind": "managed", "hash": "sha256:…", "adapter": "claude", "origin": "rules/style/naming.md"
    },
    "CLAUDE.md": { "kind": "seed", "hash": "sha256:…", "adapter": "claude", "origin": "seed/CLAUDE.md" }
  },
  "dirs": [".claude/rules/rulecast", ".claude/rules/rulecast/style"]
}
```

- `files` keys sorted; JSON written with 2-space indent and a trailing newline (diff-friendly in commit mode).
- `generation` increases by one on every manifest write; it breaks ties when two manifests exist (§7.4).
- The manifest is rewritten only when something other than `tool.version` changed (so H2 "byte-identical on
  re-sync" holds across CLI upgrades and commit-mode diffs stay quiet); `tool.version` is informational.
- `source.spec` is stored **redacted**: userinfo (`user:token@`) and query-string tokens are stripped before
  recording, since the manifest is committed in commit mode.
- `source.resolved`: git commit sha / npm exact version / `null` for paths. `treeHash`: sha256 over sorted
  `(path, content hash)` pairs of the source, used to verify cache integrity and to show "source content changed"
  when the resolved version string is the same (`check` still resolves the source to compute `stale`).
- Unknown `schema` greater than ours → `E-MANIFEST-NEWER` (refuse, tell the user to upgrade). Corrupt JSON →
  `E-MANIFEST-CORRUPT` with the repair hint "delete the file; managed files will then be treated as owned and
  re-created as collisions" – so `sync --rebuild-manifest` exists: rebuilds the ledger by adopting files whose bytes
  equal the freshly planned output, ignoring the rest.
- **Write-ahead.** Before applying, the engine writes the manifest with every create/update entry carrying
  `"pendingHash": "<planned hash>"` (`hash` keeps the last applied value, absent for a create). After a clean apply the
  manifest is rewritten without `pendingHash`. On the next run a pending entry is resolved first: disk hash ==
  `pendingHash` → adopt (the write had landed); disk == `hash` → normal path; disk missing → `create`; anything else
  → modified/collision as usual. Arbitrary byte-identical files are never adopted this way (that would later prune a
  user's file), so a crashed run converges and test A10 can pass. `--rebuild-manifest` remains for a *lost* manifest.

### 7.3 `.git/info/exclude` block [frozen]

```text
# >>> rulecast managed block (do not edit; run `rulecast sync`) >>>
.rulecast-tmp-*
/.claude/agents/rulecast/reviewer.md
/.claude/rules/rulecast/style/naming.md
/.claude/skills/code-review/SKILL.md
/.claude/skills/code-review/checklist.md
/.cursor/rules/rulecast--style--naming.mdc
/.rulecast/docs/api-style.md
/CLAUDE.md
# <<< rulecast managed block <<<
```

- One line per file (§6.2), rooted with `/`, sorted by Unicode code point (not locale), union across worktrees (§7.1).
  Escaped in names: `\`, `*`, `?`, `[`, a leading `#` or `!`, and trailing spaces.
- Rewrite = replace everything between the markers; lines outside are byte-preserved, including the file's existing
  line endings (new lines use the file's first line ending, LF if none). A file without a trailing newline gets one
  before the block is appended. A missing file is created (and `info/` too). When appending to a non-empty file,
  one blank line is placed before the begin marker.
- Empty union → the whole block and a single blank line directly preceding the begin marker are removed (if a user
  blank line was there, losing it is harmless).
- Unbalanced or duplicated markers → `E-EXCLUDE-MARKERS`, the file is not touched, exit 2 for that repo.
- Idempotent: syncing twice yields byte-identical `exclude`.
- Commit mode removes the block; `sync --mode stealth` after commit mode re-adds it but warns if managed files are
  already tracked (`git ls-files` check, `W-TRACKED-MANAGED`): excluding tracked files does nothing.
- Seed files appear in the block only while unmodified (§5 adoption).

### 7.4 Mode switching

`mode` precedence: CLI `--mode` > per-target > consumer config > **mode recorded in the manifest** > built-in default
(`stealth`). A built-in default never overrides a recorded mode, so a plain `sync` cannot silently flip a commit-mode
repo back. Switching order (two locations cannot be moved atomically): write the new manifest, update the exclude
block, delete the old manifest. If both manifests exist (interrupted switch) the higher `generation` wins and the
other is deleted after the run; equal generations → `E-MANIFEST-AMBIGUOUS`. Commit mode never runs `git add` or
`git commit`; rulecast does not create commits.

---

## 8. Adapter interface [frozen]

> S6 additions (additive): `PlannedFile.ownership` may be `"block"` with `block: { id }`; `PlannedFile.unlessExists?: string[]` (seeds only, §6.4).

### 8.1 Contract

```ts
interface Adapter {
  readonly id: "claude" | "cursor" | "agentsmd" | "copilot" | string;
  readonly capabilities: Capabilities;
  plan(model: SourceModel, options: AdapterOptions): AdapterResult;   // PURE: no fs, no clock, no env
}

interface Capabilities {
  rules: boolean; skills: boolean; agents: boolean; docs: boolean;
  scopedRules: boolean;               // false for agentsmd
}

interface AdapterOptions {
  namespace: string;                  // "rulecast"
  enabledAdapters: string[];          // ids of all adapters active for this repo (for cross-adapter decisions)
  skillPrefix: string;                // "" (from adapters.claude.skillPrefix)
  mode: "stealth" | "commit";
  onUnsupported: "warn" | "error" | "silent";
  options: Record<string, unknown>;   // adapter-specific, from config `adapters.<id>`
}

interface AdapterResult { files: PlannedFile[]; diagnostics: Diagnostic[]; }

interface PlannedFile {
  path: string;                       // POSIX, repo-relative
  content: string | Uint8Array;       // text is LF
  ownership: "managed" | "seed" | "block";
  block?: { id: string };             // for ownership "block"
  origin: string;                     // source path, for manifest + messages
  excludeFromGit: boolean;            // a HINT only; the engine decides (stealth: exclude managed + unmodified seeds;
                                      // commit mode: never exclude; seed.exclude:false: never exclude seeds)
}

interface Diagnostic {
  code: string;                       // "W-SKILL-UNSUPPORTED" ...; stable, documented
  severity: "error" | "warning" | "info";
  message: string;
  adapter?: string;
  origin?: string;                    // SOURCE side: source-relative POSIX path (`rules/style/naming.md`); `line` refers to it
  path?: string;                      // TARGET side: repo-relative path, set by the engine only; never carries a line
  line?: number;
  hint?: string;                      // actionable advice; printed on its own indented line (added in S1)
}
```

Rules for adapters: output order is deterministic (sorted by path); no timestamps, random ids or absolute paths in
content; no generated-by banner that changes between versions (a stable one-line marker is fine and recommended:
`<!-- managed by rulecast; edit the source, not this file -->`, placed *after* frontmatter for rule files since
frontmatter must be first); an adapter never inspects the repo. **Golden tests**: `test/golden/<adapter>/<case>/`
holds `input/` (a source tree) and `expected/` (the planned files, one file each plus `diagnostics.json`);
`UPDATE_GOLDEN=1` rewrites `expected/`. Adding a target = one new adapter module + golden cases + a registry entry.

### 8.2 Engine pipeline (S2)

```text
load config -> resolve source -> load model -> for each repo:
   open repo (git-dir, mode) -> read manifest
   -> run adapters -> merge + validate planned files (§5 safety rules)
   -> build plan (§5 decisions) -> [--dry-run: print and stop]
   -> apply (files, then exclude block, then manifest) -> report
```

Plan entries: `{action: create|update|unchanged|prune|skip-collision|skip-exists|skip-modified|skip-prune-modified,
path, adapter, reason}`. The same plan structure drives `sync --dry-run` (printed), `sync` (applied) and
`check` (classified into drift kinds, §11.2), which keeps the three consistent by construction.

---

## 9. Configuration and source resolution

### 9.1 Where config lives (zero-footprint requires it not to be in the repo)

There are three config layers, never confused:

**A. The consumer config** — exactly one file, chosen by first hit (`--config <file>` overrides all):

1. `--config <file>`.
2. `rulecast.config.json` in the cwd or the nearest ancestor (a workspace root that is not itself a target repo).
3. `<git-dir>/rulecast/config.json` of the current repo (a complete config for single-repo use, never committed).
4. `rulecast.config.json` in the repo root (commit mode; committed).

**B. User-level defaults** `<config-home>/rulecast/config.json` (`%APPDATA%` on Windows, `$XDG_CONFIG_HOME` or
`~/.config` elsewhere): merged *under* A for `source`, `adapters`, `mode`, `onUnsupported` only.

**C. Per-target local override** `<git-dir>/rulecast/local.json`, read **for every target** in every run, may contain
only `disabled`, `adapters`, `mode`, `exclude` (a developer's local veto/tweak that needs no team change; unknown
keys → `E-CONFIG-UNKNOWN-KEY`).

Precedence, highest first: CLI flags > C (per-target local) > the `targets[]` entry > A (consumer config) > B (user
defaults) > source defaults (`rulecast.source.json`, §9.4) > recorded manifest mode (for `mode` only, §7.4) >
built-ins. Objects deep-merge; arrays replace. "Current repo" in step 3 means the cwd's repo and is used only
when no earlier hit exists and the run has no explicit targets.

The consumer config is never read from inside a source root: the source's own file is `rulecast.source.json`, so
running `sync` in a source folder finds no consumer config and fails with `E-CONFIG-NO-SOURCE` (with a hint).
Running `sync` without any `source` anywhere is `E-CONFIG-NO-SOURCE`: *"no source configured; run `rulecast init`
or pass `--source <spec>`"*. JSON only (comments not allowed, `$schema` key allowed). A JSON Schema is published at
`schema/config.schema.json` (S1).

### 9.2 Schema [frozen]

```jsonc
{
  "$schema": "https://unpkg.com/rulecast/schema/config.schema.json",
  "schema": 1,

  "source": "npm:@acme/ai-rules@^3.1.0",       // string shorthand or object, §9.3
  "adapters": ["claude", "cursor"],            // default: ["claude", "cursor"]
                                                // or {"claude": {...options}, "cursor": {...}}
  "mode": "stealth",                           // "stealth" | "commit"
  "namespace": "rulecast",
  "onUnsupported": "warn",
  "seed": { "exclude": true },
  "prune": true,
  // adapter options live ONLY under adapters.<id>, e.g.
  //   "adapters": { "claude": { "skillPrefix": "rc-", "requestable": "skip" }, "agentsmd": { "mode": "seed" } }

  "targets": [                                  // omit = current directory only
    "../acme-shop",                             // path to a repo
    "../services/*",                            // glob (segments only): every direct child that is a repo
    {
      "path": "../legacy-billing",
      "adapters": ["claude"],                   // override
      "mode": "stealth",
      "exclude": ["rules:style/*"],             // typed selectors, see below
      "extraSource": "./overlays/billing",      // second source (local path only in v1) layered on top, see below
      "disabled": false
    }
  ],
  "workspace": { "root": "..", "discover": "*", "ignore": ["node_modules", "archive-*"] }   // alternative to targets
}
```

- `exclude` entries are `rules:<glob>`, `skills:<glob>` or `agents:<glob>`, matched against the id/name **without**
  any folder prefix (`rules:style/*`, `skills:code-*`, `agents:reviewer`). Glob: `*` matches within one `/` segment,
  `**` crosses segments, `?` one character. A selector matching nothing is `W-NO-MATCH`. Untyped entries are
  `E-CONFIG-BAD-VALUE`.
- All relative paths resolve against the **config file's directory**, not the cwd.
- `targets` entries: string (path or glob) or object (`path` string or glob, plus overrides). Glob support is a
  small built-in matcher (`*`, `**`, `?`, no braces/negation); matches are kept only if they are directories
  containing a `.git` (dir or file), unless `allowNonGit: true` on that entry. Zero matches for a pattern → warning
  `W-NO-MATCH` (error with `--strict`).
- `workspace` is sugar: discover repos below `root` to depth 1 (or `discover` glob), minus `ignore`. Result is the
  same as an explicit `targets` list. Explicit `targets` win.
- **Overlay** (`extraSource`): one extra source folder (local path only in v1) layered over the main source; same
  ids replace, new ids add, removal is not supported (use `exclude`). At most one overlay. The manifest records it
  (`source.overlay`). Keeps per-repo variation out of the team package. The base model is built once per run; overlay
  and `exclude` are applied **per target** on a derived copy.
- Unknown keys → `E-CONFIG-UNKNOWN-KEY` with a did-you-mean (typos must not silently disable a safety option).

### 9.3 Source specs [frozen]

String shorthand and equivalent object form:

| Kind | Shorthand | Object | Notes |
|---|---|---|---|
| path | `./rules-src`, `../x`, `/abs`, `C:\x` | `{"path": "./rules-src"}` | Used as is; no copy. `resolved: null`. |
| git | `git+https://host/org/repo.git#ref`, `git+ssh://…#ref`, `github:org/repo#ref` | `{"git": "<url>", "ref": "v3", "path": "packages/rules"}` | `ref` = branch, tag or full sha; default `HEAD` of the default branch. |
| npm | `npm:@acme/ai-rules@^3.1.0`, `npm:pkg` | `{"npm": "@acme/ai-rules", "version": "^3.1.0", "path": "rulecast"}` | The public registry `https://registry.npmjs.org/`, passed explicitly (S4: never the user's default registry config); `RULECAST_NPM_REGISTRY` overrides it (used by tests and mirrors). |

`path` selects a subfolder as the source root (default: the repo/package root).

**Resolution** (`src/source/resolve.ts`, S4):

- Cache directory: `$RULECAST_CACHE`, else `%LOCALAPPDATA%\rulecast\cache` (Windows) / `$XDG_CACHE_HOME/rulecast` /
  `~/.cache/rulecast`. Key = sha256 of (kind, url/name, resolved version).
- **git**: shell out to the system `git` (no library). Step 1: resolve `ref` to a sha with `git ls-remote <url> <ref>`
  (a 40-hex `ref` is used as is; only a **full** 40-hex sha counts as a sha, anything else is a name). Step 2: the
  cache key uses the sha; on a miss, `git init` + `fetch --depth 1 origin <sha>`, falling back to a full fetch if the
  server refuses fetch-by-sha. All git calls run with `GIT_TERMINAL_PROMPT=0`; credentials are whatever git is
  configured with (SSH agent, credential helper); rulecast never prompts or stores secrets. Mutable refs (branches,
  `HEAD`) are re-resolved on each run unless `--offline`; the resolved sha is recorded. Tests use `file://` URLs.
- **npm**: `npm pack <name>@<range> --pack-destination <tmp> --ignore-scripts` then extract with the system `tar`
  (bsdtar ships with Windows 10+); the source root is `<cacheDir>/package[/path]`. Nothing is installed, so
  **lifecycle scripts never run** (no `install`/`prepare` of the package or its dependencies; the package must be
  self-contained). The resolved exact version is recorded. On Windows `npm` is a `.cmd` shim: spawn
  `node <npm-cli.js>` located next to `npm`, or validate every argument against the npm name/range charset
  before using a shell; never pass unvalidated input with `shell: true`. `npm` and `tar` are required only when an
  npm source is used.
- The cache entry is populated in a temp dir inside the cache and atomically renamed into place; a concurrent run that
  loses the rename uses the winner's entry. `--dry-run` may write the source cache (it is not the repo).
- `--offline`: use the cache only; a miss is `E-SOURCE-OFFLINE`.
- Failure to resolve → error for the whole run (nothing can be cast), exit 2, no repo touched.
- No lockfile in v1: reproducibility = pin the ref/version in config; the resolved value in each manifest is the
  audit trail and `check` can compare it (`--require-pinned` fails if a floating spec is used).

### 9.4 Source-level config

A source's own `rulecast.source.json` (never `rulecast.config.json`, which is the consumer config and is not read
inside a source root) may set only: `schema`, `name`, `description`, `adapters` (suggested default
adapters), `namespace`, `onUnsupported`, `rulecast` (a minimum CLI version string, compared numerically
major.minor.patch, `E-SOURCE-TOO-NEW` if the running CLI is older). Consumer-only keys (`source`, `targets`,
`workspace`, `mode`, `seed`, `prune`) in a source config are ignored with a warning, so a team package can never
change how a repo's git hygiene or ownership behaves.

---

## 10. Multi-repo (workspace) mode

- Command shape: `rulecast sync [paths-or-globs…]`; arguments replace `targets` from the config. With no args and
  no `targets`, the cwd's repo is the one target (from a subdirectory, the repo containing it: the git toplevel). The
  source is resolved **once** per run, and the base model is built once; overlay/exclude, planning and apply are per
  repo. CLI arguments resolve against the cwd; `targets` in a config resolve against the config file's directory.
- **Target identity** = the realpath of the git toplevel. Targets that resolve to the same identity are deduplicated
  (first wins, with a note). A target that is the source root or inside it → `E-TARGET-IS-SOURCE`. Nested repos are
  separate targets; the outer repo never writes into an inner repo's tree (an inner `.git` makes the path
  unmanaged for the outer one). Discovery skips `node_modules` and dot-folders except the target itself.
- Unexpanded globs (PowerShell and cmd do not expand them) are expanded by rulecast's own matcher; globs already
  expanded by a POSIX shell arrive as plain paths and work the same.
- Repos are processed sequentially by default (stable output); `--concurrency <n>` (default 1, max 8) for larger
  sets. Output is buffered per repo and printed in target order.
- **Failure isolation**: an error in one repo (`E-*` from that repo's phase) is recorded, the rest continue; exit 2
  if any repo failed. A source-level error aborts before any repo is touched.
- **Summary table** at the end (text) and `repos[]` in `--json`:

```text
repo                created  updated  unchanged  pruned  skipped  warnings  status
../acme-shop              4        1          9       0        1         2  ok
../legacy-billing         0        0          5       1        0         0  ok
../broken                 -        -          -       -        -         -  error E-EXCLUDE-MARKERS
```

- Per-repo local control: `<git-dir>/rulecast/local.json` (§9.1 layer C) with `{"disabled": true}` opts a repo out
  of workspace casts (a developer's veto without touching the team config); `sync` reports it as
  `skipped (disabled)`. The same file may narrow `adapters`, set `mode` or add `exclude`.
- Dirty working trees are **not** an error: rulecast writes only untracked/ignored locations in stealth mode.
  In commit mode it warns (`W-DIRTY-TARGET`) if a path it would modify has uncommitted changes.
- **Ticket workspaces** (a directory with several repos checked out side by side) are exactly `workspace`
  discovery; nothing special beyond the config living in that directory.

---

## 11. CLI surface [frozen]

Entry: `rulecast <command> [options] [args]`, built on `node:util` `parseArgs` (`strict: true`, one options table
per command; first positional is the command). `--help`, `-h`, `--version`, `-v` at top level and per command.
Negated flags (`--no-prune`, `--no-color`) are **declared explicitly** as their own boolean options (parseArgs'
`allowNegative` needs Node 22.4+, we support 20).

Global options: `--config <file>`, `--cwd <dir>`, `--json`, `--no-color` (also honours `NO_COLOR`), `--quiet`,
`--verbose`.

Exit codes (all commands): **0** success / no drift, **1** drift found (check) or `--strict` violated, **2** error
(bad config, unreadable source, repo failure, internal error). Usage errors (unknown flag) are 2 with a usage line.
**Precedence: 2 over 1 over 0**: if any repo errored the exit is 2 even when others drifted. `--strict` turns
warnings into exit 1 (never masks a 2); `W-NO-MATCH` (a target glob or `exclude` selector that matched nothing) is
an ordinary warning, so exit 0 normally and 1 under `--strict`.

### 11.1 `rulecast sync [targets…]`

Options: `--source <spec>`, `--adapters <a,b>`, `--mode <stealth|commit>`, `--dry-run`, `--no-prune`,
`--overwrite-modified` (replace a locally modified managed file after backing it up, §5), `--force` (delete modified
managed files on prune, also after backup), `--rebuild-manifest`, `--allow-non-git`, `--offline`,
`--concurrency <n>`, `--strict`, `--json`.

| Flag / combination | Effect |
|---|---|
| (default) modified managed file | skipped, `W-MODIFIED-SKIPPED`, stays in the manifest |
| `--overwrite-modified` | backup to `<git-dir>/rulecast/backup/<run-id>/`, then overwrite |
| `--no-prune` | no deletions at all; orphans are reported; `--force` has no effect (warning) |
| `--force` | prune also deletes modified managed files (backed up first); never touches unmanaged or seed files |
| `--rebuild-manifest` | adopt byte-identical files into the manifest (combinable with every other flag) |
| `--dry-run` + any write flag | accepted; nothing is written |
| `--offline` | source from cache only (`E-SOURCE-OFFLINE` on a miss) |

(`--keep-modified` from earlier drafts no longer exists: keeping modified files is the default.)

`--dry-run`: runs everything including source resolution and the plan, writes **nothing in the target repos** (no
manifest, no exclude, no backups; the source cache may be populated, §9.3), prints the plan with one line per action
(`+ create  .claude/rules/rulecast/style/naming.md`), exit 0.

`sync --json` prints one document:

```jsonc
{ "schema": 1, "ok": true, "dryRun": false,
  "source": { "spec": "...", "resolved": "..." },
  "repos": [ { "path": "../acme-shop", "status": "ok",          // "ok" | "skipped" | "error"
               "actions": [ { "op": "create", "path": ".claude/rules/rulecast/x.md", "adapter": "claude" } ],
               "counts": { "created": 1, "updated": 0, "unchanged": 9, "pruned": 0, "skipped": 0 },
               "diagnostics": [], "error": null } ],
  "summary": { "repos": 1, "ok": 1, "skipped": 0, "error": 0 } }
```

### 11.2 `rulecast check [targets…]`

Options: the targeting/source options of `sync` (`--source`, `--adapters`, `--mode`, `--offline`, `--config`), plus
`--strict` (warnings → exit 1), `--require-pinned` (a floating source spec is `E-SOURCE-FLOATING`, exit 2) and
`--json`. No write options. Builds the plan and classifies. Drift kinds (stable identifiers, used in `--json`):

| Kind | Definition |
|---|---|
| `missing` | planned managed file (or manifest-owned seed) absent on disk |
| `modified` | on disk, differs from the manifest hash (someone edited a managed file); wins over `stale` when both hold |
| `stale` | on disk, equals manifest hash, but the planned content differs (source moved on; `sync` would update) |
| `orphaned` | in the manifest, no longer planned (`sync` would prune); a flag `locallyModified: true` marks those `sync` would skip |
| `collision` | planned managed path occupied by an unmanaged file (informational; not drift, listed but exit stays 0 unless `--strict`) |
| `diverged` | no manifest: file exists, is not byte-identical to the plan, and ownership cannot be shown |

Repo-level flag `manifest: "absent"` (never synced, or state lost) replaces the former `untracked-state` kind. Without
a manifest every planned file is classified `missing` (absent) or `diverged`/identical (identical = clean), and
`orphaned` cannot be detected; the output says so. Per-file `status` values in `--json`: `ok`, `drift`, `skipped`
(e.g. `skip-collision`, user-owned seed). Seeds the user has edited are not reported at all.

**Where `check` is meaningful:** in stealth mode the manifest and exclude live only in `.git/`, so `check` is for
developer machines and workspaces that have run `sync`. A fresh-clone CI job can verify only commit mode (manifest and
files committed), which is the mode to pick when CI parity matters. Exit 0 clean, 1 any drift, 2 error (2 wins). The
mapping from plan entries to drift kinds is an S2 deliverable with unit tests. `--json` schema **[frozen]** (S5; new
fields may be added, existing ones keep their name, type and meaning):

```jsonc
{
  "schema": 1, "ok": false,
  "source": { "spec": "...", "resolved": "..." },
  "repos": [
    { "path": "../acme-shop", "status": "drift",          // "clean" | "drift" | "error"
      "reason": "disabled",                                // optional: why a repo was not checked
      "manifest": "present",                               // "present" | "absent"; omitted for errors and disabled repos
      "issues": [ { "kind": "orphaned", "path": ".claude/rules/rulecast/x.md", "adapter": "claude",
                    "locallyModified": true } ],           // locallyModified: only on orphaned
      "files": [ { "path": ".claude/rules/rulecast/x.md", "adapter": "claude",
                   "status": "drift", "kind": "orphaned" } ], // status "ok" | "drift" | "skipped"; kind when not ok
      "diagnostics": [ { "code": "...", "severity": "warning", "message": "..." } ],
      "error": null } ],                                   // or { "code": "E-...", "message": "..." }
  "summary": { "repos": 1, "clean": 0, "drift": 1, "error": 0 },
  "diagnostics": [ ]                                       // run-level (config, source, workspace discovery)
}
```

`--json` prints exactly one JSON document to stdout; human text goes to stderr. Same convention for `sync --json`
(`repos[].actions[]`, `summary`).

### 11.3 `rulecast init [dir]`

Scaffolds a **source** (default dir `./rulecast-source`): one example rule, one skill, one agent, `docs/README.md`
and a `rulecast.source.json`. It **also writes a consumer `rulecast.config.json` in the cwd** whose `source` points at
the new folder (skipped if one exists), so `init` then `sync` works with no further setup. `init --config-only` writes
only a consumer config (use `--workspace` to list repos found beside the cwd as `targets`; it needs `--source` or
asks nothing and writes a `source` placeholder that `sync` reports as `E-CONFIG-NO-SOURCE`). Never overwrites: any
existing file is skipped and listed; exit 0. Prints next steps. *(S4: `sync` reads the consumer config; `init --workspace` prints the discovered repo list for review, and a source on
another drive is written as an absolute path.)*

### 11.4 `rulecast import [repo]`

Reads an existing repo's native files and writes a **source** folder (`--to <dir>`, required; may be an existing
source, in which case only new ids are added):

| Reads | Becomes |
|---|---|
| `.claude/rules/**/*.md` (outside the `<ns>` namespace) | `rules/<id>.md` (`paths` → `globs`; no paths → `alwaysApply: true`) |
| `.cursor/rules/**/*.mdc` / `*.md` (outside `<ns>`) | `rules/<id>.md` (frontmatter inverse of §6) |
| `.github/instructions/**/*.instructions.md` | `rules/<id>.md` |
| `CLAUDE.md`, `AGENTS.md`, `.github/copilot-instructions.md` | `seed/<repo-relative path>`, kept whole (never split into rules); skipped when the content equals the generated stub (hash match) |
| `.claude/skills/*/`, `.claude/agents/**/*.md` | `skills/<name>/`, `agents/<name>.md` (verbatim) |

Dedupe: rules are equivalent when their canonical tuple (kind, sorted globs, description, normalised body: trimmed,
LF, trailing space collapsed) is equal; those merge into one id. Same normalised body but different kind/globs is
flagged `W-IMPORT-CONFLICT` and the **stricter** wins, where strictness orders `scoped (globs)` > `requestable` >
`manual` > `always` (the narrowest activation is kept, so import never widens what a rule applies to). Source
frontmatter keys with no equivalent in the model are dropped with `W-IMPORT-DROPPED-FIELD`. Id collisions with different content → numeric suffix + warning `W-IMPORT-ID-COLLISION`. Files
inside the rulecast namespace or listed in a manifest are skipped (they are outputs). `import` **never modifies or
deletes** the repo's files and never writes inside the repo unless `--to` points there. `--dry-run` lists what
would be written. Round-trip property (tested in S6): `import` then `sync` of the result into a clean repo yields
equivalent tool-visible rules.

**As implemented (S6).** `--to` may be missing, empty or an existing source (it must load, else `E-SRC-INVALID`);
files are written with exclusive-create, so nothing that exists is ever overwritten (`W-IMPORT-EXISTS`). A new or empty
`--to` gets a `rulecast.source.json` listing the adapters whose files were found. Import is idempotent against an
existing source: a rule whose tuple is already there, an existing skill name and a byte-identical agent are skipped
(`I-IMPORT-DEDUPED`). Cursor `.mdc` and Claude/Copilot files are read as: Claude `paths` / Cursor `globs` / Copilot
`applyTo` (split on commas outside braces; empty, `**`, `**/*` and `*` mean always) → `globs`; Cursor `alwaysApply` /
`description` decide the kind; `excludeAgent` and other unknown keys are dropped (`W-IMPORT-DROPPED-FIELD`). Ids come
from the path and are sanitised (`W-IMPORT-ID-ADJUSTED`). A rulecast block inside `AGENTS.md` is stripped from the
imported seed (`I-IMPORT-BLOCK-STRIPPED`; damaged markers: `W-BLOCK-MARKERS`, imported whole). Skipped with
`W-IMPORT-SKIPPED-FILE`: invalid frontmatter, non-UTF-8, symlinks, files over 1 MiB; empty non-manual bodies give
`W-IMPORT-EMPTY-RULE`; rule files containing the managed marker are skipped as outputs. Conflicting twins:
`W-IMPORT-CONFLICT`. Exit 0 with warnings; exit 2 with `E-IMPORT-NOTHING` when nothing could be read and
`E-TARGET-MISSING` for a missing repo. `--json` prints `{schema, ok, dryRun, repo, to, files[], skipped[], diagnostics,
summary}`. The namespace used to recognise outputs is the default `rulecast` (S4's config can refine this).

### 11.5 Command-independent behaviours

- `--dry-run` exists on `sync` and `import`; `check` is inherently read-only.
- Colour only on a TTY. No telemetry, no network except resolving the source the user configured.
- Progress and warnings → stderr; the machine-readable result → stdout.
- Error message format: `E-CODE: message (path:line)` with an actionable hint line.

---

## 12. Dependency decisions

| Question | Decision | Reason |
|---|---|---|
| Frontmatter parser | **`yaml` package** (single runtime dependency, no transitive deps) behind `src/frontmatter.ts`; **rule emitter is hand-written** (fixed keys, deterministic order, strings via `JSON.stringify`, which is valid YAML) | Skills/agents carry arbitrary YAML (folded scalars, nested `hooks`); a hand-rolled subset parser would silently mis-parse real-world files. Parsing with a real parser and *emitting* ourselves keeps outputs stable (`yaml.stringify` formatting can change between versions and break goldens). Skills and agents are copied byte-for-byte anyway. |
| CLI | `node:util` `parseArgs` + a tiny command dispatcher | No dependency; our surface is small. Own help text. |
| Glob (targets) | tiny in-repo segment matcher (`*`, `**`, `?`) | Only used for target discovery; rule `globs` are never evaluated. |
| Hashing, fs, paths, child processes | `node:crypto`, `node:fs/promises`, `node:path`, `node:child_process` | Built in. |
| git / npm | system binaries, only when needed | No libgit2/tar dependencies; honours user credentials/registry. |
| JSON schema validation of config | hand-written validator (small, precise `file:path` errors) | Avoid ajv; the schema is short. `schema/config.schema.json` is published for editors only. |
| Test runner | `node:test` + `assert/strict` | Zero deps; golden helper in `test/helpers/golden.ts`. |
| Build | `typescript` (dev), `tsc` to `dist/`, ESM `NodeNext`, strict | |

Runtime deps at 1.0: **`yaml` only**. Revisit only for a concrete need.

---

## 13. Required test scenarios (phases must implement these)

IDs are stable so phases can reference them (`T-SYNC-03`). H = happy path, A = alternative/failure flow. All
filesystem tests run in temp directories with fictional repos (`acme-shop`, `todo-api`, `legacy-billing`) and must pass
on Windows, macOS and Linux.

### Source loader (S1)
- H1 valid source with rules/skills/agents/docs/seed loads; model sorted and LF-normalised.
- H2 empty source (no folders) loads with an empty model. H3 nested rule ids (`style/naming`).
- H4 CRLF + BOM files normalise identically to LF files (same model).
- A1 missing `name`/`description` in agent → error with file:line. A2 skill dir without `SKILL.md` → error.
- A3 unknown file in `rules/` → `E-SRC-UNKNOWN-FILE`. A4 case-insensitive duplicate ids → error.
- A5 invalid frontmatter YAML → error positions. A6 `alwaysApply: "yes"` → type error. A7 unknown `targets` id.
- A8 unknown top-level frontmatter key → warning, kept in `extra`. A9 `..` in globs rejected.
- A10 symlink in the source → `E-SRC-SYMLINK`; `..` in config `path`/`extraSource` → `E-SRC-PATH` (S4, with the keys).
- A11 BOM in a binary skill asset untouched; invalid UTF-8 in a rule → error with path. A12 missing closing `---` →
  error with line. A13 YAML alias bomb (nested anchors) stopped by the alias cap, no hang.
- A14 duplicate skill/agent names → error. A15 id with reserved Windows name (`con`) or bad charset → `E-SRC-BAD-ID`.

### Adapters (S3, S6) – golden tests per adapter
- H1 every rule kind (always/scoped/requestable/manual) → expected files. H2 skill with nested + binary file.
- H3 agent passthrough bytes identical. H4 `targets` include/exclude filtering. H5 per-adapter passthrough block.
- H6 deterministic: running twice yields identical output. H7 empty model → no files.
- A1 unsupported features produce exact diagnostics (skill on cursor, manual on claude, scoped on agentsmd).
- A2 `onUnsupported: error` → error diagnostics, no files. A3 skill prefix applied. A4 globs with commas/quotes escaped.
- A5 name collisions across two rules mapping to the same output path → `E-PLAN-DUPLICATE`.
- A6 cursor folder-vs-prefix layout (both variants golden; prefix is the default until S3 verifies the folder form).
- A7 brace globs (`**/*.{ts,tsx}`) translate correctly for each adapter (goldens), commas inside braces do not split.
- A8 `W-AGENT-NAME-CLASH` and skill folder rename via `adapters.claude.skillPrefix`.

### Engine: plan/apply, ownership, manifest, exclude (S2)
- H1 first sync into a clean git repo creates files, manifest, exclude block. H2 second sync = no changes
  (byte-identical files, manifest, exclude; no mtime changes on unchanged files).
- H3 source change updates only affected files. H4 removing a rule prunes exactly its output and empty dirs we created.
- H5 existing hand-written `CLAUDE.md` stays byte-identical, appears in no exclude block, no manifest entry.
- H6 seed created when missing, excluded; after user edits it, next sync drops it from manifest and exclude.
- H7 `git status --porcelain` is empty after sync in stealth mode (real git in the test).
- H8 commit mode: no exclude block, manifest in `.rulecast/`, switching modes moves manifest and block.
- H9 plain directory (non-git) with `--allow-non-git`. H10 worktree and submodule (`.git` file) locate dirs correctly.
- A1 managed path occupied by an unmanaged file → `skip-collision`, file untouched. A2 modified managed file →
  skipped with `W-MODIFIED-SKIPPED` (default); with `--overwrite-modified` backed up then replaced. A3 prune of modified file skipped and de-listed; with
  `--force` deleted. A4 owned file inside a managed namespace dir is never pruned or removed (dir not rmdir'd).
- A5 manifest deleted → `--rebuild-manifest` adopts identical files; without it identical files count as collisions.
- A6 corrupt manifest / newer schema → exit 2, nothing written. A7 unbalanced exclude markers → error, file untouched.
- A8 user lines around the block preserved byte-for-byte incl. CRLF files; file missing → created.
- A9 path traversal in planned path, symlink escaping the root, path under `.git/`, case collision → rejected.
- A10 write failure midway (read-only file) → manifest not updated, next run converges. A11 CRLF on disk in commit mode
  (autocrlf) is not drift (hash normalisation). A12 Windows path separators and drive letters never leak into manifest.
- A13 tracked managed file when switching to stealth → `W-TRACKED-MANAGED`.
- A14 interrupted run (kill after some writes, `pendingHash` present) → next run converges, no file lost or orphaned.
- A15 case-only rename of a rule id (`Naming` → `naming`) on a case-insensitive FS → update, not prune-after-create.
- A16 two worktrees of one repo, sync A then B → the shared exclude block is the union; removing A's manifest drops
  only A's lines. A17 concurrent `sync` in the same repo → second waits on the lock or fails with `E-LOCK`; two repos
  sharing one common git dir do not corrupt `exclude`.
- A18 seed lifecycle, one test per row of the §5 table: created, user-edited (dropped from manifest/exclude), deleted
  by user (not recreated), source seed changed (not rewritten).
- A19 `E-PLAN-PATH-CONFLICT` (one adapter's file path is another's directory). A20 `git clean -fdx` removes managed
  files, then `sync` restores them and `check` was reporting `missing` in between.
- A21 hashing: BOM in a binary asset keeps the raw hash; invalid UTF-8 in a text file does not crash; CRLF text is
  normalised, a PNG with 0x0D0A is not.
- A22 `--mode` switch commit→stealth→commit: new manifest written, exclude updated, old manifest removed, in that
  order; failure between steps leaves a recoverable state (`E-MANIFEST-AMBIGUOUS` only if both are valid and differ).
- A23 `W-TRACKED-MANAGED` is raised only when a managed path is tracked in the index.

### `sync`
- H1 single repo (cwd). H2 explicit paths. H3 globs over a workspace; one summary table. H4 per-repo override of
  adapters/exclude/overlay. H5 `--adapters` narrows and prunes the dropped adapter's files. H6 `--json` output schema.
- H7 `--dry-run` prints the exact plan and leaves repo + manifest + exclude byte-identical. H8 overlay source layering.
- A1 one of three repos fails → others complete, exit 2, table shows the error. A2 zero glob matches → warning / `--strict`
  error. A3 target is not a repo → skipped with message unless `--allow-non-git`. A4 repo whose `<git-dir>/rulecast/local.json` says `{"disabled":true}` → `skipped (disabled)`.
- A12 config precedence: CLI > local.json > target entry > consumer config > user config > source defaults (one
  assertion per adjacent pair). A13 `--concurrency 4` prints in target order and gives identical results to 1.
- A14 `onUnsupported: error` fails only the affected repo, others complete. A15 `--mode` switch via CLI vs manifest
  mode. A16 `--require-pinned` with a path source passes (nothing floats).
- A17 per-kind `exclude` (`rules:`, `skills:`, `agents:`) incl. `*` vs `**`, and `W-NO-MATCH` for a dead selector.
- A18 nested repos and duplicate targets (same realpath) are deduplicated; `E-TARGET-IS-SOURCE`.
- A19 `sync` with no source anywhere → `E-CONFIG-NO-SOURCE` with hint; `rulecast.config.json` inside a source root
  is ignored. A20 `--no-prune` and `--overwrite-modified` flag combinations per the §11.1 table.
- A5 unknown config key / bad enum → exit 2 before any write. A6 `--strict` with warnings → exit 1.
- A7 `--offline` with cache miss → exit 2. A8 source with `rulecast` min version above CLI → exit 2.
- A9 source of kind path/git/npm resolved identically (git/npm tests use a local bare repo and a local npm tarball
  registry-less spec such as a `file:` package; no network in CI). A10 mutable ref re-resolved, sha recorded.
- A11 npm source never runs lifecycle scripts (fixture package with a `postinstall` that writes a marker).

### `check`
- H1 clean after sync → exit 0. H2 each drift kind alone gives exit 1 with the right kind: missing, modified, stale,
  orphaned. H3 mixed drift across several repos, aggregate summary. H4 `--json` schema validated.
- H5 commit mode in a fresh clone (manifest committed) reports orphaned correctly.
- A1 no manifest (stealth, fresh) → `manifest: absent`, reports missing, no orphaned, exit 1. A2 collision listed
  but exit 0 (exit 1 with `--strict`). A3 source unresolvable → exit 2. A4 one repo unreadable → that repo `error`,
  exit 2, others still reported. A5 `--require-pinned` with a floating spec → exit 2.
- A6 `check` never writes anything (snapshot the tree before/after). A7 CRLF-converted managed file not reported.
- A8 `orphaned` + locally modified carries `locallyModified: true`. A9 no manifest, file present but different →
  `diverged`. A10 user-edited seed is not reported. A11 `W-TRACKED-MANAGED` surfaced. A12 stealth workspace that was
  pre-synced → `check` clean (documents the dev-machine use case). A13 exit 2 beats exit 1 when one repo errors.

### `init`
- H1 scaffold in empty dir yields a source that `sync` can load and cast without warnings. H2 `--workspace`/`--config-only`
  writes a valid consumer config.
- A1 existing files skipped, never overwritten, listed. A2 target dir not writable → exit 2. A3 re-running is a no-op.

### `import`
- H1 Claude-only repo → rules (paths→globs, none→alwaysApply), skills, agents, seed. H2 Cursor-only repo `.mdc` → rules.
- H3 same rule in Claude and Cursor dedupes to one. H4 `--dry-run` writes nothing. H5 round trip `import` → `sync`
  → equivalent output. H6 importing into an existing source adds only new ids.
- A1 conflicting frontmatter for identical bodies → warning, stricter wins. A2 id collision with different bodies →
  suffix + warning. A3 files in the rulecast namespace / manifest are skipped. A4 repo untouched (tree snapshot).
- S6 coverage: `test/import.test.ts` (four layouts, dedupe, conflicts, collisions, dry-run, idempotent re-import, outputs
  skipped, block stripped, round trip), `test/block.test.ts` (block text functions and engine flows), `test/adapters-s6.test.ts`.
- A5 invalid frontmatter in a source file → that file reported and skipped, others imported; exit 0 with warnings,
  exit 2 only if nothing could be read (import is best-effort and loud).

### CLI shell (S1)
- `--help`/`--version` per command, unknown command and unknown flag → exit 2 with usage, `--json` and `--quiet`
  combinations, exit-code table, stdout/stderr separation.
- `--no-prune` / `--no-color` parse on Node 20 (declared explicitly). Unexpanded glob argument (as PowerShell passes
  it) and a shell-expanded list give the same targets.

---

## 14. Phase map

| Phase | Session | Builds | Relies on |
|---|---|---|---|
| S1 | toolchain, CLI shell, source loader | §3, §4, §11 shell, §12, schema, CI | this document |
| S2 | engine, no adapters | §5, §7, §8.2, fake adapter for tests | §8 interface |
| S3 | claude + cursor adapters, `init`, 0.1.0 | §6, §11.3 | §6.1 verification checklist (§15) |
| S4 | workspace + remote sources | §9, §10 | §9.3 |
| S5 | `check`, `--json`, GitHub Action | §11.2 | §5 decision table |
| S6 | agentsmd + copilot, `import` | §6.4, §11.4 | |
| S7 | launch | README, examples, release | §1 table re-verified (explicit acceptance item) |
| S8 | 1.0 release, write-up | owner checklist (`docs/releasing.md`) | |
| S9 | skill inventory, read-only, 1.1.0 (planned) | §17.3–§17.8 | §17.2 facts, §17.17 q. 4, 6, 7; contract §17.13 |
| S10 | skill moves and toggles, 1.2.0 (planned) | §17.6, §17.9, §17.10 | §17.17 q. 1–3 |
| S11 | skill usage report, experimental, 1.3.0 (planned) | §17.11 | §17.17 q. 5 |
| S12 | local UI, experimental, 1.4.0 (planned) | §17.12 | contract only (fixtures via `makeInventory`) |
| S13 | `audit` and `repeats`, experimental; encoding check in `skills doctor` | §18 | the transcript reader of §17.11 |

---

## 15. Open questions (to settle in the named phase)

1. **Cursor layout (S3, NOT settled, needs a maintainer with an installed Cursor):** confirm from official Cursor docs (or an installed Cursor): `.mdc` subfolder
   support under `.cursor/rules/`, frontmatter keys, whether `.md` is accepted, `.cursor/agents/` format, skills,
   `AGENTS.md` handling. Until verified the Cursor adapter ships the prefix layout (`<ns>--<id>.mdc`, which is safe
   either way) and agents/skills stay off.
2. ~~**Copilot agents/skills paths**~~ S6: `.github/agents/NAME.agent.md` confirmed; `.github/skills/` not found in the official docs, stays unverified and skipped. Open: whether `.github/agents/` accepts subfolders (the adapter uses a flat name) and whether Copilot reads `.claude/` paths.
3. ~~**Claude Code and AGENTS.md**~~ settled in S3: read only when no `CLAUDE.md` exists; the seed import stays (§6.1).
3a. ~~**Skill identity**~~ settled in S3: folder name by default, frontmatter `name` overrides (§6.2).
3b. **Tools reading git-excluded files (S3/S6):** confirm each tool still loads files hidden by `.git/info/exclude`
   (some indexers honour ignore files); drives `I-STEALTH-INERT`.
3c. **Offline fallback owner for Cursor verification (S3):** the docs were unreachable (redirect to a foreign host), so
   the maintainer verifies with an installed Cursor and records the result in §6.1. Switching the layout is a change
   to `CURSOR_LAYOUT` plus a golden update.
4. **Lockfile (post-1.0):** currently none; revisit if floating refs bite in CI.
5. **Simulating missing features** (skills as rules for Cursor) – deliberate non-goal, revisit after 1.0.
6. **MCP/hooks/permissions** – out of scope until there is real demand.
7. **Windows long paths / junction handling** – covered by the safety tests; decide whether to require
   `core.longpaths` guidance in docs after S1's CI results.
8. **Skill inventory (S9–S12):** see §17.17.

---

## 16. Changelog

- **S1:** `Diagnostic.hint` added (§8.1); loader throws `SourceLoadError` instead of a bare error array (§3);
  reserved Windows names are checked on the part before the first `.` (§3); dot/underscore entries are ignored in
  `agents/` and top-level `skills/` as in `rules/`; §3.1 documents the loader details. Unknown root entries warn (`W-SRC-UNKNOWN-ENTRY`), case variants of known names are errors; file-system failures become
  `E-SRC-READ`; `--json` also covers usage errors. No change to the frozen CLI
  surface (§11): the S1 shell implements it, commands other than `--help`/`--version` are stubs (exit 2).
- **S2:** cast engine (`src/engine/`), `sync` wired with `--dry-run`/`--json`. No change to the frozen formats
  (§7.2 manifest, §7.3 exclude block, §11 CLI). Deviations and additions:
  - `Diagnostic.origin` is source-side, `Diagnostic.path` target-side (§8.1); the S1 loader only sets `origin`.
  - Plan entries gain the action `forget` (manifest-only change: seed adopted, deleted or no longer planned, or a
    pruned file already gone). `block` ownership reports `E-OWNERSHIP-UNSUPPORTED` until S6.
  - A seed deleted while still tracked is not recreated in that run (entry dropped); the next sync sees a missing
    path with no entry and creates it again. Decide in S3 whether that is acceptable.
  - `--source` accepts a local path only until S4. Adapters come from an injectable registry (`CliIo.registry`);
    S2 ships none, tests inject a fake one.
  - New codes: `E-LOCK`, `E-ADAPTER-UNKNOWN`, `E-CONFIG-NO-SOURCE`, `E-CONFIG-NO-ADAPTERS`, `E-SRC-INVALID`,
    `W-NOT-A-REPO` (non-git target skipped without `--allow-non-git`), `E-APPLY`.
    Also: `E-LOCK` replaces `E-LOCKED` (§7.1), `E-TARGET-MISSING`, `E-TARGET-NOT-ROOT`, `E-INTERNAL`, `E-UNSAFE-PATH`,
    `E-EXCLUDE-MARKERS`, `E-OWNERSHIP-UNSUPPORTED`, `E-SRC-MISSING-ROOT` (source folder absent), `W-ORPHAN`, `W-FORCE-IGNORED`.
  - Known gaps (S3): directories created by a crashed run are recorded in `dirs` only by the next successful run (so they are
    not pruned later); `--dry-run` does not validate the exclude markers; in-repo symlinks at a planned path are tolerated
    (only links leading outside the repo are `E-UNSAFE-PATH`); worktree exclude union always includes other worktrees' seeds.
- **S3:** Claude Code and Cursor adapters (`src/adapters/`), the default registry, `rulecast init`, 0.1.0 packaging and
  `docs/adapters.md`. No change to the frozen CLI surface or file formats except the additive field below.
  - **Manifest (§7.2, additive):** a seed entry may carry `deleted: true` (no hash) as a tombstone. A seed that was
    deleted by the user is not recreated by later syncs (it was recreated one run later in S2). The tombstone stays
    in the manifest, is left out of the exclude block, and is dropped when the user re-creates the file (then it is
    theirs). Schema stays 1; older readers ignore the field.
  - **Claude layout verified** against Claude Code docs (§6.1). AGENTS.md is read only when no CLAUDE.md exists.
    **Cursor layout remains unverified** (§6.1, §15 item 1): flat `<ns>--<id>.mdc`; agents under
    `.cursor/agents/<ns>/` are flagged unverified; skills are skipped with `W-SKILL-UNSUPPORTED`.
  - **skillPrefix** semantics settled (§6.2). New codes: `W-RULE-DEGRADED` (requestable rule on Claude loads always;
    `requestable: "skip"` drops it), `W-RULE-UNSUPPORTED`, `W-SKILL-UNSUPPORTED`, `W-RULE-PASSTHROUGH-IGNORED`.
  - `sync` with no adapters configured defaults to `claude` and `cursor` (those present in the registry).
  - `init` writes the consumer `rulecast.config.json` as §11.3 says, but `sync` does not read it before S4.
  - Engine fixes: identical files planned by several adapters (docs) are collapsed, differing ones are
    `E-PLAN-DUPLICATE`; `--dry-run` validates the exclude markers; directories a crashed run created are recorded
    in the write-ahead manifest so they are pruned later.
  - Known gaps carried to later phases: the worktree exclude union always includes other worktrees' seeds; manifests
    of deleted worktrees are not dropped; a small lock-takeover race remains when two processes take over a stale
    lock at the same moment; in-repo symlinks at a planned path are tolerated; `--source` is a local path only until S4;
    `W-AGENT-NAME-CLASH` and `I-STEALTH-INERT` are not emitted yet.
  - Review findings (S3) left open: the seed `CLAUDE.md` stub can shadow a hand-written `AGENTS.md` (Claude Code reads
    `AGENTS.md` only when no `CLAUDE.md` exists; the adapter cannot see the repo, so the fix belongs in the engine or the
    AGENTS.md adapter, S6); Cursor `globs` are comma-joined, which is ambiguous for brace globs containing commas; rule ids
    `a/b` and `a--b` collide on the flat Cursor path (fails closed with `E-PLAN-DUPLICATE`); `init --workspace` lists every
    sibling git repo and should print them for review; `init` may emit `./D:/x` when the source dir is on another drive; no
    total-path-length check on Windows; reserved skill names (`synced`, `anthropic-skills`) are not enforced. Fixed in S3:
    passthrough keys are quoted when not plain identifiers; Cursor agents emit `I-CURSOR-AGENTS-UNVERIFIED` (info).

- **S4:** workspace / multi-repo mode: consumer config, user defaults, `<git-dir>/rulecast/local.json`, `targets` and
  `workspace` discovery, glob positionals, path / git / npm sources, per-repo overlays, summary table.
  - Precedence implemented as CLI > local.json > `targets[]` entry > consumer config > user defaults > source defaults
    > recorded manifest mode (mode only) > built-ins. Scalars and arrays: highest layer that sets them. Adapter options
    deep-merge across layers. `exclude` selectors are a **union** across target entry and local.json (a lower layer
    cannot un-exclude). `disabled` / `allowNonGit`: first layer that defines them.
  - User defaults (layer B) only contribute `source`, `adapters`, `mode`, `onUnsupported`; `namespace` is not a user default.
  - A config found by walking up is ignored when its directory is a source root (contains `rulecast.source.json`);
    this is the S4 simplification of "never read the consumer config from inside a source root".
  - Unknown adapter ids: the run-level list is checked up front (`E-ADAPTER-UNKNOWN`, nothing touched); ids from
    target / local layers are checked per repo (error for that repo only).
  - The `extraSource` overlay is loaded lazily, cached per path, applied per target on a derived copy. A load error is a
    per-repo error. The manifest records `source.overlay = {spec, treeHash}` (spec: repo-relative posix path, or the
    folder name when it lies on another drive) and `source.treeHash` of the derived model.
  - `E-SRC-PATH`: `..`, absolute paths, drive letters or NUL in the subfolder `path` of git / npm sources and in
    `extraSource`; a subfolder that escapes the checkout through a link is refused too. (A path-kind source itself may
    contain `..`: it is the location of the source, not a subfolder.)
  - Resolution failure of the source is a whole-run error (exit 2, no repo touched). Cache dir: `$RULECAST_CACHE`, else
    `%LOCALAPPDATA%\rulecast\cache` / `$XDG_CACHE_HOME/rulecast` / `~/.cache/rulecast`; entries are published by atomic
    rename; `--offline` uses cached entries only (`E-SOURCE-OFFLINE` on a miss). git and npm are run with `execFile`
    (no shell), `--` before URLs, `GIT_TERMINAL_PROMPT=0`; npm via `node <npm-cli.js>` with `--ignore-scripts`
    (`RULECAST_NPM_CLI` overrides its location). Credentials and queries in specs are redacted in the manifest.
  - New diagnostics: `E-SOURCE-FETCH`, `E-SOURCE-OFFLINE`, `E-SOURCE-BAD-SPEC`, `E-CONFIG-READ`, `E-TARGET-EXPAND`,
    `I-DUPLICATE-TARGET`, `W-NO-TARGETS`. `--json` gains `repos[].reason` (`disabled`) and a top-level `diagnostics`
    array (additive, `schema` stays 1).
  - Target identity is the realpath (case-folded on Windows / macOS); duplicates are cast once, the first wins.
  - `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE` and the other repository-location variables are stripped from the
    environment of every git call (source cache and target repos), so running inside a git hook cannot redirect them.
  - Known limits left for S5: a target given as a subdirectory of a repo is refused (`E-TARGET-NOT-ROOT`) rather than
    resolved to its toplevel, so it is not deduped against that repo's root; for overlapping `targets[]` entries the
    first matching entry's overrides win; `--json` `repos[].path` is absolute; the npm cache key does not include the
    registry URL.

- **S6:** AGENTS.md and Copilot adapters, `block` ownership, `rulecast import`. No change to the frozen CLI surface.
  - **Manifest (§7.2, additive):** an entry may have `kind: "block"` with `block: "<id>"`; `hash` covers the region only.
    Schema stays 1, but an older rulecast rejects a manifest containing a block entry. Block ownership is specified in §5.
  - **Adapter interface (§8, additive):** `PlannedFile.block` and `PlannedFile.unlessExists`. New engine actions
    `skip-block` and `skip-shadow` (replacing `E-OWNERSHIP-UNSUPPORTED` for blocks).
  - **AGENTS.md** (§6.4): seed-once by default, opt-in `mode: "block"` in commit mode. **Copilot** (§6.2): rules under
    `.github/instructions/<ns>/`, custom agents flat `.github/agents/<ns>--<name>.agent.md` behind `agents: true`. Default
    registry is now claude, cursor, agentsmd, copilot. Layout verification: §6.1 (Copilot and AGENTS.md confirmed; Cursor
    still unverified; Copilot skills unverified).
  - **S3 open item closed:** the generated `CLAUDE.md` stub no longer shadows a hand-written `AGENTS.md` (§6.4).
  - **`import`** (§11.4) implemented as described there.
  - New codes: `W-BLOCK-MARKERS`, `W-BLOCK-REMOVED`, `E-BLOCK-INVALID`, `W-BLOCK-AFTER-SEED`, `I-SEED-SHADOW`, `I-AGENTSMD-BLOCK-DEGRADED`,
    `W-AGENT-UNSUPPORTED`, `I-COPILOT-AGENTS-UNVERIFIED`, `I-STEALTH-INERT` (now emitted by Copilot), and the
    `*-IMPORT-*` codes in §11.4.
  - Import notes: unquoted `globs:` / `applyTo:` scalars (invalid YAML as editors write them) are quoted before parsing; a seed that rulecast generated and nobody edited (manifest hash equals disk hash) is not imported back. Known import gaps: identical bodies with different scoped globs merge into one rule (`W-IMPORT-CONFLICT`); `excludeAgent` is dropped, which widens that rule; an empty `.mdc` becomes an empty manual rule. Known gaps: `sync` still defaults to claude and cursor when no adapters are configured (S4 owns config); the import
    namespace is the default `rulecast`; nested AGENTS.md and Copilot `excludeAgent` are not modelled.

- **S5:** `rulecast check`, `--json` frozen (§11.2), GitHub Action (`action.yml`, `docs/ci.md`). Deviations and additions:
  - `check` reuses the `sync` planning with an inspection pass and writes nothing (no lock, no manifest, no exclude).
    Repos are checked with concurrency 4; a failing repo is an `error` entry and does not stop the others.
  - **`--json` additions (§11.2, additive to the S0 sketch):** `repos[].reason`, `repos[].files[]` (per-file status),
    `issues[].locallyModified`, top-level `diagnostics`. A `collision` file has `status: "skipped"` with
    `kind: "collision"` (not drift, per the table); it is still listed in `issues`. An unchanged seed is `ok`, an
    edited seed `skipped`; `skip-block` / `skip-shadow` entries are `skipped`, never drift. A whole-run failure (bad
    config, unresolvable source, internal error) prints a JSON error document with `ok: false` and exit 2.
  - `skip-modified` maps to `modified` when the manifest records the path, else `collision` (manifest present) or
    `diverged` (no manifest). Without a manifest, a planned file identical on disk is `ok`. `I-CHECK-NO-MANIFEST`
    (info) says that orphaned files cannot be detected.
  - `--strict` exits 1 on any warning or collision. `--require-pinned`: pinned = path source, full 40-hex sha, a
    tag, or an exact npm version; anything else is `E-SOURCE-FLOATING` (exit 2).
  - **S4 limits closed:** `--json` `repos[].path` (sync and check) is relative to the cwd with forward slashes when
    that is shorter and on the same drive, `.` for the cwd, else absolute. Workspace discovery skips the source root
    (`I-SKIP-SOURCE`). git error text has credentials redacted (same rule as specs in the manifest). An internal
    error under `--json` still emits one JSON document (`E-INTERNAL`).
  - **Action:** composite, at the repo root. It runs `npx --no-install rulecast` when the consuming repo has rulecast
    installed, else builds the CLI from the action's own checkout (so the action ref pins the CLI version; nothing is
    fetched from npm). Inputs are passed through the environment, not interpolated into the script.
  - Known limits left open: a subdirectory target is still `E-TARGET-NOT-ROOT`; the npm cache key does not include
    the registry URL; in stealth mode `check` in a fresh CI clone can only report `missing` / `diverged`.
    From the S5 review, left for later: a non-git target (`W-NOT-A-REPO`) and an empty target list (`W-NO-TARGETS`)
    exit 0 unless `--strict`; a removed block (`W-BLOCK-REMOVED`) is not drift; without a manifest, files missing
    inside an existing unmanaged skill dir show as `missing` although `sync` skips them as collisions; a case-only
    rename on Windows / macOS can turn `modified` into `collision`; the action splits `targets` on whitespace (no
    paths with spaces). Fixed: userinfo containing an unencoded `@` is now redacted in full (specs and error text).

- **S7:** launch readiness; no change to the frozen formats or the CLI surface. §1.1 re-verified (see `docs/comparison.md`,
  2026-12-11, rulesync 46.0.0, ruler 0.3.46). Added the README rewrite, `examples/` with a smoke test (`test/examples.test.ts`),
  a README-vs-`--help` test, community files, `.github/workflows/release.yml` (tag or manual dispatch only, never on
  pull requests), `docs/releasing.md` (owner checklist), `docs/roadmap.md` (open items from §15 and §16 as issue-ready
  entries) and package metadata (`files` allowlist, `repository`, `bugs`, `homepage`, `publishConfig`). The version stays
  0.3.0 in `package.json` until the owner cuts the release.
- **Codex adapter (after S7):** new adapter id `codex` (added to the known ids accepted by `adapters` and `targets`,
  §4 and §9.2; additive). Layout verified against the Codex docs (§6.1): rules through `AGENTS.md`, skills in
  `.agents/skills/`, custom agents converted to `.codex/agents/<ns>--<name>.toml`. New codes
  `I-CODEX-AGENT-FIELDS-DROPPED` and `W-CODEX-SKILL-NO-NAME`. agentsmd no longer warns about skills and agents that
  codex delivers. The Claude adapter now records a skill file's real origin (`skills/<folder>/<file>`, was
  `skills/<file>`) in the manifest. Not enabled by default (`sync` still defaults to `claude`, `cursor`).
- **§17 (2026-12-13):** skill inventory and management designed as phases S9–S12 (planned, no code yet). Additive
  only: a new `skills` command group and `ui` (§11 unchanged), new diagnostic codes listed in §17.8. §14 gains S8
  (1.0 release) and the planned S9–S12.
- **§17 finalised (2026-12-13):** §17 rewritten as the build spec for S9–S12 (contract, final option tables, `--json`
  schema 1 documents, diagnostic codes, state dir and journal, write-safety rules, UI security, module ownership,
  T-SKL-01–42). Adds commands only (`skills list|show|doctor|cost|move|copy|disable|enable|restore|usage`, `ui`);
  §11 and every existing frozen format are unchanged. The skills `--json` documents (§17.7) are stable from 1.1.0
  and frozen on release. Releases: S9 1.1.0, S10 1.2.0, S11 1.3.0, S12 1.4.0. `acquireLock` gains an optional
  refresh; `sync` behaviour is unchanged.

---

## 17. Skill inventory and management (S9–S12)

Status: **decided 2026-12-13**, built in S9–S12 and unreleased. This section is the spec the phases were built from, in
parallel, after one contract commit (§17.13). It extends rulecast from "cast skills into repos" to "see and tidy every skill on
this machine". Same rules as the rest of this document: clean-room, verified facts only; an unverified or inferred
fact is labelled and never relied on silently. **§11 is unchanged**: everything here is a new command (`skills`,
`ui`) with its own options; no existing command, flag, exit code or `--json` field changes meaning. The `--json`
documents of §17.7 are **stable from 1.1.0** and become **[frozen]** with that release.

### 17.1 Goals and non-goals

A Claude Code user ends up with skills in many places: personal, managed, per project and per nested folder, from
plugins, from claude.ai sync, plus legacy `.claude/commands/`. Nothing shows which skills exist, which one wins for a
name, which copies have drifted apart, what the always-loaded listing costs, or which skills are never used.
rulecast already loads, hashes and casts skills, so the inventory is the other half of the same job.

Goals:

1. A read-only inventory with lint, resolution and listing cost (`skills list|show|doctor|cost`, S9).
2. A few crash-safe, reversible write operations (`move`, `copy`, `disable`, `enable`, `restore`, S10).
3. A local, privacy-preserving usage report over Claude Code transcripts (`skills usage`, S11, experimental).
4. A loopback-only web UI over the same core (`rulecast ui`, S12, experimental).

Non-goals: a marketplace or registry; editing `SKILL.md` content; anything that talks to the network (the UI
listens on loopback only and fetches nothing); a native desktop app (reconsidered only after `rulecast ui` is in
use); Windows-only features; editing `enabledPlugins` or any plugin file; Codex (`.agents/skills`) scanning, which
joins as a second scanner after S10 (§17.16).

### 17.2 Verified facts

Source: code.claude.com/docs/en `skills`, `permissions`, `settings`, `managed-settings`, `plugins/loading`,
`plugins-reference`, `claude-directory`, read 2026-12-13, plus a key-only scan of one local install (no values
printed). "Inferred" = stated indirectly; "unverified" = not stated anywhere read.

| Fact | Status |
|---|---|
| Personal skills `<claudeHome>/skills/<name>/SKILL.md`; project `<repo>/.claude/skills/`; legacy `.claude/commands/*.md` (personal and project); a skill beats a command of the same name | Confirmed |
| Managed dir: `/Library/Application Support/ClaudeCode/` (macOS), `/etc/claude-code/` (Linux and WSL; user-writable on WSL), `C:\Program Files\ClaudeCode\` (Windows; the legacy `C:\ProgramData\ClaudeCode` is not read). It holds `managed-settings.json`, `managed-settings.d/*.json`, `managed-mcp.json` | Confirmed |
| Managed skills at `<managed dir>/.claude/skills/<name>/SKILL.md` | **Inferred** (the skills page says so; the managed-settings page does not list it) |
| Same name: managed beats personal, personal beats project | Confirmed |
| Nested `<rel>/.claude/skills/` is namespaced by path (`/apps/web:deploy`); nested skills load the first time Claude touches a file in that subdirectory, not at startup | Confirmed |
| Between two `--add-dir` directories the first added wins; the other becomes `/<prefix>:<skill>` (v2.1.309+) | Confirmed; not modelled (§17.3) |
| Skill entries may be symlinks | Confirmed |
| Reserved: names `anthropic-skills` and `anthropic-skills:*`; `<claudeHome>/skills/synced/` (claude.ai sync, not to be hand-edited); `skills/.trash/` exists | Confirmed |
| Name refuses control, zero-width, bidi and private-use characters, any blank other than a single space between words, and `<` `>` | Confirmed |
| Identity: frontmatter `name`, default the folder; frontmatter is read only when `---` is line 1; bad YAML still loads the skill without metadata (but see the next row); unknown keys ignored; frontmatter booleans accept yes/no/on/off/1/0 | Confirmed |
| Claude Code reads some invalid YAML leniently: a skill whose `description` holds an unquoted `: ` still shows its description and triggers. Strict parsers (rulecast, other tools) reject the whole block | Observed locally, **undocumented** |
| Plugins: root `<claudeHome>/plugins` (moved by `CLAUDE_CONFIG_DIR` or `CLAUDE_CODE_PLUGIN_CACHE_DIR`); versions in `cache/<marketplace>/<plugin>/<version>/`, several may coexist (orphaned ones kept 14 days); the active path is `installPath` in `installed_plugins.json` (`{version:2, plugins:{"<name>@<marketplace>":[{scope, installPath, version, …}]}}`, an **array** per id); enabled state `enabledPlugins["<name>@<marketplace>"]` (boolean) merged across settings; unset means the manifest `defaultEnabled` (default true) | Confirmed; which file `CLAUDE_CODE_PLUGIN_CACHE_DIR` moves is **inferred** |
| Other plugin origins: `@inline` (`--plugin-dir`), `@skills-dir` (a folder inside a skills dir with `.claude-plugin/plugin.json`), `@synced` (`plugins/synced/`, no install record). Plugin skills: `skills/<name>/SKILL.md` plus dirs named by the manifest `skills` key; a plugin with only a root `SKILL.md` is one skill; always invoked as `/<plugin>:<skill>` | Confirmed |
| `skillOverrides: {"<name>": "on"\|"name-only"\|"user-invocable-only"\|"off"}`, missing = `on`; matched by name only in user, project and local settings; `/skills` writes `.claude/settings.local.json`; in managed settings or a `--settings` file an alias entry can only restrict; plugin skills are not affected | Confirmed |
| `skillOverrides` merges per key across settings files; one name entry hides same-named skills in two scopes | **Unverified** (§17.17) |
| Listing: name + description of every model-invocable skill is in context; `description` + `when_to_use` cut at `skillListingMaxDescChars` (default 1,536); budget = `skillListingBudgetFraction` (default 0.01) × context window, or a fixed `SLASH_COMMAND_TOOL_CHAR_BUDGET` characters; every name is always listed; on overflow, descriptions of the least-invoked skills drop first; `disable-model-invocation: true` skills are not listed | Confirmed; no fixed default in characters |
| Claude Code watches skill dirs and applies adds, edits and removals live; `/reload-skills` rescans | Confirmed |
| Transcripts `<claudeHome>/projects/<project>/<session>.jsonl`, subagents in `<session>/subagents/*.jsonl` (same format); project dir = cwd with `:` `\` `/` replaced by `-`; retention `cleanupPeriodDays` (default 30); set-aside copies `*.orphaned-*.jsonl`, `*.jsonl.superseded-*`; skill calls are `tool_use` `name:"Skill"` `input:{skill,args?}`; slash calls show `<command-name>` in user text | Observed locally, **undocumented**: unstable by definition |
| `SKILL.md` should stay under 500 lines; `claude plugin validate <dir>` exists (v2.1.233+) | Confirmed |

The precedence and location facts are data in one module (`resolve.ts`), as the adapter layouts are (§6.1), so a
docs change is a local fix.

### 17.3 Scopes and discovery

Four scopes: `managed`, `personal`, `project`, `plugin`. Nested folders are `project` entries with a `namespace`;
legacy commands are `kind: "command"` in the personal or project scope. `--add-dir` directories are a per-session
flag that rulecast cannot see on disk and are not modelled.

**Seams.** Core code reaches the home dir only through `SkillsEnv` (`src/skills/env.ts`, the only file in
`src/skills/` that imports `node:os`). `claudeHome`: `RULECAST_CLAUDE_HOME`, else `CLAUDE_CONFIG_DIR`, else
`<home>/.claude`. `managedDir`: `RULECAST_CLAUDE_MANAGED`, else the per-OS path of §17.2. `stateDir` (§17.9):
`RULECAST_STATE`, else `%LOCALAPPDATA%\rulecast\state` (win32), `$XDG_STATE_HOME/rulecast`,
`~/.local/state/rulecast`. `cacheDir`: as §9.3. There are no CLI flags for these. `RULECAST_TEST_GUARD=1` makes
`skillsEnv()` throw if any resolved dir lies outside `os.tmpdir()`; the test helper always sets it.

**Where discovery looks.**

| Scope | Location | Notes |
|---|---|---|
| managed | `<managedDir>/.claude/skills/*/SKILL.md` | read-only; path inferred (§17.2); a platform with no documented dir is skipped with `I-SKILL-SCOPE-UNKNOWN`. On WSL the dir is user-writable; rulecast still treats it as read-only |
| personal | `<claudeHome>/skills/*/SKILL.md`, `<claudeHome>/commands/**/*.md` | entries under `skills/synced/` are listed with `writable: false`; `skills/.trash/` is skipped |
| project | `<repo>/.claude/skills/*/SKILL.md`, `<repo>/.claude/commands/**/*.md`, and every `<repo>/<rel>/.claude/skills/` (namespace `<rel>`, POSIX) | for every known repo (below) |
| plugin | each distinct `installPath` in `<plugin root>/installed_plugins.json`, folders under `<plugin root>/synced/`, every `--plugins <dir>`, and `@skills-dir` plugins found inside any scanned skills dir | read-only; never "the newest version dir"; orphaned versions are never scanned |

**Known repos** (`knownRepos`, no source needed): the consumer config's `targets` and `workspace` (§10, config is
optional), every `--root <dir>` scanned for dirs containing `.claude/skills` or `.claude/commands`, and the git
toplevel of `--cwd`. Deduplicated with `pathKey`; each `RepoRef` records `via` and `id` (12 hex of sha256 over the
fold key of the root). Roots are real paths, so the cwd is made one too before anything is compared with them (links,
Windows 8.3 names).

**Plugins.** A folder inside a skills dir that contains `.claude-plugin/plugin.json` is a plugin (`@skills-dir`),
not a skill. A plugin's skills are `skills/<name>/SKILL.md` plus the dirs named by its manifest `skills` key; a plugin
with only a root `SKILL.md` is one skill. Entries are named `<plugin>:<skill>`. `enabled` comes from
`enabledPlugins["<name>@<marketplace>"]` (highest settings layer that sets it, §17.5), else the manifest
`defaultEnabled`, else true. Which install record of an id applies to which project is not modelled: every distinct
`installPath` is listed. Undocumented plugin files (`blocklist.json`, `*-cache*.json`, `store/`, markers) are never
read.

**Walk rules (normative).**

1. `lstat` everything; never follow a link, except exactly one link **at skill-folder level** that points to a
   directory: it is followed and recorded as `linkedTo`. Any other link or special file inside a skill sets
   `hasLinks: true` and is hashed as `symlink:<target>` (never followed).
2. Track visited directories by dev+ino. Skip `.git`, `node_modules` and `.rulecast-tmp-*`.
3. Limits per root: depth 6, 200,000 entries, 10 s. Hitting one gives `W-SCAN-TRUNCATED`, which names the limit, and a
   partial result. The depth limit cuts only the branch that is too deep: its siblings are still searched. The entry
   and time limits stop the whole walk.
   Unreadable entries are counted in one `I-SKILL-UNREADABLE` per root.
4. Read only `SKILL.md`, command files, settings files, rulecast manifests, `installed_plugins.json` and plugin
   manifests. Every other file is only hashed and counted. Nothing from a skill is ever executed.

**Reading `SKILL.md`.** At most 256 KiB are read; the frontmatter must close within the first 64 KiB. Decoding uses a
fatal UTF-8 decoder: on failure, or on a UTF-16 BOM, `W-SKILL-ENCODING` and the skill is treated as having no
metadata (as Claude Code does). YAML goes through `src/frontmatter.ts` (core schema, no custom tags, alias cap).
Hashing streams the bytes; a skill tree over 100 MB gets `hash: null`, `rawHash: null`
(`I-SKILL-HASH-SKIPPED`) and cannot be moved or copied.

**Names.** Name = frontmatter `name` (frontmatter booleans parsed as Claude Code does: yes/no/on/off/1/0), else the
folder; a command's name is its file name without `.md` (the naming of commands in subfolders is not modelled). Names
are compared with `foldKey` (NFC + lower case) on every OS.

### 17.4 Data model

Types live in **`src/skills/model.ts`** (contract-owned, frozen with the contract commit); it is the source of truth
for field types. This table states the semantics. All paths are POSIX-style (`/`, drive kept as `C:/x`) and
**absolute**: unlike §2, a skill inventory spans the home dir, so there is no single repo root to be relative to.
Native paths exist only at the I/O boundary (`src/skills/paths.ts`).

| Type.field | Meaning |
|---|---|
| `SkillEntry.id` | 12 hex of sha256(`scope` + NUL + `foldKey(dir)`); stable across runs; the only handle the UI uses |
| `.name` | invocation name without `/`: `deploy`, `apps/web:deploy`, `plug:deploy` |
| `.folder`, `.kind` | folder (or command file) name; `"skill"` or `"command"` |
| `.scope`, `.namespace`, `.plugin`, `.repo` | §17.3 |
| `.root`, `.dir` | absolute skills/commands dir, and the skill folder or command file |
| `.linkedTo?` | real target when the skill folder itself is a link (followed once) |
| `.hasLinks` | any link, junction, FIFO or device inside the skill |
| `.enabled?` | plugin entries only: plugin enabled state (§17.3) |
| `.description`, `.frontmatter` | parsed metadata; `{}` when absent or unparsable |
| `.userInvocable`, `.modelInvocable` | from frontmatter (`user-invocable`, `disable-model-invocation`), before overrides |
| `.listingChars`, `.listingCapped` | length of `description` + `when_to_use`, capped at the **default** cap of 1,536; whether it was cut. `list` and `doctor` (`W-SKILL-DESC-TRUNCATED`) use this stored value; `cost` recomputes it with the configured `skillListingMaxDescChars` (§17.5, §17.7) |
| `.files[]` | `{path (relative), size, hash, rawHash}` |
| `.bytes` | sum of sizes |
| `.hash` | `skillTreeHash`: sorted `path NUL hashBytes(…)` lines, CRLF-insensitive for text; used for duplicate and drift detection only |
| `.rawHash` | `skillRawTreeHash`: same structure over raw bytes, no normalisation; used for copy verification, plan preconditions and backups |
| `.managedBy?` | `{tool:"rulecast", manifest, origin, modified}` when a rulecast manifest (stealth or commit, §7.1) records files under `.claude/skills/<folder>/` as `managed`; `modified` = any on-disk hash differs. Never set for personal, managed or plugin scope. Not the same thing as `scope: "managed"` |
| `.writable` | false for managed and plugin scope, `synced`, and `managedBy` |
| `.diagnostics` | per-entry findings |
| `RepoRef` | `{id, root, via: "config"\|"workspace"\|"root-scan"\|"cwd", isGit}` |
| `OverrideLayer` | one settings file: `{file, level: "managed"\|"personal"\|"project"\|"project-local", repo?, values, error?}`; holds `skillOverrides` only. `enabledPlugins` and the budget keys are read by `settings.ts` (`readBudget`) and are not part of the inventory |
| `Inventory` | `{schema:1, generatedAt, claudeHome, repos, entries, overrides, diagnostics}` |
| `ResolvedSkill` | per name in one cwd view: `{name, winner, shadowed[], override, overrideFrom?, visibility}` |
| `Visibility` | `hidden` (override `off`), `name-only` (override `name-only`), `user-only` (override `user-invocable-only` or `disable-model-invocation`), else `listed` |
| `SkillPlan` | `{schema, id, action, runId, entries, steps, preconditions, blocked, fingerprint, diagnostics}`; `blocked` = any error diagnostic |
| `SkillPlan.preconditions[]` | `{path, kind: "tree"\|"absent"\|"file", rawHash?}` (§17.10) |
| `SkillPlan.fingerprint` | sha256 over steps + preconditions |
| `PlanStep` | `copy-dir`, `verify`, `backup-dir`, `delete-dir`, `set-override`, `archive`, `unarchive`; staging and trash are internal to `apply.ts` |
| `RunJournal` | `{schema, runId, action, startedAt, finishedAt?, plan, done, state}` (§17.9) |
| `UsageEvent` | `{at, session, project?, skill, via: "slash"\|"tool"\|"unknown"}`; `session` is a hash, `project` a basename (§17.11) |

Shared helpers (contract, implemented): `skillTreeHash` and `skillRawTreeHash` (`hash.ts`), `entryId`, `toPosix`,
`toNative` (`paths.ts`), `sanitizeText` (`text.ts`), `okDoc`/`errDoc` (`envelope.ts`), `runId` (moved to
`src/engine/runid.ts`, shared with `sync`), `findConsumerFile` (moved to `src/config/locate.ts`).

### 17.5 Resolution, precedence and overrides

`resolve(inventory, cwd)` (pure) computes what Claude Code would load when started in `cwd`:

1. Collect `<repo>/.claude/skills` and `.claude/commands` from `cwd` up to the git toplevel (or up to, not including,
   the home dir outside git), plus personal, managed and enabled plugin entries.
2. `.claude/skills` dirs **below** `cwd` are nested: namespaced `<rel>:<skill>` and loaded lazily. Dirs between `cwd`
   and the repo root are treated as un-namespaced (**inferred**, §17.17).
3. Per name: managed > personal > project; within one scope a skill beats a command (`I-SKILL-COMMAND-SHADOWED`).
   Plugin and nested names are namespaced and never clash with plain names. Losers are `shadowed`.
4. Apply the effective override (below) to get `visibility`.

`list` and `doctor` report the whole inventory (every known repo); `show`, `cost` and the shadowing checks of
`move`/`copy` use the `--cwd` view. The UI pages for both show one repo only (§17.12), so `W-SKILL-DRIFT` and
`I-SKILL-DUPLICATE` between two repos appear in the CLI, not in the UI.

**Overrides are name-wide.** A `skillOverrides` entry matches by name, not by scope or path, so `disable deploy`
affects every skill named `deploy` that the written file applies to; `disable` warns `W-SKILL-OVERRIDE-NAME-WIDE` when
more than one entry has that name. Plugin skills cannot be disabled this way: `E-SKILL-OVERRIDE-UNSUPPORTED`, hint
"disable the plugin with `/plugin`". rulecast never edits `enabledPlugins`.

| `--in` | File written | Default when |
|---|---|---|
| `project` | `<repo>/.claude/settings.local.json` (what `/skills` writes) | the entry is in a repo |
| `personal` | `<claudeHome>/settings.json` | otherwise |

**Effective value** (`effectiveOverride`, pure): managed settings first (they can only restrict), then
project-local > project > personal, taking the highest layer that sets the key. This assumes per-key merge, which is
**unverified**; until a live test settles it (§17.17), every plan that writes an override also reports
`W-SKILL-OVERRIDE-MASKED` when another layer would still decide the result for an affected repo. Budget settings
(`skillListingBudgetFraction`, `skillListingMaxDescChars`) and `enabledPlugins` are read with the same layer order.
`Skill(...)` permission rules are not evaluated in 1.x (§17.16).

### 17.6 CLI (additive to §11)

**Parsing under the frozen §11 model.** `skills` and `ui` join `CommandName`. For `skills`, the next non-dash token
(skipping the values of `--config`/`--cwd`) is the subcommand; it is removed from the positionals and the rest is
parsed `strict` against `GLOBAL_OPTIONS` plus that subcommand's table (`SKILLS_OPTIONS`). `rulecast skills` with no or
an unknown subcommand is a usage error (exit 2) listing the subcommands; `rulecast skills --help` and
`rulecast skills <sub> --help` exit 0. `ui` is top level. Global options (§11) apply everywhere. The tables below are
**final with the contract commit; phases do not add flags.**

| Command | Positionals | Options |
|---|---|---|
| `skills list` | – | `--scope <s>` (multi), `--root <dir>` (multi), `--plugins <dir>` (multi) |
| `skills show` | `<name\|id>` | `--root`, `--plugins` |
| `skills doctor` | – | `--scope`, `--root`, `--plugins`, `--strict` |
| `skills cost` | – | `--root`, `--plugins`, `--context <tokens>` (default 200000) |
| `skills move` | `<name\|id>` | `--to <personal\|project\|repo path>`, `--replace`, `--dry-run`, `--root`, `--allow-tracked` |
| `skills copy` | `<name\|id>` | `--to`, `--replace`, `--dry-run`, `--root`, `--allow-tracked` |
| `skills disable` | `<name\|id>` | `--in <personal\|project>`, `--via <override\|archive>` (default `override`), `--dry-run`, `--allow-tracked` |
| `skills enable` | `<name\|id>` | `--in <personal\|project>`, `--dry-run` |
| `skills restore` | `[<run-id>]` | `--dry-run` |
| `skills usage` | – | `--since <YYYY-MM-DD\|Nd>`, `--cache`, `--root` |
| `ui` | – | `--port <n>` (default 0 = random), `--open` |

Semantics:

- `<name|id>` matches an invocation name (fold key) or an entry id. No match: `E-SKILL-NOT-FOUND`; several matches:
  `E-SKILL-AMBIGUOUS` listing the ids. `enable` also looks in the archive index (§17.9).
- `--to project` is the repo of `--cwd`; a path must be a known repo or a git toplevel, else the existing
  `E-TARGET-MISSING` / `E-TARGET-NOT-ROOT`.
- `show` prints every copy of the name, the winner from `--cwd`, hashes and a per-file summary between copies
  (same / differs / missing); no text diff in the CLI.
- `cost` prints listing characters per scope and in total against the budget (§17.7); tokens are labelled estimates.
- `disable --via override` writes `skillOverrides.<name> = "off"`; `--via archive` moves the folder into the archive.
  `enable` reverses whichever `disable` did (archive first; both present: `E-SKILL-AMBIGUOUS`).
- `restore` with no run id lists runs (`RunsDoc`); with an id it restores that run's backups.
- `ui` prints the URL to stderr (`{url, port}` on stdout with `--json`) and does **not** open a browser unless
  `--open` is given (§17.12).
- Human output: every string read from disk passes through `sanitizeText()` (§17.10, rule 18).

**Exit codes** (§11 conventions, 2 wins over 1 over 0):

| Command | 0 | 1 | 2 |
|---|---|---|---|
| `list`, `show`, `cost`, `usage` | success | – | error, not found, ambiguous |
| `doctor` | no error finding (and no warning under `--strict`) | an error finding, or a warning under `--strict` | run error |
| `move`, `copy`, `disable`, `enable`, `restore` | applied, or dry-run of an unblocked plan | – | blocked plan (also under `--dry-run`), failed apply, lock or recovery error |
| `ui` | stopped normally (Ctrl+C, idle, hard stop, shutdown) | – | `E-UI-PORT`, start-up error |

A contract stub prints `E-NOT-IMPLEMENTED` and exits 2. §11.5's statement that `--dry-run` exists on `sync` and
`import` stays true for §11; the skills write commands add their own `--dry-run`.

### 17.7 `--json` documents (schema 1)

Stable from 1.1.0 (**[frozen]** once released: fields may be added; existing ones keep name, type and meaning).
One document on stdout, human text on stderr, as §11. Unlike `sync`/`check`, skills documents use an envelope:
`{schema:1, ok:true, command:"skills <sub>", data:<payload>}`; errors are `{schema:1, ok:false, command,
error:{code, message, hint?}}`.

| Command | `data` |
|---|---|
| `list` | `ListDoc`: `{claudeHome, cwd, repos[], skills[], diagnostics[]}`; each skill is a `SkillEntry` without `files`, `frontmatter`, `diagnostics`, plus `override` and `shadowedBy?` (entry id) |
| `show` | `ShowDoc`: `{cwd, name, winner, shadowed[], override, overrideFrom?, visibility}` with full entries (`files[]`, `frontmatter`) |
| `doctor` | `{strict, findings:[{code, severity, message, entry?, path?, line?, hint?}], counts:{error, warning, info}}` |
| `cost` | `{contextTokens, budgetChars, budgetSource:"env"\|"settings"\|"default", budgetEstimated, maxDescChars, usedChars, usedTokens, overBudget, lines:[{name, entry, scope, visibility, listingChars, capped, tokens}]}` |
| `usage` | `{experimental:true, since?, oldest?, filesRead, linesRead, linesSkipped, unknown, rows:[{name, entry?, count, sessions, lastUsed}], unused:[name]}` |
| `move`, `copy`, `disable`, `enable`, `restore <id>` | `WriteDoc`: `{dryRun, plan:{id, action, runId, entries, steps, preconditions, blocked, fingerprint, diagnostics}, result?:{planId, runId, ok, done, failed?:{step, code, message}, journal, diagnostics}}` |
| `restore` (no id) | `RunsDoc`: `{runs:[{runId, action, state, startedAt, finishedAt?, bytes}]}` |
| `ui` | `{url, port}` |

A blocked plan prints the `WriteDoc` with `ok:false` and `error` taken from its first error diagnostic.

**Cost arithmetic.** `budgetChars` = `SLASH_COMMAND_TOOL_CHAR_BUDGET` from the process environment when set
(`budgetSource:"env"`, exact); else `skillListingBudgetFraction` (settings, else 0.01) × `--context` × 4
(`budgetEstimated:true`, 4 characters per token). `maxDescChars` = `skillListingMaxDescChars` (settings, else 1,536).
Only entries loaded at start count (nested-below-cwd and disabled plugins do not); `hidden` and `user-only` entries
count 0; a `name-only` entry counts the length of its name (an assumption: the documentation fixes only `hidden` and
`user-only` at 0). `tokens` = ceil(chars / 4), always an estimate. `cost` exits 0 even when over budget; `doctor` carries
`W-SKILL-BUDGET`.

### 17.8 Diagnostic codes

Codes are stable identifiers; the prefix is the severity. Existing codes (§3, §16) keep their meaning, and some are
reused as they are: `E-TARGET-MISSING`, `E-TARGET-NOT-ROOT` (a `--to` path that is no known repo, §17.6) and `E-LOCK`
(lock contention, §17.9). `E-INTERNAL` (§11) covers unexpected failures.

| Code | Sev. | Phase | Meaning |
|---|---|---|---|
| `E-NOT-IMPLEMENTED` | E | C | contract stub reached (removed as phases land) |
| `E-USAGE` | E | C | usage error of a `skills` subcommand or `ui`; under `--json` it is an error envelope (exit 2) |
| `E-TEST-GUARD` | E | C | `RULECAST_TEST_GUARD=1` and a skills path resolved outside the temp dir (tests only) |
| `E-SKILL-NOT-FOUND` | E | S9 | no entry matches the name or id |
| `E-SKILL-AMBIGUOUS` | E | S9 | several entries match; ids listed |
| `E-SKILL-MANAGED` | E | S10 | the skill (or the target) is owned by a rulecast manifest; change the rulecast source instead. Disable by override stays allowed |
| `E-SKILL-READONLY` | E | S10 | source to move/archive or target lies in managed, plugin or `synced` scope, or inside `.git/` |
| `E-SKILL-EXISTS` | E | S10 | target folder or name exists (fold key, folder or frontmatter name), or the target repo's manifest knows the name; `restore` never overwrites |
| `E-SKILL-RESERVED-NAME` | E | S10 | target name is `synced`, `anthropic-skills` or `anthropic-skills:*` |
| `E-SKILL-LINK` | E | S10 | skill folder is a link, or contains a link, junction, FIFO or device; paths listed. Move, copy, archive refused |
| `E-SKILL-VERIFY` | E | S10 | raw tree hash or file list (with case) of a copy differs from the source |
| `E-SKILL-PLAN-STALE` | E | S10 | a plan precondition no longer holds at apply time |
| `E-SKILL-SOURCE-BUSY` | E | S10 | source could not be renamed into trash (locked file); the target was rolled back |
| `E-SKILL-CWD` | E | S10 | the process cwd is inside the source or the target |
| `E-SKILL-TRACKED` | E | S10 | a source file, or the `settings.local.json` to write, is tracked by git; `--allow-tracked` downgrades it to `W-SKILL-TRACKED` |
| `E-SKILL-OVERRIDE-UNSUPPORTED` | E | S10 | override requested for a plugin skill |
| `E-SKILL-LONG-PATH` | E | S10 | Windows: a final path in the plan is 260 characters or longer |
| `E-SKILL-TOO-LARGE` | E | S10 | skill over 50 MB or 5,000 files, or not hashed (`I-SKILL-HASH-SKIPPED`) |
| `E-SKILL-JOURNAL` | E | S10 | an unfinished journal cannot be read or resolved; nothing else is written until it is |
| `E-SETTINGS-PARSE` | E | S10 | settings file is not strict JSON (comments, trailing commas, syntax) |
| `E-SETTINGS-DUPLICATE-KEY` | E | S10 | duplicate key at any depth |
| `E-SETTINGS-ROUNDTRIP` | E | S10 | re-serialising would change more than `skillOverrides.<name>` |
| `E-SETTINGS-BUSY` | E | S10 | the file kept changing under us (3 retries) |
| `E-RESTORE-UNKNOWN-RUN` | E | S10 | no such run id |
| `E-UI-PORT` | E | S12 | the requested port is busy; no fallback |
| `W-SKILL-SHADOWED` | W | S9 | same name in several scopes; winner and losers listed |
| `W-SKILL-DRIFT` | W | S9 | same name, different `hash` across scopes or repos |
| `W-SKILL-NO-DESCRIPTION` | W | S9 | missing `description` (existing code, §3); not reported when the YAML does not parse but the block has a `description:` line (`W-SKILL-FRONTMATTER` covers it) |
| `W-SKILL-DESC-TRUNCATED` | W | S9 | `description` + `when_to_use` over the per-entry cap |
| `W-SKILL-FRONTMATTER` | W | S9 | `---` not on line 1, frontmatter not closed within 64 KiB, or YAML that does not parse |
| `W-SKILL-NAME-MISMATCH` | W | S9 | frontmatter `name` differs from the folder (existing code, §3) |
| `W-SKILL-NAME-CHARS` | W | S9 | name has characters Claude Code refuses (§17.2) |
| `W-SKILL-RESERVED-NAME` | W | S9 | an existing skill uses a reserved name |
| `W-SKILL-LONG` | W | S9 | `SKILL.md` over 500 lines (guidance, not a limit) |
| `W-SKILL-CASE-CLASH` | W | S9 | two folders differ only by case |
| `W-SKILL-ENCODING` | W | S9 | `SKILL.md` not valid UTF-8, or has a UTF-16 BOM; read without metadata |
| `W-SKILL-BUDGET` | W | S9 | listing over the budget in the `--cwd` view |
| `W-SCAN-TRUNCATED` | W | S9 | a walk limit (depth, entries, time) was hit; result partial |
| `W-FILE-ENCODING` | W | S13 | an instruction file (`CLAUDE.md`, `AGENTS.md`, a rule file) is UTF-16, holds NUL bytes or is not valid UTF-8 (§18.5) |
| `W-SKILL-PROMOTE-SHADOWS` | W | S10 | the new personal copy will shadow project skills of that name; repos listed |
| `W-SKILL-OVERRIDE-NAME-WIDE` | W | S10 | the override affects more than one entry |
| `W-SKILL-OVERRIDE-MASKED` | W | S10 | another settings layer still decides the result for an affected repo |
| `W-OVERRIDE-CHANGED` | W | S10 | `enable`: the value is no longer the one rulecast wrote; nothing changed |
| `W-SKILL-TRACKED` | W | S10 | tracked files touched under `--allow-tracked`; `git status` will show it |
| `W-USAGE-FORMAT` | W | S11 | over 20% of candidate lines skipped: the transcript format probably changed |
| `I-SKILL-DUPLICATE` | I | S9 | same name, identical `hash` in several places |
| `I-SKILL-COMMAND-SHADOWED` | I | S9 | a command hidden by a skill of the same name |
| `I-SKILL-SCOPE-UNKNOWN` | I | S9 | a scope with no documented location on this platform was skipped. **Reserved, not emitted yet** |
| `I-SKILL-UNREADABLE` | I | S9 | count of unreadable entries under one root |
| `I-SKILL-HASH-SKIPPED` | I | S9 | tree over 100 MB, not hashed |
| `I-SKILL-RECOVERED` | I | S10 | an interrupted run was rolled forward or back at the start of a write command (§17.9) |
| `I-SKILL-UNTRACKED` | I | S10 | a copy into a stealth-mode repo created an untracked folder; hint: `rulecast import` + `sync` to share it |
| `I-SETTINGS-RELOAD` | I | S10 | a settings file was written; an open `/skills` menu may overwrite it |
| `I-USAGE-EXPERIMENTAL` | I | S11 | printed by every `usage` run |

`doctor` may add a hint to run `claude plugin validate <dir>` on plugin findings; it never runs it.

**UI HTTP codes.** These exist only in the `error.code` of API responses of `rulecast ui` (§17.12), never in CLI
output; the statuses are what `src/ui/server.ts` and `src/ui/api.ts` send. The server's own checks run in the order
Host, cross-site, method, Origin, target, route, token, body.

| Code | HTTP | When |
|---|---|---|
| `E-UI-AUTH` | 401 | wrong start-up code, or a missing or wrong session token |
| `E-UI-SESSION` | 403 | the start-up code was already used, or expired (120 s) |
| `E-UI-HOST` | 421 | `Host` is not exactly `127.0.0.1:<port>` |
| `E-UI-ORIGIN` | 403 | `Sec-Fetch-Site` is `cross-site` or `same-site`, or `Origin` is missing (non-GET) or foreign |
| `E-UI-METHOD` | 405 | any method other than GET and POST, or the wrong method for a route |
| `E-UI-MEDIA-TYPE` | 415 | a body that is not `application/json` |
| `E-UI-TOO-LARGE` | 413 | a body over 64 KiB |
| `E-UI-BAD-REQUEST` | 400 | bad request target, unknown field or query parameter, missing or invalid JSON body, path-like id |
| `E-UI-NOT-FOUND` | 404 | unknown static path or API route |
| `E-UI-PLAN-UNKNOWN` | 404 | the plan id is unknown, expired, already applied or belongs to another session |
| `E-UI-STOPPED` | 503 | the UI has stopped |
| `E-SKILL-BLOCKED` | 422 | fallback code of a blocked plan whose diagnostics carry no error code; normally the plan's first error code is used |

A `SkillsError` raised inside the API is mapped by code: `E-SKILL-NOT-FOUND` and `E-RESTORE-UNKNOWN-RUN` 404;
`E-SKILL-PLAN-STALE`, `E-SKILL-AMBIGUOUS`, `E-SKILL-SOURCE-BUSY`, `E-SETTINGS-BUSY` and `E-LOCK` 409;
`E-NOT-IMPLEMENTED` 501; anything else 422. An unexpected error is `500 E-INTERNAL` with a generic message.

### 17.9 State directory, journal, backups, locks

`<state>` is `SkillsEnv.stateDir` (§17.3); mode 0700 on POSIX. Nothing of it lives in a repo.

```
<state>/skills/
  lock                                  skills write lock (acquireLock)
  overrides.json                        previous override values (§17.10 rule 14)
  runs/<run-id>/journal.json            write-ahead journal, fsynced at each state
  runs/<run-id>/backup/<entry-id>/      verified raw copy of every removed or replaced folder
  runs/<run-id>/backup/settings/<n>.json  byte copy of each settings file before it was written
  archive/<entry-id>/                   disable --via archive
  archive/index.json                    entry id, name, original dir, scope, repo, rawHash, run id
```

**Journal states**: `planned → staged → committed → backed-up → source-trashed → done`, plus `rolled-back`.
Operations use the subset they need (copy: `planned → staged → committed → done`; archive:
`planned → backed-up → source-trashed → done`; unarchive and restore: `planned → staged → committed → done`). The
journal names its staging and trash dirs before creating them.

**Recovery**: every write command (`move`, `copy`, `disable`, `enable`, `restore`, UI apply) first takes the lock
and resolves every unfinished journal, except under `--dry-run`, which writes nothing at all (§17.10 rule 10) and so
recovers nothing. Recovery that did something prints `I-SKILL-RECOVERED`. It runs as follows: before `committed`, roll back (remove staging, restore a trashed `--replace`
target); at `committed` or later, roll forward. A `.rulecast-tmp-*` dir is deleted only when a journal names it.
Failure: `E-SKILL-JOURNAL`, nothing else written.

**Locks**: skills writes take `<state>/skills/lock`, and also the repo's `<git-dir>/rulecast/lock` (§7.1) when writing
into a repo that has a rulecast manifest; always in that order. `acquireLock` gains an optional refresh: the holder
rewrites its timestamp every 60 s, so a live holder is never taken over as stale. The change to
`src/engine/lock.ts` is contract-owned and does not change `sync` behaviour. Contention is the existing `E-LOCK`.

**Backups** are kept until the user deletes them (pruning is later, §17.16). `restore` with no run id shows each
run's size.

### 17.10 Write safety (normative)

Every rule applies to the CLI and to the UI, which call the same core.

**Scope and refusals**

1. Never write into managed, plugin or `synced` scope, or inside `.git/` (`E-SKILL-READONLY`).
2. A `managedBy` skill is not moved, archived or copied over (`E-SKILL-MANAGED`); copying from it is allowed;
   disabling it by override is allowed.
3. A skill folder that is a link, or that contains any link, junction, FIFO or device, is refused for move, copy and
   archive (`E-SKILL-LINK`, paths listed). Disable by override stays allowed.
4. Target collisions use `foldKey` for the folder name and the frontmatter `name` on every OS (`E-SKILL-EXISTS`).
   Targets named `synced` or `anthropic-skills*` are refused (`E-SKILL-RESERVED-NAME`). A name the target repo's
   manifest knows is refused, because the next `sync` would hit `skip-collision`.
5. `--replace` replaces the whole folder, never merges; the old folder goes to the backup in full first. Refused
   when the existing folder is not `writable`.
6. A source file tracked by git (`git ls-files`, read-only) gives `E-SKILL-TRACKED` unless `--allow-tracked`
   (then `W-SKILL-TRACKED`). rulecast never runs a git command that writes.
7. `E-SKILL-CWD` when `process.cwd()` is inside the source or the target.
8. Windows: a final path of 260 characters or more is `E-SKILL-LONG-PATH`. Size cap: over 50 MB or 5,000 files is
   `E-SKILL-TOO-LARGE`.
9. A copy into a stealth-mode repo gives `I-SKILL-UNTRACKED`. A move or copy to personal that will shadow project
   skills of that name in known repos gives `W-SKILL-PROMOTE-SHADOWS` listing them.

**Plans**

10. Every write is planned first; `--dry-run` prints the plan and writes nothing anywhere (repos, home, state).
11. A plan stores a precondition for every path it touches: the source's `rawHash` (`tree`), the absence of the
    target compared by fold key (`absent`), and each settings file's byte hash (`file`). `applyPlan` takes the
    lock, runs recovery, re-checks every precondition and fails with `E-SKILL-PLAN-STALE` on any change. The CLI
    re-checks too, although it plans and applies in one process. The planner (`plan.ts`) is pure; `checkPlan` adds what
    needs the disk (precondition state, git tracking, the cwd, the target repo's manifest, the real settings files)
    before a plan is shown or applied, and `--dry-run` stops after it. The skills lock is taken first, then the lock of
    each touched repo.

**Move protocol** (copy, archive, unarchive and restore are subsets)

12. Staging and trash dirs are `<scope base>/.rulecast-tmp-<rand>/`, where the scope base is `<claudeHome>` or
    `<repo>/.claude`: on the same volume as the target (staging) or the source (trash), never inside a scanned
    `skills/` folder. Order:
    1. write the journal (`planned`);
    2. copy the source into staging, keeping bytes and the executable bit only (`staged`);
    3. verify: `rawHash` and the file list including case (`E-SKILL-VERIFY`);
    4. rename staging to the target (`committed`);
    5. copy the source into the run backup and verify it (`backed-up`);
    6. rename the source into trash (`source-trashed`). If that fails (a locked file), remove the target, mark the
       journal `rolled-back` and fail with `E-SKILL-SOURCE-BUSY`. Never delete file by file inside a live skill
       folder;
    7. delete the trash (`done`). The read-only attribute is cleared only inside trash, after verification.

**Settings edits**

13. Strip and remember a UTF-8 BOM; parse strict JSON (`E-SETTINGS-PARSE` for comments or trailing commas);
    duplicate keys at any depth are `E-SETTINGS-DUPLICATE-KEY`. Refuse with `E-SETTINGS-ROUNDTRIP` unless both hold:
    re-serialising the parsed original, minified, equals the original with whitespace outside strings removed; and
    the result differs only in `skillOverrides.<name>`. Write with the detected indent, EOL, BOM and final newline,
    via temp file + rename after a byte backup into the run. Re-hash the file immediately before the rename; if it
    changed, retry up to 3 times, then `E-SETTINGS-BUSY`. Print `I-SETTINGS-RELOAD`. The previous bytes of a refused
    file are untouched.
14. `disable` records the previous value (or its absence) in `<state>/skills/overrides.json`, keyed by the settings
    file's real path and the name. `enable` restores that value only while the current value is still the one
    rulecast wrote; otherwise it changes nothing and warns `W-OVERRIDE-CHANGED`. Without a record, `enable` removes
    an `off` value and leaves any other value alone (`W-OVERRIDE-CHANGED`). Disabling a skill already `off` writes
    nothing.
15. `settings.local.json` and `.claude/` are created only in known repos. A tracked `settings.local.json` is refused
    like rule 6.

**Restore and output**

16. `restore <run-id>` puts back that run's backups through staging; it never overwrites (`E-SKILL-EXISTS`) and
    re-checks preconditions like any plan. `enable` from the archive is the same operation.
17. A failed apply leaves the journal in its last state; the next write command converges it (rule 11, §17.9).
18. Human output strips C0/C1 controls, bidi and zero-width characters from every string read from disk
    (`sanitizeText()` in `src/skills/text.ts`); `--json` escapes them as JSON does.

### 17.11 Usage report (experimental)

`skills usage` is labelled experimental: `I-USAGE-EXPERIMENTAL` on every run, `"experimental": true` in JSON.

- **Sources**: `<claudeHome>/projects/*/*.jsonl` and `<claudeHome>/projects/*/<session>/subagents/*.jsonl`;
  set-aside copies (`*.orphaned-*.jsonl`, `*.jsonl.superseded-*`) and symlinks are skipped. Events: a `tool_use` with
  `name:"Skill"` gives `input.skill` (`via:"tool"`); `<command-name>` in user text, never inside a `tool_result`, gives `via:"slash"`. The window is
  limited by Claude Code's `cleanupPeriodDays` (default 30); the report shows the oldest event it saw.
- **Format instability**: the format is undocumented. The parser recognises known line shapes only, never throws,
  and counts skipped lines; over 20% skipped gives `W-USAGE-FORMAT`. The ratio is skipped lines over all non-blank
  lines read (`linesSkipped / linesRead`, blank lines count in neither), and it is not evaluated when no line was
  read. The report is still printed (a partial one, never a wrong one). A line over 1 MiB counts as a read line and as
  skipped. A file that cannot be opened or read is skipped entirely and counted in neither `filesRead` nor the line
  counts. Parsing is fixture-driven and local to `usage.ts`.
- **Diagnostics channel**: `I-USAGE-EXPERIMENTAL` and `W-USAGE-FORMAT` go to stderr only; the `--json` document carries
  `experimental: true` and the counts, no diagnostics list. Exit stays 0.
- **Known limit**: a resumed session that Claude Code copied into a new transcript file is counted twice (once per
  file); rulecast does not deduplicate across files.
- **Privacy by construction**: `parseTranscriptLine` returns only `UsageEvent` (`at`, `session` = 12 hex of sha256
  of the session id, `project` = basename of the line's `cwd`, `skill`, `via`); no other field leaves it. Lines are
  read with a bounded splitter: a line over 1 MiB is discarded without being buffered; the last partial line of a
  file is ignored. Errors name file and line number, never content. A skill name is reported only when it matches
  the inventory (fold key); anything else is counted in `unknown`. `usage.ts` and `transcripts.ts` import neither
  `node:net`, `node:http` nor `node:https` (purity test).
- **Time**: a date-only `--since` is local midnight; `Nd` is N×24 h back; files with mtime before `--since` are
  skipped; JSON times are ISO UTC.
- **`--cache`** stores, in `<cacheDir>/skills/usage-cache.json`, only aggregated counts keyed by a hash of the file path
  with its size and mtime (any change invalidates the file's entry); the cache is valid only for the same inventory
  names and `--since`; never names of unknown skills, text or raw ids. Its
  format is internal.
- `unused` lists inventory names with no event in the window.

### 17.12 Local UI (experimental)

**Server**

1. `node:http`, bound to `127.0.0.1` only with `listen({exclusive: true})`; there is no `--host`. A busy `--port`
   fails with `E-UI-PORT` and never falls back. Default port 0 (random).
2. Every request whose `Host` is not exactly `127.0.0.1:<port>` gets 421 before routing (also `localhost`,
   `[::1]` and a missing Host).
3. Non-GET requests need `Origin` equal to `http://127.0.0.1:<port>` (`null` or missing: 403). Any request with
   `Sec-Fetch-Site` `cross-site` or `same-site` is refused (403). `OPTIONS` is 405; no CORS header is ever sent. A GET
   that carries an `Origin` must carry this one (else 403). A GET without `Origin` is allowed, static files and
   `GET /api/*` alike: browsers send no `Origin` on a same-origin GET, so the page's own reads would fail otherwise.
   This is safe because an API GET still needs the session token, which travels only in a custom header; a page on
   another origin cannot set that header without a CORS preflight, and the preflight (`OPTIONS`) is 405 with no CORS
   header; a browser marks such requests `Sec-Fetch-Site: cross-site` (403); and DNS rebinding fails on the `Host`
   allow-list (rule 2). API requests with a body need `Content-Type: application/json` (415); bodies are capped at
   64 KiB (413).
4. Writes are queued and applied one at a time. Connection limits: at most 32 open connections
   (`server.maxConnections`), headers within 10 s, the whole request within 30 s. A request refused before its body was read (413, 415, 401, ...) is answered with `Connection: close`;
   once the answer is sent the rest of the body is discarded for at most 1 s / 1 MiB and the connection is destroyed.

**Session bootstrap**

5. The printed URL is `http://127.0.0.1:<port>/#<code>`, `<code>` a 128-bit hex bootstrap code, valid once for
   120 s. The page sends it to `POST /api/session` and receives a 256-bit session token, kept in memory only; the
   page then removes the fragment with `history.replaceState`. A second exchange is refused; one session per run.
   A used or expired code is 403 `E-UI-SESSION`; a wrong code is 401 `E-UI-AUTH`. The terminal (stderr) shows
   `session established` when the code is exchanged, and a warning when a second exchange is refused, so a session
   taken by another local process is noticed.
6. The token travels only in the `X-Rulecast-Token` header (never `Authorization`, a cookie or the query string),
   compared with `timingSafeEqual`; missing or wrong is 401.
7. The browser is opened only with `--open`: the URL must match `^http://127\.0\.0\.1:\d+/#[0-9a-f]+$` and is passed
   to `spawn(argv, {shell: false})`: `rundll32 url.dll,FileProtocolHandler <url>` (Windows), `open <url>` (macOS),
   `xdg-open <url>` (Linux). If the launch fails, the printed URL is the fallback. Residual risk, accepted: with
   `--open` the code is in the launcher's argv for a moment, and on a multi-user Linux host other local users can
   read argv (`/proc`, `ps`) and race the browser for the code. The single-use code and the stderr lines of rule 5
   make that visible; on shared hosts, leave `--open` off and paste the URL.
8. `GET /api/skills/<id>/skill-md` opens `<dir>/SKILL.md` without following links (checked with `lstat` first) and
   then compares the opened handle (`fstat`) with that `lstat`: it must be a regular file with the same device and
   inode (on Windows, where the inode can be 0, the same size and mtime); a mismatch (the file was swapped between
   the two calls) is refused like a link.

**Routes.** No parameter is a filesystem path: skills are addressed by entry ids and repos by `RepoRef.id` from this
run's inventory; an unknown id is 404. Bodies are the same `OkDoc`/`ErrDoc` the CLI prints. `repo` defaults to the
`--cwd` the UI was started in.

| Method and path | Body / result |
|---|---|
| `POST /api/session` `{code}` | `{token}` (no token required) |
| `GET /api/repos` | known repos with ids |
| `GET /api/inventory?repo=<id>` | `ListDoc` of the entries visible in that repo, shadowed copies included, and of the diagnostics no other repo owns |
| `GET /api/skills/<id>?repo=<id>` | `ShowDoc` |
| `GET /api/skills/<id>/skill-md` | `SKILL.md` text, truncated to 256 KiB; `text/plain; charset=utf-8`, not an envelope |
| `GET /api/doctor?repo=<id>` | doctor document over the same entries and diagnostics |
| `GET /api/cost?repo=<id>&context=<n>` | cost document |
| `GET /api/usage?since=<date\|Nd>` | usage document; uses the usage cache like `rulecast skills usage`, so it writes under the cache dir |
| `GET /api/runs` | `RunsDoc` |
| `POST /api/plan` `{action, entry?, runId?, to?, in?, via?, replace?, allowTracked?}` | `WriteDoc` (dryRun true); `to` is `{scope:"personal"}` or `{scope:"project", repo:<id>}`; `in` (disable, enable) is optional and defaults like the CLI: `project` for a project entry, else `personal` |
| `POST /api/apply` `{planId, fingerprint}` | `WriteDoc` |
| `POST /api/shutdown` | `{}` |

**Plan and confirm.** The page shows the plan; the user confirms; apply follows. Every plan (restore included) goes
through the same `checkPlan` as the CLI before it is stored and shown: preconditions, `E-SKILL-CWD` (the start
folder and the server process's cwd), git tracking (`E-SKILL-TRACKED`, or `W-SKILL-TRACKED` with `allowTracked`),
target manifests and the real settings files (current values, `overrides.json` records, `W-OVERRIDE-CHANGED`).
`POST /api/plan` stores and returns a blocked plan with 200 so the page can show why; applying it is 422 with the
code of its first error (`E-SKILL-BLOCKED` when it has none). A checked plan without steps (nothing to change)
applies as a no-op: 200, nothing written, no run. Plans are held in memory, bound to the session, single use, valid
5 minutes, at most 20 (a 21st drops the oldest). Apply removes the plan from the map, requires the matching
fingerprint and re-checks preconditions under the lock (§17.10 rule 11): stale is 409 `E-SKILL-PLAN-STALE`,
unknown, expired or foreign-session plan id is 404. No background writes, no file watching that writes. After an
apply the page reloads the skill (or the runs list) and keeps the result line (backup run id) visible.

**Headers on every response**: `Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self';
img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
`X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, `Referrer-Policy: no-referrer`,
`Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin`. The page renders every string
from disk with `textContent` only: no Markdown rendering, no `innerHTML`, no inline style or handler. Wide tables
scroll inside their own box and long paths wrap, so the page never scrolls sideways (down to phone width). The
Change form shows only the fields the chosen action uses (move/copy: to, replace; disable: in, via; enable: in;
"allow git-tracked files" for all).

**Never served**: transcript text, the contents of settings files, any file content other than `SKILL.md`
(truncated). A comparison between copies diffs `SKILL.md` text in the page; other files show path and hash only.

**Lifetime**: idle stop after 30 minutes without an authenticated API request (the page does not poll), hard stop
after 8 hours, and on Ctrl+C or `/api/shutdown`. On exit the session and all plans are invalid.

**Static files**: source in `src/ui/static/` (`index.html`, `app.js`, `style.css`, plain JS, no dependency).
`scripts/copy-static.mjs` copies them to `dist/ui/static/` as the last build step (`clean && tsc && node
scripts/copy-static.mjs`); `package.json` `files` already includes `dist`. At start the server loads exactly those
three files, located with `new URL("./static/", import.meta.url)`, into an in-memory map served at `/`, `/app.js`
and `/style.css`; any other path is 404 and no path is ever joined from the URL.

### 17.13 Module layout, ownership and parallel build

C = the contract commit (before any phase). After it, only the owner edits a file.

| Path | Owner | Notes |
|---|---|---|
| `src/skills/model.ts` | C | types (§17.4), frozen |
| `src/skills/env.ts`, `paths.ts`, `hash.ts`, `text.ts`, `errors.ts`, `envelope.ts` | C | implemented: seams and test guard, ids and path conversion, both tree hashes, `sanitizeText`, `SkillsError`/`notImplemented`, `okDoc`/`errDoc` |
| `src/engine/runid.ts`, `src/config/locate.ts`, `src/engine/lock.ts` | C | moved `runId` and `findConsumerFile`; lock refresh |
| `src/cli/options.ts`, `help.ts`, `main.ts`, `run-context.ts`, `src/engine/sync.ts` | C | final option tables; import moves only |
| `src/cli/skills/index.ts` | C | `runSkills` dispatch |
| `scripts/copy-static.mjs`, `package.json` | C | build step only, no version change |
| `test/helpers/skills.ts` | C | `tmpSkillsEnv`, `makeClaudeHome`, `makeSkillTree`, `makeEntry`, `makeInventory`, `runSkillsCli`, `INTEGRATED`, `itest` |
| `test/skills/contract.test.ts`, `purity.test.ts`, `test/cli.test.ts`, `test/readme.test.ts` | C | |
| `src/skills/scan.ts`, `repos.ts`, `managed.ts`, `plugins.ts`, `discover.ts`, `settings.ts` | S9 | I/O |
| `src/skills/resolve.ts`, `doctor.ts`, `cost.ts`, `views.ts` | S9 | pure |
| `src/cli/skills/context.ts`, `list.ts`, `show.ts`, `doctor.ts`, `cost.ts` | S9 | `context.ts` is a C stub |
| `src/skills/plan.ts` | S10 | pure |
| `src/skills/apply.ts`, `journal.ts`, `settings-write.ts` | S10 | I/O (`editSettingsText` pure) |
| `src/cli/skills/move.ts`, `copy.ts`, `disable.ts`, `enable.ts`, `restore.ts`, `write-common.ts` | S10 | |
| `src/skills/usage.ts` (pure), `transcripts.ts` (I/O), `src/cli/skills/usage.ts` | S11 | |
| `src/ui/api.ts`, `server.ts`, `launch.ts`, `src/ui/static/*`, `src/cli/ui.ts` | S12 | |
| `test/skills/{discover,resolve,doctor,cost,cli-read}.test.ts` | S9 | |
| `test/skills/{plan,apply,settings-write,cli-write}.test.ts` | S10 | |
| `test/skills/usage.test.ts`, `test/fixtures/transcripts/` | S11 | |
| `test/ui/{api,server,launch}.test.ts` | S12 | |

Signatures are those of the contract stubs; a stub keeps its final signature and throws `notImplemented()`.

**Purity test** (C): `node:os` only in `src/skills/env.ts`; `resolve`, `doctor`, `cost`, `views`, `plan`, `usage` and
`src/ui/api.ts` import neither `node:fs` nor `node:http`; `usage.ts` and `transcripts.ts` import no `node:net`,
`node:http`, `node:https`. **Contract test** (C): every subcommand parses and appears in help (it does not assert
exit 2, so replacing stubs does not break it).

**Parallel-build rules**

1. Phases never edit contract-owned files, `README.md`, `CHANGELOG.md` or `docs/design.md`; the orchestrator folds
   phase notes into them after integration.
2. S10, S11 and S12 unit-test against `makeInventory`, never against S9's `discover`. Anything that needs another
   phase's real code (end-to-end CLI, UI over real discovery) uses `itest`, which skips unless `INTEGRATED` is true
   or `RULECAST_SKILLS_IT=1`.
3. Tests never read the real `~/.claude`; `tmpSkillsEnv()` sets every seam and `RULECAST_TEST_GUARD`.
4. Integration order C, S9, S10, S11, S12, each rebased on the previous merge; after each merge `npm run typecheck &&
   npm test`, and `git diff --name-only <contract>..<phase>` must stay inside that phase's rows. After the last merge
   the orchestrator sets `INTEGRATED = true` and fixes `itest` failures.
5. Nobody but the owner bumps `package.json`'s version, tags or publishes. No new runtime dependency.

### 17.14 Required tests

IDs are stable; 01–30 keep their phase ranges, 31+ are the safety additions. All on fictional homes and repos
(`acme-web`, `todo-api`) in temp dirs, on Windows, macOS and Linux.

| ID | Owner | Scenario |
|---|---|---|
| T-SKL-01 | S9 | each scope discovered; plugins via `installPath` (two versions on disk, only the active one listed), `@skills-dir`, `synced`, `enabled` from `enabledPlugins` and `defaultEnabled`; managed via the seam |
| T-SKL-02 | S9 | nested namespacing `apps/web:deploy`; walk from `--cwd` to the toplevel |
| T-SKL-03 | S9 | precedence managed > personal > project; command shadowed by skill |
| T-SKL-04 | S9 | `managedBy` from stealth and commit manifests; `modified` |
| T-SKL-05 | S9 | frontmatter not on line 1, bad YAML, unclosed within 64 KiB: listed with `W-SKILL-FRONTMATTER` |
| T-SKL-06 | S9 | case clash, reserved names (`synced` not writable, `.trash` skipped, `anthropic-skills` warned), name characters |
| T-SKL-07 | S9 | walk: depth, entry and time limits (`W-SCAN-TRUNCATED`), link loop via dev+ino, links leaving the root not followed, symlinked skill folder followed once with `linkedTo`, `I-SKILL-UNREADABLE` |
| T-SKL-08 | S9 | `SKILL.md` limits: 256 KiB, invalid UTF-8 and UTF-16 BOM give `W-SKILL-ENCODING`; `hash` CRLF-insensitive, `rawHash` not |
| T-SKL-09 | S9 | cost: env budget, settings fraction and cap, defaults; capped entries; `W-SKILL-BUDGET` |
| T-SKL-10 | S9 | CLI read commands: `--json` documents, exit codes, `E-SKILL-NOT-FOUND`, `E-SKILL-AMBIGUOUS`; ESC/OSC and bidi in a description stripped in human output |
| T-SKL-11 | S10 | move personal ↔ project: journal `done`, backup present, source gone |
| T-SKL-12 | S10 | copy keeps raw bytes (CRLF file) and executable bit; tampered staging gives `E-SKILL-VERIFY` |
| T-SKL-13 | S10 | disable/enable by override in both files; `name-only` restored; user edit in between kept with `W-OVERRIDE-CHANGED`; `W-SKILL-OVERRIDE-NAME-WIDE` |
| T-SKL-14 | S10 | disable `--via archive` and enable from the archive |
| T-SKL-15 | S10 | `restore` list and run; never overwrites; `E-RESTORE-UNKNOWN-RUN` |
| T-SKL-16 | S10 | refusals: `E-SKILL-EXISTS` (fold key, frontmatter name, manifest name), `E-SKILL-MANAGED`, `E-SKILL-READONLY`, `E-SKILL-RESERVED-NAME`, `E-SKILL-OVERRIDE-UNSUPPORTED` |
| T-SKL-17 | S10 | settings: comments, duplicate keys, big ints refused byte-identical; CRLF + BOM + 4-space file changes in one key only |
| T-SKL-18 | S10 | crash injected after each journal state: next run converges to one copy plus a backup, no `.rulecast-tmp-*` left in `skills/` |
| T-SKL-19 | S10 | `--dry-run` writes nothing (snapshot of home, repo and state) |
| T-SKL-20 | S10 | source changed between plan and apply: `E-SKILL-PLAN-STALE` |
| T-SKL-21 | S11 | known shapes: `Skill` tool_use, `<command-name>`, subagent files; set-aside copies skipped |
| T-SKL-22 | S11 | unknown lines skipped and counted; over 20% gives `W-USAGE-FORMAT` |
| T-SKL-23 | S11 | empty window; `--since` date (local midnight) and `Nd`; mtime skip; partial last line ignored |
| T-SKL-24 | S11 | privacy canary in every text field: absent from stdout, stderr, `--json`, cache, errors and UI responses; names not in the inventory counted as `unknown` |
| T-SKL-25 | S11 | a 50 MB line is discarded without raising memory above a fixed bound |
| T-SKL-26 | S12 | `Host` `evil.test`, `localhost`, `[::1]`, missing: 421 |
| T-SKL-27 | S12 | `Origin` null, missing, foreign: 403; `Sec-Fetch-Site` cross-site: 403; `OPTIONS` 405 without CORS headers; `text/plain` 415; body over 64 KiB 413 |
| T-SKL-28 | S12 | bootstrap code single use and 120 s; token only in `X-Rulecast-Token`; cookie or query token refused |
| T-SKL-29 | S12 | plans: reused, expired, other session, 21st plan; stale gives 409 |
| T-SKL-30 | S12 | idle stop not reset without requests; hard stop; session invalid after exit |
| T-SKL-31 | S10 | symlinked skill folder and a junction inside: `E-SKILL-LINK`; disable by override still works |
| T-SKL-32 | S10 | source file held open (Windows): `E-SKILL-SOURCE-BUSY`, target rolled back |
| T-SKL-33 | S10 | tracked source and tracked `settings.local.json`: `E-SKILL-TRACKED`; `--allow-tracked` gives `W-SKILL-TRACKED` |
| T-SKL-34 | S10 | `E-SKILL-CWD`; `E-SKILL-LONG-PATH` (win32); `E-SKILL-TOO-LARGE` |
| T-SKL-35 | S10 | `--replace` replaces whole folder with full backup; refused on a non-writable folder |
| T-SKL-36 | S10 | `W-SKILL-OVERRIDE-MASKED`; `E-SETTINGS-BUSY` after 3 changing re-hashes; `W-SKILL-PROMOTE-SHADOWS` |
| T-SKL-37 | S12 | launcher argv equals the expected array, `shell` false, URL regex enforced; no launch without `--open` |
| T-SKL-38 | S12 | API fuzz: `../`, absolute, drive-letter and UNC values in every parameter give 400/404; fixture untouched |
| T-SKL-39 | S12 | `<img onerror>` description is literal text in the DOM; full header set on every route |
| T-SKL-40 | S12 | never served: settings content, transcripts, non-`SKILL.md` content; `SKILL.md` truncated at 256 KiB; busy port gives `E-UI-PORT` |
| T-SKL-41 | C | purity and contract tests (§17.13); `sanitizeText` table; `RULECAST_TEST_GUARD` throws outside tmp |
| T-SKL-42 | C | lock refresh: a live holder older than `staleMs` is not taken over; `sync` lock behaviour unchanged |

### 17.15 Phases

| Phase | Builds | Release |
|---|---|---|
| C | contract commit: §17.4 types, helpers, option tables, stubs, test helpers, build step | – |
| S9 | discovery, resolve, `skills list` / `show` / `doctor` / `cost`, `--json` | 1.1.0 |
| S10 | `move`, `copy`, `disable`, `enable`, `restore`, journal, settings edits | 1.2.0 |
| S11 | `skills usage` (experimental) | 1.3.0 |
| S12 | `rulecast ui` (experimental) | 1.4.0 |

Phases are built in parallel against the contract; the owner cuts each release after integration, in order.
`skills usage` and `ui` stay labelled experimental (stderr note in human mode, `experimental: true` in JSON) until a
later release removes the label.

### 17.16 Later (deferred, no flags now)

`--allow-long-paths`; `--force-size`; `skills backups prune --older-than <d>` and a warning over 500 MB of backups;
`--absolute-paths` with `~/`-relative paths by default in `--json` and the UI; `W-SETTINGS-LOCAL-VISIBLE` (needs the
git-ignore question settled); incremental usage cache (byte offsets, parser version); evaluating `Skill(...)`
permission rules in resolve; reading `SLASH_COMMAND_TOOL_CHAR_BUDGET` from settings `env` blocks; `--add-dir`
modelling; per-project attribution of plugin install records; Codex `.agents/skills` as a second scanner; rules and
agents in the UI.

### 17.17 Open questions

Only what is genuinely unverified; each needs a live test with an installed Claude Code before a phase relies on it.

1. Does `skillOverrides` merge per key across settings files (S10, `effectiveOverride`; until then
   `W-SKILL-OVERRIDE-MASKED` is reported conservatively)?
2. Does one name entry hide same-named skills in both personal and project scope (S10)?
3. Does Claude Code git-ignore `.claude/settings.local.json` on its own (S10; decides `W-SETTINGS-LOCAL-VISIBLE`)?
4. Managed skills path `<managed dir>/.claude/skills/` is inferred from the skills page only (S9).
5. The transcript format is undocumented; the shapes in §17.11 come from one machine (versions 2.1.260 to 2.1.345)
   (S11).
6. Namespacing and precedence of `.claude/skills` dirs between `--cwd` and the repo root, and of commands in
   subfolders (S9; §17.5 step 2 is inferred).
7. Which file `CLAUDE_CODE_PLUGIN_CACHE_DIR` relocates, and how project-scoped install records map to projects (S9).

### 17.18 Differences from §§1–16

Deliberate deviations of the skills commands from the conventions above; everything else follows §§1–16.

- **Absolute paths.** `skills` JSON documents (and the UI) carry absolute POSIX-style paths, where §2 uses paths
  relative to the repo root (§17.4: an inventory spans the home dir, so there is no single root).
- **Envelope.** `skills` and `ui` documents use `{schema, ok, command, data|error}` (§17.7), not the flat shapes of §11
  (`sync`, `check`, `init`, `import`). A usage error under `--json` is an error envelope as well.
- **`skills doctor` exits 1** on an error finding (and on a warning with `--strict`). §11 reserves 1 for `check`
  drift; no other skills command exits 1 (§17.6).
- **Backups live in `<state>`**, i.e. `<state>/skills/runs/<run-id>/backup/` (§17.9), not in `<git-dir>/rulecast/backup/`
  as §5 and §11.1 do: skills span repos and the home dir, and nothing of the state lives in a repo.
- **`--dry-run`** on the skills write commands is their own option (§17.6); like §11 it writes nothing, and a blocked
  plan still exits 2.

---

## 18. Transcript reports: `audit` and `repeats` (S13, experimental)

Status: **decided 2026-12-26**, unreleased. Skills and rules only help when their owner sees what goes wrong. Two gaps
motivated this section: an instruction typed again and again for months before it became a rule, and a bad setting that
ran for days because nothing showed its effect. Both are visible in the local Claude Code transcripts.

- `rulecast audit` answers "how did my sessions go, and is it better or worse than before?"
- `rulecast repeats` answers "what do I keep typing that should be a rule, a hook or a skill?"

Additive: two new top-level commands; no existing command, flag, exit code or `--json` field changes (§11). Both follow
§17.11: experimental label on every run, `I-USAGE-EXPERIMENTAL` and `W-USAGE-FORMAT` on stderr only, no network, nothing
written to disk, exit 0 (2 on a usage or run error). `--json` uses the envelope of §17.7 with `command: "audit"` or
`"repeats"` and `experimental: true`; the documents are not frozen while the label stands.

### 18.1 One reader

`src/skills/transcripts.ts` stays the only code that opens transcripts. `readTranscripts(env, {since}, visitor)` lists
the files, skips those with an mtime before the window, reads bounded lines (1 MiB cap, last partial line ignored),
counts files, lines and skipped lines, and hands every line to a visitor. `skills usage`, `audit` and `repeats` are
three visitors. The reader also covers `<session>/subagents/**/*.jsonl` (subagents started by a workflow sit one or two
folders deeper); this makes `skills usage` counts more complete.

A visitor returns `"skip"` for a line it does not understand and never throws. Unknown line types, missing fields and
fields of a wrong type are ignored field by field.

**Copied history.** A forked or resumed session starts with a copy of its parent's lines, which keep their `uuid` and
`sessionId`. Both reports count a `uuid` once and attribute a line to its own `sessionId`, else to the file's session.

### 18.2 The window

| Option | Meaning |
|---|---|
| `--since <YYYY-MM-DD\|Nd>` | start, as in §17.11 (a date is local midnight). Default `30d` for `audit`, everything for `repeats` |
| `--until <YYYY-MM-DD\|Nd>` | end, exclusive; a date means the end of that local day. Default and upper bound: now |

`--since` not before `--until` is `E-USAGE`. `audit` compares the window with the **previous period of the same length**,
which ends where the window starts. Claude Code deletes transcripts after `cleanupPeriodDays` (default 30), so the
previous period is often incomplete: the report prints the oldest line it saw, says so when that lies inside the previous
period, and reports `previous: null` when the period holds nothing.

### 18.3 `rulecast audit`

| Part | Definition |
|---|---|
| sessions | main transcripts with an assistant message or a typed prompt in the period; `interactive` = at least one typed prompt |
| context at start | input + cache read + cache write tokens of the session's first assistant message, counted in the period that holds that message. A fork starts with its parent's context, so it has no start value |
| context at peak | the largest such sum in the period (main transcript only) |
| compactions | `compact_boundary` lines, automatic and manual, by month (UTC) and by size before compaction rounded to 50k tokens |
| cost | Claude Code's own `cost-state` totals (API-equivalent USD, not a bill). A total is cumulative and has no time of its own: each increase counts at the time of the line before it, a fork counts only what it added to its parent. Sessions without a total are counted, not estimated |
| tool errors | `tool_result` with `is_error`, by kind (first matching pattern of a fixed list) and by tool; subagents included |
| unchecked commits | sessions with at least 3 edits of code files that ran `git commit` and no test, lint, type check or build command. AI configuration (`.claude/`) and temp folders are not code. A check run by a hook, an IDE or CI is invisible here |

Distributions are median, p75, p90 and maximum (nearest rank). The human report is a comparison table, then the
compactions, the error kinds, the ten most expensive sessions and the unchecked commits.

**Privacy.** The document holds numbers, fixed labels, tool names, project folder names, session ids and times. Prompt
text, commands, paths, tool output and session titles never leave the collector. A session id is needed to act on a
finding (`claude --resume <id>`).

### 18.4 `rulecast repeats`

Local and deterministic: no model, no network, the same input gives the same output.

1. **Typed text only.** Kept: `user` lines of main transcripts typed by a person. Dropped: subagents, meta and compact
   summary lines, lines whose `origin` is not a person, briefs and messages of other sessions. Cut out of what is left:
   spans Claude Code marks as written by others, injected blocks (`<system-reminder>`, `<pasted_content>`, ...), code
   fences and quoted lines. `audit` counts prompts with the same function.
2. **Clauses.** The text is split at line ends, sentence ends and commas. Questions, very long clauses and code-like
   clauses are dropped.
3. **Terms.** Words are folded (case, diacritics), stripped of common Czech and English endings and mapped through a
   small bilingual lexicon: actions ("write, post, comment", "commit", "test"), style ("briefly", "in Czech"), well-known
   services and stop words. Misspellings map to the nearest lexicon word or frequent word within one edit (insert,
   delete, replace, swap). A negation ("do not", "never", Czech `ne-`, `nic`, `bez`) turns the clause into a prohibition.
4. **Groups.** A clause belongs to every pair of its terms, with its polarity. A style ("briefly") and a prohibited
   commit, push, merge, deploy or delete also count on their own, whatever stands next to them. The pair or single term
   found in most sessions becomes a candidate and takes its clauses; this repeats until none reaches `--min-sessions`
   (default 3). A request needs a style, or an action among its first two terms, so topics and most statements never
   group. "I don't ..." is a statement, not a prohibition.
5. **Suggestion.** A prohibition of an action a hook can block (writing to a service, commit, push, merge, deploy, delete) is a `hook`;
   any other prohibition and every style or "always" instruction is a `rule`; a repeated request is a `skill`.

Each candidate has a representative text, up to three other wordings, the count of prompts and sessions and the first
and last date. Texts are the user's own words: they are printed, never stored, and anything that looks like a
credential is replaced by `[redacted]` first. The suggestion is a hint; rulecast writes no rule by itself.

### 18.5 Encoding of instruction files (`skills doctor`)

An `AGENTS.md` or rule file saved as UTF-16 or holding NUL bytes is loaded as noise or not at all, silently. `skills
doctor` therefore checks, for every known repo and the personal scope, `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`,
`.claude/CLAUDE.md`, `.claude/rules/**/*.md`, `.cursor/rules/**/*.mdc`, `.github/copilot-instructions.md` and
`.github/instructions/**/*.md`. A UTF-16 byte order mark, a NUL byte or invalid UTF-8 is `W-FILE-ENCODING` (warning).
The personal scope is `~/.claude/CLAUDE.md` and `~/.claude/rules/**/*.md`; `--scope` applies. Only the encoding is looked
at, never the content; links are not followed; the walk limits of §17.3 apply; a file over 1 MiB is judged by its first
MiB. Like the listing budget, this is a check of the command and not of the UI page. Hooks and MCP configuration are not
checked (roadmap).

### 18.6 Modules and tests

| Path | Notes |
|---|---|
| `src/skills/transcripts.ts` | the reader (18.1), I/O |
| `src/insights/line.ts`, `window.ts`, `audit.ts`, `repeats.ts`, `lexicon.ts`, `redact.ts` | pure (purity test) |
| `src/skills/instruction-files.ts` | 18.5, I/O |
| `src/cli/audit.ts`, `src/cli/repeats.ts` | commands |

Tests use synthetic transcripts only: copied history, period boundaries, cost increases, broken lines, a privacy canary
(as T-SKL-24), Czech and English variants with typos that must form one candidate, unrelated prompts that must not, and
injected text that must never appear.
