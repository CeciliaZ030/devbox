# devbox: notes for agents

devbox is the Bun/TypeScript CLI that creates, runs and deletes Cecilia's boat.dev development boxes. `README.md` is the full reference. The `devbox` skill (`skills/devbox`, linked into `.claude/skills` and `.agents/skills`) says how to use boxes.

## Where you are

- **Mac or a box.** Follow the `devbox` skill.
- **A cloud sandbox** (Claude Code on the web, a Claude project thread, Codex cloud). You can read, change and test this repository, and push branches. You cannot reach boat, Tailscale, 1Password or any box, and must not add credentials for them: controller credentials stay on the Mac. To run `devbox new`, `stop`, `done` or another lifecycle command, use a Remote Control session on the Mac when your tools offer one; otherwise ask Cecilia to run it.

## Checks

```sh
bun install
bun run typecheck
bun test tests/unit
bash tests/run.sh   # mocked boat/ssh/op/gh/t3; safe anywhere, root included
```

## Conventions

- Branches are `cecilia/<provider>/<work>`, for example `cecilia/claude/fix-idle` or `cecilia/codex/fix-idle`. Push at the end of each turn.
- No runtime dependencies. Scripts that run on a box live in `src/assets/` and are bundled as text.
- Keep the README table and the `devbox` skill in step with any command you change.
