# secrets: phase 1 of the move to 1Password Business

Phase 1 puts the dev and staging secrets that the boat.dev VM needs for the
product-mono backend into 1Password. It also cleans up stray copies of
`official_apps.secrets.toml`.

## Vault layout

- "Aomi Dev" holds dev and staging values. Everyone reads it. The VM's service account reads it too.
- "Aomi Prod" holds production values. Access is restricted. Phase 1 writes nothing there.
- Each person has a personal vault for personal keys.
- A CI vault arrives in phase 3.

Keys are not rotated in this move.

## Files

| File | Purpose |
|---|---|
| `VARIABLES.md` | Which variables the backend needs, where each lives today and its 1Password reference |
| `env.dev.op.tpl` | Template for the VM's `.env.dev`. Values are `op://` references |
| `official_apps.secrets.op.tpl` | `op inject` template for the official app keys file |
| `scripts/op-import-phase1.sh` | One-time import from Cecilia's Mac into the vault |
| `TOML-CLEANUP.md` | Inventory of the 12 stray toml copies and a proposed cleanup |

## Item naming

One item per provider, such as "Anthropic" or "Para Staging". Single keys use
the field `credential`. Item names use letters, digits and spaces only.
`op://` references reject parentheses, so the staging Para item is
"Para Staging". The vault name has a space, so the template quotes every
reference.

## Run order

1. Create the 1Password Business account and the "Aomi Dev" vault.
2. On the Mac, run the dry run. It needs no `op` login:

   ```bash
   secrets/scripts/op-import-phase1.sh --include-official-apps
   ```

3. Fill the missing staging values. Export them in the shell first, or add the
   items by hand. The dry run lists them as "missing".
4. Sign in and apply:

   ```bash
   op signin
   secrets/scripts/op-import-phase1.sh --apply --include-official-apps
   ```

5. Create the VM service account with read access to "Aomi Dev" only.
6. On the VM, copy `env.dev.op.tpl` to `<product-mono>/.env.dev`. aomi-dev
   resolves the references at launch.
7. Render the official app keys on the VM:

   ```bash
   op inject -i official_apps.secrets.op.tpl -o ~/.config/aomi/official_apps.secrets.toml
   chmod 600 ~/.config/aomi/official_apps.secrets.toml
   ```

8. Clean up the stray toml copies with `TOML-CLEANUP.md`. Do this after step 4,
   because those copies are the only Mac source of the official app keys.

## What the import script does

- It reads each value from `~/.zshenv`, the shell environment or the toml file.
- It writes each item through a 0600 JSON template in a private temp dir. Values never go to argv, stdout or logs.
- It refuses production-looking variable names, item names, vault names and URL hosts. One refusal stops the run before any write.
- It merges into an existing item. Generated dev keys are created once and never replaced.
- It looks items up by exact title in `op item list`, then reads and edits the match by ID. It creates an item only when the listing succeeds and holds no item with that title. A failed listing, a failed read or two items with the same title stop the run. A wrong "absent" answer would create a duplicate and regenerate the dev keys.
- `--check-guard` prints what the guard refuses.

## Dry run on 2026-11-05

- 15 items and 19 fields without official apps. 16 items and 27 fields with them.
- 7 fields ready from `~/.zshenv`. 8 more ready from the toml.
- 2 dev keys to generate.
- 10 optional fields missing on the Mac: BlockRun, Helius, Infura, Ankr, Firecrawl, 3 Para Staging fields and 2 Pimlico fields.
- 2 production names in `~/.zshenv` are refused. 23 other names are out of phase 1 scope.
