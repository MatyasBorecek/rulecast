# Writing an adapter

An adapter turns the in-memory source model into the files one AI tool wants. It is a **pure function**: it
never touches the file system, the clock or the environment. Everything that needs I/O (ownership, hashing,
writing, pruning, `.git/info/exclude`, the manifest) belongs to the engine. The contract is frozen in
`docs/design.md` §8.1; this page is the practical guide. The reference implementations are
`src/adapters/claude.ts` and `src/adapters/cursor.ts`; `agentsmd.ts` and `copilot.ts` are worked examples of the
`block` class and of capability mapping (see the end of this page).

## The interface

```ts
import type { Adapter } from "rulecast";   // src/adapter.ts

const myAdapter: Adapter = {
  id: "mytool",                 // lowercase id used in `adapters: [...]` and `targets` filters
  capabilities: { rules: true }, // informational; read by docs and diagnostics, not by the engine
  plan(model, options) {
    return { files: [/* PlannedFile */], diagnostics: [/* Diagnostic */] };
  },
};
```

`model` is a `SourceModel` (`src/source/model.ts`): `rules`, `skills`, `agents`, `docs`, `seeds`, `config`.
`options` is an `AdapterOptions`:

| Field | Meaning |
|---|---|
| `namespace` | folder/prefix owned by rulecast (default `rulecast`) |
| `enabledAdapters` | all adapters enabled for this repo (lets the Claude seed `@AGENTS.md`-import only when `agentsmd` is on) |
| `skillPrefix` | prefix for skill folders (Claude only today) |
| `mode` | `stealth` or `commit` |
| `onUnsupported` | `warn` (default), `error` or `silent` |
| `options` | the raw `adapters.<id>` object from the config (adapter-specific knobs such as `requestable: "skip"`) |

Each `PlannedFile` has a POSIX repo-relative `path`, `content` (string = written as LF, `Uint8Array` = written
untouched), `ownership` (`managed` | `seed` | `block`), `origin` (the source file it came from)
and `excludeFromGit` (a hint).

## Rules every adapter must follow

1. **Pure and deterministic.** Same model and options in, same output out. Return files sorted by `path`
   (`sortFiles` in `src/adapters/common.ts`).
2. **Honour `targets`.** Skip anything whose `targets` filter excludes your id (`targeted(targets, id)`).
3. **Own a namespace.** Managed paths live under a folder or prefix derived from `options.namespace`, so the engine
   can prune safely and never collides with user files. Where the tool's loader is flat (Claude skills, Cursor
   rules) use the manifest-owned path or a filename prefix.
4. **Put the marker after the frontmatter.** `ruleText(frontmatter, body)` writes the stable line
   `<!-- managed by rulecast; edit the source, not this file -->` below the frontmatter, never above it (a marker
   above would break frontmatter parsing).
5. **Never invent frontmatter.** Emit only what the target documents. Per-adapter passthrough (`claude: {...}`,
   `cursor: {...}`) is merged by `mergePassthrough`; a key that collides with a derived one is dropped with
   `W-RULE-PASSTHROUGH-IGNORED`.
6. **Degrade explicitly.** When the tool lacks a feature, call `unsupported(...)`: it respects `onUnsupported`
   (`warn` adds a warning diagnostic, `silent` adds none, `error` adds an error diagnostic and the adapter returns
   no files). Never fail silently and never half-write a feature.
7. **Seeds are seed-once.** Use `ownership: "seed"` for files the repo owns after creation (`CLAUDE.md`). The
   engine creates them only when missing, tracks them until the user edits or deletes them, and never recreates a
   deleted one (tombstone, design §5).
8. **Docs go through `planDocs(model)`.** Every adapter may emit `.rulecast/docs/**`; the engine collapses
   identical duplicates across adapters. Different bytes at the same path are `E-PLAN-DUPLICATE`.
9. **Layout is data.** Keep paths, extensions and capability flags in a `*_LAYOUT` constant (see `CLAUDE_LAYOUT`,
   `CURSOR_LAYOUT`) so a wrong assumption about the tool is a one-line change plus a golden-file update.
10. **Diagnostics** carry a stable `code` (`W-…` warning, `E-…` error, `I-…` info), the adapter id, the source
    `origin` and, where useful, a `hint`.

## Helpers (`src/adapters/common.ts`)

`MANAGED_MARKER`, `targeted`, `emitFrontmatter` (hand-written, stable key order, JSON-quoted scalars),
`mergePassthrough`, `ruleText`, `unsupported`, `planDocs`, `sortFiles`, `skillFolder`.

