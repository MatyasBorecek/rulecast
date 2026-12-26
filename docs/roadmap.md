# Roadmap and known limitations

Each item below is written so it can be pasted into a GitHub issue. Sources: `docs/design.md` §15 (open questions)
and the "known gaps" notes in its §16 changelog. Nothing here blocks a release; items marked **(verify)** need a
maintainer with the tool installed.

## Layout verification

1. **(verify) Cursor layout.** Confirm `.mdc` subfolder support under `.cursor/rules/`, frontmatter keys, whether `.md`
   is accepted, the `.cursor/agents/` format, skills and `AGENTS.md` handling. Until then the adapter writes the flat
   `<ns>--<id>.mdc` layout, which is safe either way; agents and skills stay off. Switching is a change to
   `CURSOR_LAYOUT` plus a golden update.
2. **(verify) Copilot.** `.github/skills/` is not in the official docs (skipped). Does `.github/agents/` accept
   subfolders? Does Copilot read `.claude/` paths?
3. **(verify) Stealth files and indexers.** Confirm each tool still loads files hidden by `.git/info/exclude`
   (some indexers honour ignore files). Drives the `I-STEALTH-INERT` info.

## Behaviour gaps

4. A target given as a subdirectory of a repo is refused (`E-TARGET-NOT-ROOT`) instead of resolving to the toplevel.
5. The npm source cache key does not include the registry URL.
6. A non-git target (`W-NOT-A-REPO`) and an empty target list (`W-NO-TARGETS`) exit 0 unless `--strict`.
7. A removed managed block (`W-BLOCK-REMOVED`) is not reported as drift by `check`.
8. Without a manifest, files missing inside an existing unmanaged skill folder show as `missing` in `check`, although
   `sync` skips them as collisions.
9. A case-only rename on Windows / macOS can turn `modified` into `collision`.
10. In stealth mode a fresh CI clone has no manifest, so `check` can only report `missing` / `diverged`.
11. The GitHub Action splits `targets` on whitespace (no paths with spaces).
12. Worktrees: the exclude union always includes other worktrees' seeds; manifests of deleted worktrees are not dropped.
13. A small lock-takeover race remains when two processes take over a stale lock at the same moment.
14. In-repo symlinks at a planned path are tolerated (only links leading outside the repo are `E-UNSAFE-PATH`).
15. No total path-length check on Windows; decide whether to document `core.longpaths`.
16. Reserved skill names (`synced`, `anthropic-skills`) are not enforced.
17. `init --workspace` lists every sibling git repo (review the printed list); `init` may emit `./D:/x` when the
    source is on another drive.
18. Cursor `globs` are comma-joined, ambiguous for brace globs containing commas; rule ids `a/b` and `a--b` collide on
    the flat Cursor path (fails closed with `E-PLAN-DUPLICATE`).
19. `sync` without configured adapters defaults to `claude` and `cursor`; consider requiring an explicit list.
20. Nested `AGENTS.md` files and Copilot `excludeAgent` are not modelled.
21. No `revert` command (backups exist only for `--overwrite-modified` / `--force`).

## `import` gaps

22. Identical bodies with different scoped globs merge into one rule (`W-IMPORT-CONFLICT`).
23. `excludeAgent` is dropped, which widens that rule.
24. An empty `.mdc` is not handled specially.
25. The default namespace is `rulecast`; consider deriving it from the repo.

## Post-1.0 ideas

26. Lockfile for git / npm sources (today: pin a ref and use `check --require-pinned`).
27. Simulating missing features (skills as rules for Cursor): a deliberate non-goal for now.
28. MCP, hooks and permissions: out of scope until there is real demand.
29. Skill inventory and management (`rulecast skills …`, `rulecast ui`): built as S9–S12 (design §17), unreleased.
30. Transcript reports (`rulecast audit`, `rulecast repeats`) and the encoding check of instruction files: built as S13
    (design §18), experimental, unreleased.
31. `skills doctor`: check hooks in the Claude Code settings files (command missing, script not executable, a matcher
    that matches no tool, a hook that fails or times out in the transcripts).
32. `skills doctor`: check MCP configuration (command missing, server that never starts, the same server configured in
    several scopes, tools that take much context and are never called).
33. `repeats`: compare candidates with the rules and skills that already exist, so an instruction that has a rule and is
    still retyped is reported as a rule that does not work.
34. `repeats`: word lists for more languages (`src/insights/lexicon.ts`).
35. Speed of the nested skill scan on a large workspace root: since the depth limit cuts one branch only, the walk visits
    far more folders and can reach the time limit. Looking for `.claude` in the folder listing instead of a separate
    `stat` per folder should help. A repo that is only deeper than the limit may not deserve a warning each.
