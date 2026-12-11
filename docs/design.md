# rulecast design

Status: **decided in phase S0** (2026-12-11). Later phases implement this; changes to anything marked **[frozen]**
need a note in the changelog because they alter on-disk formats or the public CLI.

Contents: 1 Positioning · 2 Concepts and vocabulary · 3 Source layout · 4 Rule frontmatter · 5 Ownership model ·
6 Targets, namespaces, capabilities · 7 Manifest and git hygiene · 8 Adapter interface · 9 Configuration and
source resolution · 10 Multi-repo mode · 11 CLI surface · 12 Dependencies · 13 Test scenarios · 14 Phase map ·
15 Open questions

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
