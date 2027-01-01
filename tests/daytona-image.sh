#!/usr/bin/env bash
# Offline build contract. Does not build an image or invoke a container runtime.
set -euo pipefail
cd "$(dirname "$0")/../scripts/daytona"
python3 - <<'PY'
from pathlib import Path
import json
import re

lines = Path("Dockerfile").read_text().replace("\\\n", " ").splitlines()
steps = [line for line in lines if line and not line.startswith("#")]
assert [s for s in steps if s.startswith(("COPY ", "ADD "))] == [
    "COPY --chmod=0755 entrypoint ready /usr/local/bin/"
]
for name in ("entrypoint", "ready"):
    compile(Path(name).read_text(), name, "exec")
assert [s for s in steps if s.startswith("USER ")] == ["USER user"]
install, = [s for s in steps if "https://t3.codes/install.sh" in s]
assert steps.index("USER user") < steps.index(install)
assert "T3CODE_VERSION=0.1.18 sh /tmp/install-t3.sh" in install
assert re.search(r"[0-9a-f]{64}  /tmp/install-t3.sh' \| sha256sum -c -", install)
assert not any(s.startswith("EXPOSE ") for s in steps)
assert json.loads(steps[-1].removeprefix("ENTRYPOINT ")) == [
    "/usr/local/bin/entrypoint", "serve"
]
workspace = Path("Dockerfile.workspace").read_text()
assert workspace.split("# The official installer")[1] == Path("Dockerfile").read_text().split("# The official installer")[1]
assert [s for s in workspace.splitlines() if s.startswith(("COPY ", "ADD "))] == [
    "COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun",
    "COPY --chmod=0755 entrypoint ready checkout devbox-login activate-routine check-routine.py tailscale-up archive-agent devbox /usr/local/bin/",
]
assert "USER user" in workspace and "devbox --help" in workspace
assert "1password-cli" in workspace and "gh --version" in workspace
for tool in ("postgresql-17", "rustc", "@openai/codex", "@anthropic-ai/claude-code", "chromium", "tailscale", "antigravity-public/antigravity-cli", "/usr/local/bin/agy", "agy --version"):
    assert tool in workspace, f"missing {tool} in Dockerfile.workspace"
assert "sha512sum -c -" in workspace, "missing SHA512 verification for agy in Dockerfile.workspace"
PY
echo 'Daytona image contract passed (offline)'
