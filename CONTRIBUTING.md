# Contributing

Thanks for helping. rulecast is a small TypeScript CLI (Node >= 20, ESM, one runtime dependency).

## Ground rules

- Clean-room: write code and examples from scratch; examples use neutral fictional repos. Do not paste content from
  other projects or from your employer's or clients' repositories.
- English for code, docs and commit messages.
- `docs/design.md` is the spec. If your change contradicts it, update the doc in the same change. Sections marked
  **[frozen]** (on-disk and CLI formats) change only deliberately and need a `CHANGELOG.md` entry.
- Windows is a first-class target: use `node:path`, never hand-built separators.

## Dev setup

```sh
git clone https://github.com/MatyasBorecek/rulecast.git
cd rulecast
npm ci
npm run typecheck
npm test
npm run build      # writes dist/
node dist/cli.js --help
```

## Tests

Tests live in `test/**/*.test.ts` and run with `node:test` through `npm test`. Helpers are in `test/helpers/`.
Every adapter has golden-file tests (`test/golden.test.ts`, fixtures in `test/fixtures/`). Fixture bytes are
compared exactly; `.gitattributes` keeps them out of line-ending conversion.

To update goldens after an intentional output change, regenerate the affected fixture files, then review the diff
line by line: a golden diff is a behaviour change and belongs in the changelog.

Before a pull request: `npm run typecheck && npm test` must pass on your OS. CI runs Linux, Windows and macOS.

## Adding an adapter

Follow [docs/adapters.md](docs/adapters.md): implement the adapter interface, register it, add golden tests, document
the layout and its verification status in `docs/design.md` §6.1 (mark it **unverified** unless you checked the
tool's official docs or an installed copy), and update the README table.

## Pull requests

Small, focused changes. Describe what changed and why, and how you tested it. Do not commit `dist/`.

## Conduct and security

See [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md). Report vulnerabilities privately as described in
[SECURITY.md](SECURITY.md).
