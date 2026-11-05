# product-mono backend .env.dev for the boat.dev VM.
#
# Copy this file to <product-mono worktree>/.env.dev on the VM.
# Every secret is an op:// reference into the "Aomi Dev" vault.
# aomi-dev resolves the references at launch with the VM's service account.
# The vault holds dev and staging values only. Never add a production value here.
#
# Values are quoted because the vault name contains a space.
# Item names avoid parentheses because op:// references reject them.
#
# Not listed on purpose. aomi-dev supplies these per workspace:
#   DATABASE_URL, AOMI_SERVICE_CONFIG, PROVIDERS_TOML, AOMI_APPS_DIR,
#   AOMI_INFERENCE_SIGNING_KEY (testdata key), AOMI_COMMIT_CLIENT_PRIVATE_KEY
#   and AOMI_PIPELINE_BUILD_SECRET (generated into commit-backend.env).

# Model providers. A missing key removes only that provider from the route
# chain. At least one eligible key must remain for every model.
ANTHROPIC_API_KEY="op://Aomi Dev/Anthropic/credential"
OPENAI_API_KEY="op://Aomi Dev/OpenAI/credential"
OPENROUTER_API_KEY="op://Aomi Dev/OpenRouter/credential"
# No source on the Mac yet. Uncomment once the item exists.
# BLOCKRUN_API_KEY="op://Aomi Dev/BlockRun/credential"

# Chain data. providers-dev.toml expands {ALCHEMY_API_KEY} in RPC URLs.
ALCHEMY_API_KEY="op://Aomi Dev/Alchemy/credential"
ETHERSCAN_API_KEY="op://Aomi Dev/Etherscan/credential"
# Solana RPC. No source on the Mac yet.
# HELIUS_API_KEY="op://Aomi Dev/Helius/credential"
# Optional anvil fork fallbacks. Skipped with a warning when unset.
# INFURA_API_KEY="op://Aomi Dev/Infura/credential"
# ANKR_API_KEY="op://Aomi Dev/Ankr/credential"

# Web tools. Firecrawl wins when set. Brave is the web_search fallback.
BRAVE_SEARCH_API_KEY="op://Aomi Dev/Brave Search/credential"
# FIRECRAWL_API_KEY="op://Aomi Dev/Firecrawl/credential"

# Backend dev-only encryption keys. Generated once by op-import-phase1.sh.
# Needed by Telegram bot credentials, Build Environment values and user BYOK.
AOMI_BOT_TOKEN_ENCRYPTION_KEY="op://Aomi Dev/Backend Dev Keys/bot_token_encryption_key"
AOMI_APP_SECRET_KEY="op://Aomi Dev/Backend Dev Keys/app_secret_key"

# Para signing against the staging (beta) project. No source on the Mac yet.
PARA_ENVIRONMENT=beta
# PARA_SECRET_API_KEY="op://Aomi Dev/Para Staging/secret_api_key"
# Live AA test only (aomi/crates/sign/src/aa/tests.rs).
# PARA_TEST_AGENT_WALLET_ID="op://Aomi Dev/Para Staging/test_agent_wallet_id"
# PARA_TEST_AGENT_ADDRESS="op://Aomi Dev/Para Staging/test_agent_address"

# Commit Service bundler and paymaster on chains whose aa block says pimlico.
# PIMLICO_API_KEY="op://Aomi Dev/Pimlico/credential"
# PIMLICO_SPONSORSHIP_POLICY_ID="op://Aomi Dev/Pimlico/sponsorship_policy_id"

# Funded test wallet for local live acceptance runs (examples/task-api).
# Keep it in .env.local on the VM if only the backend should see it.
BANANA_PRIVATE_KEY="op://Aomi Dev/Banana Test Wallet/private_key"

# Official bundle app keys are a TOML file. Render it with:
#   op inject -i official_apps.secrets.op.tpl -o ~/.config/aomi/official_apps.secrets.toml
# then point the backend at it:
# AOMI_OFFICIAL_APP_SECRETS_TOML=/home/<user>/.config/aomi/official_apps.secrets.toml

# Sentry stays off in dev.
SENTRY_DSN=
