# Phase 1 variables: what the product-mono backend needs on the VM

Source: product-mono origin/main at f9ab23d5c. Read from `.env.template`,
`aomi/service.dev.toml`, `aomi/bin/{api-server,payment}/service.dev.toml`,
`.agents/skills/aomi-workflow` and the `std::env::var` / `env!` reads under `aomi/`.
This file holds names and paths only. It holds no values.

## Findings that shape the table

- The build needs no secrets. The only build-time `env!` reads are Cargo values and guard registry versions that `build.rs` sets.
- The `service.dev.toml` files hold public keys only. They need no vault entry.
- `commit-backend.env` holds no stored secret. aomi-dev writes it per workspace from the public test fixture `testdata/keys/admin-api-server-dev.pem` plus a freshly generated Pipeline Build secret.
- aomi-dev also sets `DATABASE_URL`, `AOMI_SERVICE_CONFIG`, `PROVIDERS_TOML`, `AOMI_APPS_DIR` and `AOMI_INFERENCE_SIGNING_KEY` itself.
- On the Mac the backend gets its provider keys from the inherited shell environment, which `~/.zshenv` sets. `/Users/cecilia/Code/product-mono/.env.dev` holds only 7 portal and frontend names.
- Several staging keys have no copy on the Mac. They live in the staging GitHub Environment secrets and the staging hosts. The table marks them "not on Mac".

## Table

Columns: needed for (B build, T test, R run). Env is the environment of the value that goes in the vault.

| Variable | Needed for | Env | 1Password reference | Where the value lives today |
|---|---|---|---|---|
| ANTHROPIC_API_KEY | R, T (live runtime tests) | dev | `op://Aomi Dev/Anthropic/credential` | `~/.zshenv` |
| OPENAI_API_KEY | R, T | dev | `op://Aomi Dev/OpenAI/credential` | `~/.zshenv` |
| OPENROUTER_API_KEY | R, T | dev | `op://Aomi Dev/OpenRouter/credential` | `~/.zshenv` |
| BLOCKRUN_API_KEY | R (optional route) | dev | `op://Aomi Dev/BlockRun/credential` | not on Mac |
| ALCHEMY_API_KEY | R (providers-dev.toml RPC URLs), T (anvil, eval) | dev | `op://Aomi Dev/Alchemy/credential` | `~/.zshenv`; also `~/Code/aomi-widget/apps/portal/.env.local` |
| ETHERSCAN_API_KEY | R (ABI fetch), T (tools, scripts) | dev | `op://Aomi Dev/Etherscan/credential` | `~/.zshenv` |
| HELIUS_API_KEY | R (Solana RPC when providers.toml leaves it empty) | dev | `op://Aomi Dev/Helius/credential` | not on Mac |
| INFURA_API_KEY | R (optional anvil fork fallback) | dev | `op://Aomi Dev/Infura/credential` | not on Mac |
| ANKR_API_KEY | R (optional anvil fork fallback) | dev | `op://Aomi Dev/Ankr/credential` | not on Mac |
| BRAVE_SEARCH_API_KEY | R (web_search fallback) | dev | `op://Aomi Dev/Brave Search/credential` | `~/.zshenv` |
| FIRECRAWL_API_KEY | R (preferred web_search and web_fetch) | dev | `op://Aomi Dev/Firecrawl/credential` | not on Mac |
| PARA_SECRET_API_KEY | R (agent wallet signing), T (sign/aa live test) | staging | `op://Aomi Dev/Para Staging/secret_api_key` | not on Mac |
| PARA_ENVIRONMENT | R | staging | literal `beta` in the template | not a secret |
| PARA_TEST_AGENT_WALLET_ID | T (sign/aa live test) | staging | `op://Aomi Dev/Para Staging/test_agent_wallet_id` | not on Mac |
| PARA_TEST_AGENT_ADDRESS | T (sign/aa live test) | staging | `op://Aomi Dev/Para Staging/test_agent_address` | not on Mac |
| PIMLICO_API_KEY | R (Commit Service on pimlico chains), T (sign/aa) | dev | `op://Aomi Dev/Pimlico/credential` | not on Mac |
| PIMLICO_SPONSORSHIP_POLICY_ID | R (Commit Service) | dev | `op://Aomi Dev/Pimlico/sponsorship_policy_id` | not on Mac |
| BANANA_PRIVATE_KEY | T (examples/task-api live acceptance) | dev | `op://Aomi Dev/Banana Test Wallet/private_key` | `~/.zshenv` |
| AOMI_BOT_TOKEN_ENCRYPTION_KEY | R (Telegram bot credentials), T (backend telegram tests) | dev | `op://Aomi Dev/Backend Dev Keys/bot_token_encryption_key` | not on Mac. The import script generates a dev-only value |
| AOMI_APP_SECRET_KEY | R (Build Environment values, user BYOK) | dev | `op://Aomi Dev/Backend Dev Keys/app_secret_key` | not on Mac. The import script generates a dev-only value |
| Official app slots: CAMBRIAN_API_KEY, VAULTS_FYI_API_KEY, DUNE_API_KEY, LIFI_API_KEY, NEYNAR_API_KEY, STABLEFX_API_KEY, X_API_KEY, ZEROX_API_KEY | R (official bundle apps, via `AOMI_OFFICIAL_APP_SECRETS_TOML`) | shared vendor keys, see README decision | `op://Aomi Dev/Official Apps/<SLOT>` | 12 identical stray copies of `aomi/bin/backend/official_apps.secrets.toml`, see TOML-CLEANUP.md. LIFI and ZEROX values also sit in `~/.zshenv` and match the toml |
| SENTRY_DSN | R (optional) | none | left empty, which disables Sentry | not needed |

