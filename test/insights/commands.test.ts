// `audit`: which shell commands count as a check or a commit (design §18.3).
import assert from "node:assert/strict";
import { test } from "node:test";
import { isCheckCommand, isCommitCommand } from "../../src/insights/audit.js";

test("test, lint, type check and build commands are checks", () => {
  for (const c of [
    "npm test", "npm t", "npm run lint", "npm run test:unit", "npm --prefix web run build", "pnpm lint", "yarn typecheck",
    "cd web && npx vitest run", "npx tsc --noEmit", "node_modules/.bin/eslint src", "node node_modules/jest/bin/jest.js cart", "node --import tsx --test test/a.test.ts",
    "python -m pytest -q", "uv run ruff check .", "cargo clippy", "go test ./...", "dotnet build", "./gradlew :app:test", "mvn -q verify",
    "docker compose exec php vendor/bin/phpunit tests", "php -l index.php", "make test", "git add . && npm test && git commit -m wip",
    "npm test 2>&1 | tail -5",
  ]) assert.ok(isCheckCommand(c), c);
});

test("commands that only mention a check are not checks", () => {
  for (const c of [
    "git commit -m 'Fix eslint warnings'", 'git commit -am "Run npm test; add vitest run"', "git commit -F - <<'EOF'\nnpm test\nEOF",
    "git commit -m @'\nnpm run build\n'@", "cat eslint.config.js", "grep -rn vitest package.json", "npm install -D eslint",
    "ls jest", "echo npm test", "git checkout test", "node build-report.mjs", "npm run dev", "cat package.json | grep tsc ",
  ]) assert.ok(!isCheckCommand(c), c);
});

test("git commit is found behind global options, other git commands are not commits", () => {
  for (const c of ["git commit -m x", 'git -C "C:/My Work/todo-api" commit -m x', "git -c user.name=a commit --amend", "npm test && git commit -m x", "git --no-pager commit"]) {
    assert.ok(isCommitCommand(c), c);
  }
  for (const c of ["git log --grep commit", "git commit-tree abc", "git show commit", "echo 'x' > git-commit.txt", "gh pr create --body 'then git commit it'"]) {
    assert.ok(!isCommitCommand(c), c);
  }
});
