# rulecast

> One source of truth for your AI-agent rules and skills — cast into Claude Code, Cursor, AGENTS.md and Copilot, across every repo.

**Status:** early design, not usable yet.

## Why

Your team uses more than one AI coding agent. Each wants its rules in a different place, so they get copied by hand,
drift apart, and never reach the repos where the work actually happens. rulecast fixes that.

## Planned

```sh
npx rulecast sync            # write rules into this repo for all configured agents
npx rulecast sync ../repos/* # ...or into many repos at once
npx rulecast check           # fail CI if any target drifted from the source
```

- Adapters: Claude Code, Cursor, AGENTS.md, GitHub Copilot
- Never overwrites files your repo owns
- Keeps `git status` clean via `.git/info/exclude`

## License

MIT
