# Releasing (owner checklist)

The release workflow (`.github/workflows/release.yml`) publishes to npm only when a `v*` tag is pushed by hand, or
when it is started manually with the `publish` box ticked. Pull requests never trigger it. Nothing in this repository
publishes automatically.

## Before the first publish (one-time)

- [ ] **IP / legal check.** Confirm you may release this code under MIT: employment contract and any IP-assignment or
      side-project clause, no client material in the repo, no code or examples from other projects (CLAUDE.md
      clean-room rule). `git log` and `examples/` are clean of names from client projects.
- [ ] **npm account.** 2FA enabled (authorization and publishing). The name `rulecast` is free (`npm view rulecast`).
- [ ] **Token.** Create a granular access token limited to publishing `rulecast`, short expiry; store it as a secret of the
      GitHub **environment** `npm` named `NPM_TOKEN` (not a repository secret: those are readable by workflows on any
      branch). A token scoped to one package cannot exist before the first publish, so the first token needs broader
      scope; replace it afterwards (or switch to npm trusted publishing and drop the token).
- [ ] **GitHub.** Branch protection on `main` (require the CI workflow, no force pushes). Create the
      `npm` environment, add yourself as required reviewer and restrict it to tags `v*` (the workflow uses
      `environment: npm`). Enable private vulnerability
      reporting (Settings, Code security) so `SECURITY.md` works.
- [ ] **Cursor layout.** Verify design §15 item 1 with an installed Cursor, or keep the README "unverified" label.
- [ ] **Schema URL.** The `$schema` in `examples/` and docs points at `unpkg.com/rulecast/...`; it resolves only after
      the first publish.
- [ ] **Demo GIF.** Install [vhs](https://github.com/charmbracelet/vhs), run `npm run build && vhs docs/demo.tape`,
      commit `docs/demo.gif`, uncomment the image in the README.

## Each release

1. Update `CHANGELOG.md` (rename "Unreleased" to the version and date) and bump `version` in `package.json`
   (`npm version <x.y.z> --no-git-tag-version`). For the first release, also remove the "release candidate / npm
   release pending" note from the README.
2. `npm ci && npm run typecheck && npm run build && npm test && npm pack --dry-run` locally; check the file list
   (only `dist`, `schema`, `docs`, `CHANGELOG.md`, `README.md`, `LICENSE`, `package.json`).
3. Commit, push to `main`, wait for CI to be green on all OS.
4. Tag the exact commit by hand and push the tag. The workflow refuses a tag that differs from `package.json`.

   ```sh
   git tag v1.0.0
   git push origin v1.0.0
   ```

5. Watch the workflow. After it passes, check the package page shows the **provenance** badge.
6. Move the action's major tag so `uses: MatyasBorecek/rulecast@v1` resolves (`git tag -f v1 && git push -f origin v1`).
   Note: a push of `v1` also matches `v*` and starts the release workflow; its version check fails before publishing,
   which is harmless, but you can avoid the noise by creating the `v1` tag from the GitHub UI as a release marker.
7. Create the GitHub release from the tag, paste the changelog section.

## If something goes wrong

`npm unpublish` is restricted after 72 hours; prefer publishing a fixed patch version and `npm deprecate` the bad one.
Revoke and rotate `NPM_TOKEN` if it may have leaked.
