# rulecast in CI

`rulecast check` builds the same plan as `rulecast sync`, writes nothing, and reports drift between the source and
the repos it targets. Exit codes: `0` clean, `1` drift, `2` error (an error wins over drift).

## What CI can check

In the default **stealth** mode the manifest and the managed files live only on developer machines (state in `.git/`,
files hidden by `.git/info/exclude`), so a fresh CI clone has nothing to compare: every file is reported `missing`.
For a CI gate, cast in **commit** mode (`"mode": "commit"` in `rulecast.config.json`): the managed files and
`.rulecast/manifest.json` are committed, and `check` in a fresh clone reports exactly what changed.

| Kind | Meaning | Fix |
|---|---|---|
| `missing` | a file the source plans is not on disk | `rulecast sync` |
| `modified` | a managed file was edited by hand | move the edit into the source, then `rulecast sync --overwrite-modified` |
| `stale` | the source moved on since the last sync | `rulecast sync` |
| `orphaned` | a file the source no longer plans (`locallyModified: true`: it was also edited) | `rulecast sync` prunes it |
| `collision` | a hand-made file sits at a planned path (informational; exit 1 only with `--strict`) | rename or delete it |
| `diverged` | no manifest, and a file differs from the plan | `rulecast sync` (it will not overwrite; resolve by hand) |

Edited seed files (`CLAUDE.md`, `AGENTS.md` stubs) and user text outside a managed `AGENTS.md` block are never drift.

## GitHub Action

The repository root is a composite action. It uses the repo's own `rulecast` when it is installed
(`node_modules/.bin/rulecast`), otherwise it builds the CLI from the action's checkout, so the action ref pins the
CLI version.

```yaml
# .github/workflows/rules.yml in acme-shop
name: AI rules parity

on:
  pull_request:
  push:
    branches: [main]

permissions:
  contents: read

jobs:
  rulecast:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: MatyasBorecek/rulecast@v0.3.0
        with:
          source: "github:acme/ai-rules#v3.1.0"
          args: "--require-pinned"
```

Inputs (all optional):

| Input | Default | Meaning |
|---|---|---|
| `source` | from `rulecast.config.json` | source spec: path, `git+<url>#<ref>`, `github:org/repo#ref`, `npm:pkg@version` |
| `targets` | config `targets` / `workspace`, else `.` | repos or globs, one per line or separated by spaces |
| `args` | | extra arguments, e.g. `--strict --require-pinned --offline` |
| `node-version` | `22` | Node.js used to run rulecast (20 or later) |

Outputs: `exit-code` and `report` (path of the `--json` report). The step fails on exit 1 or 2 and writes a table of
drift per repo to the job summary. A private git source needs credentials in the runner (for example a
`url.<base>.insteadOf` rule with a token), set up in an earlier step; rulecast strips credentials from its error text.

`--require-pinned` makes a floating spec (a branch, `npm:pkg@^3`) an error, so the check result cannot change
without a commit. Pinned means: a path source, a full commit sha, a tag, or an exact npm version.

## Without the action

```sh
npx rulecast@0.3.0 check --json > rulecast-check.json
```

The JSON shape is fixed (`schema: 1`) and documented in [design.md §11.2](design.md#112-rulecast-check-targets).
