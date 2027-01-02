#!/usr/bin/env bash
# No platform credentials, live sandbox, T3 server or browser required.
set -euo pipefail
cd "$(dirname "$0")/.."
bash tests/daytona-image.sh
bash tests/daytona-tunnel.sh
bash tests/daytona-checkout.sh
bash tests/daytona-entrypoint.sh
bash tests/daytona-archive.sh
python3 -I tests/daytona-ready.py
bash tests/daytona-check-link.sh
bash tests/daytona-register.sh
bash tests/daytona-auth.sh
bun test ./tests/unit/daytona-*.test.ts
