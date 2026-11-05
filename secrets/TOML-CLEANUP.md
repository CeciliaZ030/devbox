# Stray official_apps.secrets.toml copies

Inventory taken 2026-11-05. Nothing was deleted or modified.

Commit 1ecdf39bf "SEC-1: remove tracked production credentials from source"
untracked the file on main. These worktrees branched before that commit. On
each of them the file is still **tracked**, so it is also in each branch's git
history. All 12 copies have identical contents, 8 filled slots, mode 0644.

The file is tracked and unmodified in every worktree. Deleting it by hand
would leave a staged-looking deletion. Removing the worktree is the clean
step. `git worktree remove` keeps the branch and its commits.

Run the import script first. These copies are the only place the official app
keys live on the Mac. `~/.zshenv` holds only LIFI and ZEROX.

## Inventory

| Worktree | Branch | Tracked | Other uncommitted changes | Last commit | Merged / PR |
|---|---|---|---|---|---|
| `~/Code/product-mono-worktrees/migration-retry-main` | codex/migration-retry-main | yes | none | 2026-09-18 | PR #1126 MERGED (squash) |
| `~/Code/product-mono-worktrees/verify-staging-release-20260917` | codex/verify-staging-release-20260917 | yes | none | 2026-09-17 | PR #1114 CLOSED. Branch is on origin |
| `~/Code/.worktrees/deployment-recovery/product-mono` | codex/deployment-recovery | yes | 1 untracked `memory/2026-09-10.md` | 2026-09-09 | PR #1055 MERGED. Separate clone, own `.git` |
| `~/Code/product-mono-worktrees/hummingbot-operator` | codex/hummingbot-operator | yes | 1 untracked `memory/2026-09-11.md` | 2026-09-12 | PR #1070 MERGED |
| `~/Code/product-mono-worktrees/db-pool-review-fix` | codex/db-pool-review-fix | yes | none | 2026-09-16 | no PR. 1 commit ahead of main, not pushed |
| `~/Code/product-mono-worktrees/commit-staging-image-recovery` | codex/commit-staging-image-recovery | yes | 1 modified `memory/2026-09-19.md` | 2026-09-19 | no PR. 2 commits ahead, branch on origin |
| `~/Code/product-mono-worktrees/arc-studio-fuzzer` | codex/arc-studio-fuzzer | yes | 1 modified test file | 2026-10-05 | no PR. 5 commits ahead, not pushed |
| `~/Code/product-mono-worktrees/world-handover-hardening` | codex/world-handover-hardening | yes | 6 files | 2026-09-21 | no PR. 1 commit ahead, not pushed |
| `~/Code/product-mono-worktrees/release-fix-project-detail-sdk` | cecilia/release-fix-project-detail-sdk | yes | 2 files | 2026-09-17 | HEAD merged into main. No PR. Work is uncommitted |
| `~/Code/product-mono-worktrees/release-fix-db-pool` | cecilia/release-fix-db-pool | yes | 15 files | 2026-09-17 | HEAD merged into main. No PR. Work is uncommitted |
| `~/Code/product-mono-worktrees/release-fix-skill-activation` | cecilia/release-fix-skill-activation | yes | 8 files | 2026-09-17 | HEAD merged into main. No PR. Work is uncommitted |
| `~/Code/product-mono-worktrees/arc-gtm` | codex/arc-evidence-sprint | yes | 101 files | 2026-09-12 | HEAD merged into main. No PR. Work is uncommitted |

## Proposed cleanup: safe

The PR is merged or closed and the worktree has no other changes.

```bash
git -C /Users/cecilia/Code/product-mono worktree remove /Users/cecilia/Code/product-mono-worktrees/migration-retry-main
git -C /Users/cecilia/Code/product-mono worktree remove /Users/cecilia/Code/product-mono-worktrees/verify-staging-release-20260917
```

## Proposed cleanup: ask first

Each of these has uncommitted work, unpushed commits, or no PR. Ask the
owning agent or teammate first.

Near-safe. The PR is merged and the only extra file is an untracked memory note.
Save the note if it matters, then remove:

```bash
# memory/2026-09-11.md is untracked. Copy it out first if wanted.
git -C /Users/cecilia/Code/product-mono worktree remove /Users/cecilia/Code/product-mono-worktrees/hummingbot-operator
# Separate clone. memory/2026-09-10.md is untracked. Copy it out first if wanted.
rm -rf /Users/cecilia/Code/.worktrees/deployment-recovery/product-mono
```

Unpushed commits with no PR. `worktree remove` keeps the branch, so the commits survive:

```bash
git -C /Users/cecilia/Code/product-mono worktree remove /Users/cecilia/Code/product-mono-worktrees/db-pool-review-fix
```

Live work. Keep the worktree and drop the file by bringing main in.
Merging or rebasing onto origin/main applies SEC-1, which deletes the file
from the worktree and ignores it from then on:

```bash
for wt in commit-staging-image-recovery arc-studio-fuzzer world-handover-hardening \
          release-fix-project-detail-sdk release-fix-db-pool release-fix-skill-activation arc-gtm; do
  echo "== $wt"; git -C /Users/cecilia/Code/product-mono-worktrees/$wt status --short | head
done
# Then, per worktree, once its owner agrees:
#   git -C <worktree> stash && git -C <worktree> merge origin/main && git -C <worktree> stash pop
```

## Other stray secret files seen

- `/Users/cecilia/Code/product-mono/.env-audit/` holds 23 env-secret-audit reports. Some are named `*PLAINTEXT*` and `*RAW*`. They are git-ignored and outside phase 1. They likely hold plaintext values.
