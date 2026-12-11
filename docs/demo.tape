# Demo recording for the README. Needs vhs (https://github.com/charmbracelet/vhs):
#   npm run build && vhs docs/demo.tape
# Run from the repository root. It records the quickstart against two throwaway repos.
Output docs/demo.gif

Set Shell "bash"
Set FontSize 16
Set Width 1100
Set Height 640
Set Padding 16
Set TypingSpeed 40ms

Hide
Type "export PATH=$PWD/scripts/demo-bin:$PATH && D=$(mktemp -d) && cp -r examples $D/ && cd $D/examples/workspace && git init -q repos/todo-api && git init -q repos/notes-web && clear"
Enter
Show

Type "rulecast sync --dry-run"
Enter
Sleep 3s
Type "clear && rulecast sync"
Enter
Sleep 3s
Type "git -C repos/todo-api status --short"
Enter
Sleep 2s
Type "rulecast check"
Enter
Sleep 3s
Type "echo '# local edit' >> repos/todo-api/.claude/rules/acme-ai-rules/general.md"
Enter
Type "rulecast check; echo exit $?"
Enter
Sleep 4s