## Set by aomi-dev, no vault entry

| Variable | How it is set |
|---|---|
| DATABASE_URL | aomi-dev workspace database |
| AOMI_SERVICE_CONFIG | `aomi/service.dev.toml` path |
| PROVIDERS_TOML, AOMI_APPS_DIR | aomi-dev runtime paths |
| AOMI_INFERENCE_SIGNING_KEY | path to public test fixture `testdata/keys/admin-api-server-dev.pem` |
| AOMI_COMMIT_CLIENT_PRIVATE_KEY | same test fixture, written to `commit-backend.env` |
| AOMI_PIPELINE_BUILD_SECRET | random, generated per workspace into `commit-backend.env` |
| AOMI_PAYMENT_URL, AOMI_COMMIT_URL, BACKEND_HOST, BACKEND_PORT | aomi-dev ports |

## Not in phase 1

- Production names. `~/.zshenv` has `AOMI_ADMIN_SERVICE_PRIVATE_KEY_PRODUCTION` and `AOMI_PORTAL_SERVICE_PRIVATE_KEY_PRODUCTION`. These belong in "Aomi Prod".
- Staging admin and portal keys: `AOMI_ADMIN_SERVICE_PRIVATE_KEY_STAGING`, `AOMI_PORTAL_SERVICE_PRIVATE_KEY_STAGING`, `STAGGING_ADMIN_KEY`, `AOMI_ADMIN_SECRET`. Only admin tooling reads them.
- `SUPABASE_DB_URL` in `~/.zshenv`. It points at a Supabase pooler. The environment is unclear, so it stays out.
- `GRAFANA_PROMETHEUS_*`. Only the manager reads them, and the host is a Grafana Cloud prod region. The token comes from the macOS Keychain.
- Frontend and portal names: `NEXT_PUBLIC_*`, `PORTAL_SERVICE_PRIVATE_KEY`, `PORTAL_ONLY_SESSION_SECRET`, `VERCEL_AUTOMATION_BYPASS_SECRET`.
- Personal names that belong in Cecilia's personal vault: `PHEOBE_GOOGLE_PWD`, `APPLE_SOL_KEY`, `ELEVEN_*`, `GOOGLE_API_KEY`.
- Manager, payment, api-server and X bot names: `AOMI_GITHUB_APP_*`, `AOMI_STRIPE_*`, `AOMI_TASK_TOKEN_SECRET`, `X_*`, `PAIRING_JWT_SECRET`, `OFFICIAL_GITHUB_TOKEN`.
