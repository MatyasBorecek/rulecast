# Sourced by docs/demo.tape: copies the example workspace to a temp dir, makes its two repos real git repos with
# the fixture committed (so `git status` shows only what rulecast leaves behind), and cds into it.
export PATH="$PWD/scripts/demo-bin:$PATH"
D=$(mktemp -d)
cp -r examples "$D/"
cd "$D/examples/workspace" || return 1
for r in repos/todo-api repos/notes-web; do
  git init -q "$r"
  git -C "$r" add -A
  git -C "$r" -c user.name=demo -c user.email=demo@example.invalid -c core.autocrlf=false commit -qm init
done
