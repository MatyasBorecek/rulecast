# rulecast examples

- `source/`: a small rule source (two rules, a skill, an agent, one reference doc). All content is fictional.
- `workspace/`: a consumer config (`rulecast.config.json`) that casts `source/` into every folder under
  `workspace/repos/`. The two repos there are fictional (`todo-api`, `notes-web`).

Git repositories cannot be nested inside this repository, so the two folders are plain directories. Run the example
on a copy where they are real repos:

```sh
cp -r examples /tmp/rulecast-example && cd /tmp/rulecast-example/workspace
git init repos/todo-api && git init repos/notes-web
npx rulecast sync
npx rulecast check
git -C repos/todo-api status --short    # only the fixture's own package.json: generated files are hidden
```

`test/examples.test.ts` does exactly this against temporary copies on every CI run.