Rule kinds come from `ruleKind(meta)` (`always` | `scoped` | `requestable` | `manual`); see design §4 and §6.3 for
how each tool maps them.

## Registering an adapter

Add it to `DEFAULT_ADAPTERS` in `src/adapters/index.ts`. `createDefaultRegistry()` builds the registry the CLI
uses. Tests inject their own registry through `CliIo.registry` (`test/helpers/engine.ts` has a fake one).

## Testing an adapter

- **Golden trees**: `test/golden/<adapter>/<case>/expected/…` plus `diagnostics.json`, compared by
  `expectGoldenTree` / `expectGoldenJson`. Regenerate with `UPDATE_GOLDEN=1 npm test` and **review the diff**.
- Cover: every rule kind, skills with nested and binary files, agents, seeds, docs, passthrough (including a
  collision), `onUnsupported` `warn` / `silent` / `error`, the `targets` filter, purity (two runs deepEqual).
- An end-to-end `sync` through the real registry in a temp git repo (`test/e2e.test.ts`) proves the layout lands,
  `git status` stays clean and a second run is a no-op.

## Adding a new adapter: checklist

1. Verify the target layout from the tool's official documentation; record each fact as confirmed or unverified in
   design §6.1. Do not follow redirects to hosts other than the tool's own.
2. Add a `<ID>_LAYOUT` constant and `plan()` in `src/adapters/<id>.ts`.
3. Add the id to `KNOWN_ADAPTER_IDS` (`src/source/model.ts`) if it is new.
4. Register it, add golden tests, update design §6.2/§6.3 and the changelog.

## Worked examples (S6)

### AGENTS.md: one shared file, three ownership choices

`src/adapters/agentsmd.ts` folds every `always`, `scoped` and `requestable` rule into one document, because AGENTS.md has
no rule files and no scoping. What the tool cannot express is degraded, not dropped silently: a scoped rule gets an
`Applies to:` line (`I-RULE-DEGRADED`), a requestable one is included under its description (`W-RULE-DEGRADED`), a
`manual` rule, skills and agents are skipped with a warning. The ownership class is the adapter's decision:

- default `seed`: the file is created once and then the repo's;
- `adapters.agentsmd.mode: "block"` in commit mode: `ownership: "block", block: { id: "rulecast" }`. The content is the body
  of the region only. The engine inserts or replaces the region between the markers and never touches other bytes
  (design §5). Return `excludeFromGit: false`: the file is the user's;
- the same option in stealth mode returns a seed and an `I-AGENTSMD-BLOCK-DEGRADED` info (a tracked file must not be
  edited by a mode that promises a clean `git status`).

### Copilot: path-scoped instructions

`src/adapters/copilot.ts` maps one rule to one `.github/instructions/<ns>/<id>.instructions.md`. `applyTo` is the comma
join of the globs (`applyToOf`); `always` and `requestable` rules use `"**"` (requestable with `W-RULE-DEGRADED`, or
dropped with `requestable: "skip"`). Custom agents are off by default: with `agents: true` Claude-format agents are copied
verbatim to `.github/agents/<ns>--<name>.agent.md` with `I-COPILOT-AGENTS-UNVERIFIED`. In stealth mode it adds
`I-STEALTH-INERT`, because Copilot's cloud features read only pushed files.

### Codex: converting a format, sharing a file

`src/adapters/codex.ts` copies skills verbatim to `.agents/skills/<folder>/` (Codex needs `name` in `SKILL.md`, so a
missing one is `W-CODEX-SKILL-NO-NAME`) and converts each Claude-format agent into a `.codex/agents/<ns>--<name>.toml`
file. The conversion is a pure string function: TOML basic strings (`JSON.stringify`, plus DEL escaped and lone
surrogates replaced), the body as a multi-line basic string (`tomlMultiline` escapes `\`, `"""` and control characters). Frontmatter keys with no Codex meaning are dropped
with `I-CODEX-AGENT-FIELDS-DROPPED`.

Codex reads `AGENTS.md`, which the agentsmd adapter also writes. Two adapters planning different bytes for one path is
`E-PLAN-DUPLICATE`, so the AGENTS.md planning lives in an exported `planAgentsMd(model, options, id, …)`: codex calls it
under its own id only when `agentsmd` is not in `enabledAdapters`. Use the same pattern when a new tool reads a file
another adapter already owns.

### Avoiding a clash with another adapter's seed

An adapter cannot see the repo, so it cannot know a hand-written `AGENTS.md` exists. The Claude adapter instead marks its
generated `CLAUDE.md` stub with `unlessExists: ["AGENTS.md"]`; the engine decides at plan time (`skip-shadow`).
Use the same field whenever your seed would hide another file from its tool.
