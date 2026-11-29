# product-mono backend .env.dev for the boat.dev VM.
# Every secret is an op:// reference into the "Routine" vault.
# The vault holds dev and staging values only. Never add a production value here.
# Values are quoted because the vault name contains a space.

# Model providers. A missing key removes only that provider from the route
# chain. At least one eligible key must remain for every model.
ANTHROPIC_API_KEY="op://Routine/Anthropic/credential"
OPENAI_API_KEY="op://Routine/OpenAI/credential"
OPENROUTER_API_KEY="op://Routine/OpenRouter/credential"
# BLOCKRUN_API_KEY="op://Routine/BlockRun/credential"

# Chain data. providers-dev.toml expands {ALCHEMY_API_KEY} in RPC URLs.
ALCHEMY_API_KEY="op://Routine/Alchemy/credential"
ETHERSCAN_API_KEY="op://Routine/Etherscan/credential"
# Solana RPC.
# HELIUS_API_KEY="op://Routine/Helius/credential"
# Optional anvil fork fallbacks. Skipped with a warning when unset.
# INFURA_API_KEY="op://Routine/Infura/credential"
# ANKR_API_KEY="op://Routine/Ankr/credential"

# Web tools. Firecrawl wins when set. Brave is the web_search fallback.
BRAVE_SEARCH_API_KEY="op://Routine/Brave Search/credential"
# FIRECRAWL_API_KEY="op://Routine/Firecrawl/credential"

# Backend dev-only encryption keys. Generated once by op-import-phase1.py.
# Needed by Telegram bot credentials, Build Environment values and user BYOK.
AOMI_BOT_TOKEN_ENCRYPTION_KEY="op://Routine/Backend Dev Keys/bot_token_encryption_key"
AOMI_APP_SECRET_KEY="op://Routine/Backend Dev Keys/app_secret_key"

# Para signing against the staging (beta) project.
PARA_ENVIRONMENT=beta
# PARA_SECRET_API_KEY="op://Routine/sdtwrrawzuekunpqjhxak3ukda/secret_api_key"
# Live AA test only (aomi/crates/sign/src/aa/tests.rs).
# PARA_TEST_AGENT_WALLET_ID="op://Routine/sdtwrrawzuekunpqjhxak3ukda/test_agent_wallet_id"
# PARA_TEST_AGENT_ADDRESS="op://Routine/sdtwrrawzuekunpqjhxak3ukda/test_agent_address"

# Commit Service bundler and paymaster on chains whose aa block says pimlico.
# PIMLICO_API_KEY="op://Routine/Pimlico/credential"
# PIMLICO_SPONSORSHIP_POLICY_ID="op://Routine/Pimlico/sponsorship_policy_id"

# The funded test wallet for examples/task-api lives in Cecilia's personal
# vault. The VM service account cannot read it, so this stays unset here.

# Official bundle app keys, rendered from official_apps.secrets.op.tpl.
# AOMI_OFFICIAL_APP_SECRETS_TOML=/home/<user>/.config/aomi/official_apps.secrets.toml

# Sentry stays off in dev.
SENTRY_DSN=

# Account providers for the local Edges. Use item IDs because their titles contain colons.
PRIVY_APP_ID=op://Routine/5njxr4dntg7tomhwsaqljtvt6i/app_id
PRIVY_IDENTITY_JWT_VERIFICATION_KEY=op://Routine/5njxr4dntg7tomhwsaqljtvt6i/identity_jwt_verification_key
PARA_JWKS_URL=op://Routine/sdtwrrawzuekunpqjhxak3ukda/jwks_url
PARA_JWT_AUDIENCE=op://Routine/sdtwrrawzuekunpqjhxak3ukda/jwt_audience
NEXT_PUBLIC_PRIVY_APP_ID=op://Routine/5njxr4dntg7tomhwsaqljtvt6i/app_id
NEXT_PUBLIC_PARA_API_KEY=op://Routine/sdtwrrawzuekunpqjhxak3ukda/public_api_key
