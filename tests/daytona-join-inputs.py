#!/usr/bin/env python3
"""Offline tests for native ~/.devbox-new/* credential injection in Daytona entrypoint and manager/enroll."""
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import time

REPO = Path(__file__).resolve().parents[1]
ENTRYPOINT = REPO / "scripts/daytona/entrypoint"
ENROLL = REPO / "scripts/daytona/manager/enroll"


def make_executable(path: Path, content: str) -> None:
    path.write_text(content)
    path.chmod(0o755)


def test_entrypoint_consumes_devbox_new_inputs_on_first_boot() -> None:
    bun = shutil.which("bun")
    assert bun, "bun is required for real devbox auth --install test"

    with tempfile.TemporaryDirectory() as tmp:
        home = Path(tmp)
        mock_bin = home / "bin"
        mock_bin.mkdir()
        stage = home / ".devbox-new"
        stage.mkdir(mode=0o700)

        # Stage all .devbox-new/* inputs matching origin/main:src/commands/new.ts + ts-hostname
        (stage / "op.env").write_text("OP_SERVICE_ACCOUNT_TOKEN=fixture-secret-op\n")
        (stage / "gh-token").write_text("fixture-secret-gh\n")
        (stage / "codex-auth.json").write_text(
            json.dumps({"tokens": {"access_token": "fixture-secret-codex"}}) + "\n"
        )
        (stage / "claude-token").write_text("sk-ant-oat-fixture-secret-claude\n")
        (stage / "ts-hostname").write_text("worker-join-1\n")
        (stage / "ts-authkey").write_text("tskey-auth-fixture-secret-ts\n")
        for p in stage.iterdir():
            p.chmod(0o600)

        # Real devbox CLI via bun src/entry.ts
        make_executable(
            mock_bin / "devbox",
            f"""#!/bin/sh
exec {bun!r} --no-env-file {str(REPO / 'src/entry.ts')!r} "$@"
""",
        )

        # Mock gh & op
        make_executable(
            mock_bin / "gh",
            """#!/bin/bash
set -eu
[[ $GH_CONFIG_DIR == "$HOME/.config/gh-devbox" ]]
case "$*" in
  'auth login --hostname github.com --git-protocol https --with-token')
    read -r val
    [[ $val == fixture-secret-gh ]]
    touch "$HOME/gh-logged-in" ;;
  'auth setup-git --hostname github.com')
    [[ -f $HOME/gh-logged-in ]]
    touch "$HOME/gh-setup-git" ;;
  *) exit 1 ;;
esac
""",
        )
        make_executable(
            mock_bin / "op",
            """#!/bin/bash
set -eu
[[ $* == 'read op://Routine/Antigravity/credential' ]]
[[ $OP_SERVICE_ACCOUNT_TOKEN == fixture-secret-op ]]
echo fixture-secret-gemini
""",
        )

        ts_record = home / "ts-record.json"
        make_executable(
            mock_bin / "tailscale-up",
            f"""#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
key_file = os.environ.get("TS_AUTHKEY_FILE")
key_present = bool(key_file and Path(key_file).is_file())
with open({str(ts_record)!r}, "w") as fh:
    json.dump({{
        "argv": sys.argv[1:],
        "TS_STATE_DIR": os.environ.get("TS_STATE_DIR"),
        "TS_HOSTNAME": os.environ.get("TS_HOSTNAME"),
        "TS_LOCAL_T3_PORT": os.environ.get("TS_LOCAL_T3_PORT"),
        "TS_AUTHKEY_FILE": key_file,
        "key_present": key_present,
        "has_claude_token": "CLAUDE_CODE_OAUTH_TOKEN" in os.environ,
    }}, fh)
if key_file and Path(key_file).is_file():
    Path(key_file).unlink()
""",
        )

        t3_record = home / "t3-record.json"
        make_executable(
            mock_bin / "t3",
            f"""#!/usr/bin/env python3
import json, os, sys
with open({str(t3_record)!r}, "w") as fh:
    json.dump({{
        "argv": sys.argv[1:],
        "CLAUDE_CODE_OAUTH_TOKEN": os.environ.get("CLAUDE_CODE_OAUTH_TOKEN"),
        "CODEX_HOME": os.environ.get("CODEX_HOME"),
        "GH_CONFIG_DIR": os.environ.get("GH_CONFIG_DIR"),
        "stage_remaining": sorted(os.listdir(os.path.join(os.environ["HOME"], ".devbox-new"))),
    }}, fh)
""",
        )

        env = {
            "HOME": str(home),
            "PATH": f"{mock_bin}:/usr/local/bin:/usr/bin:/bin",
        }
        res = subprocess.run([str(ENTRYPOINT), "serve"], env=env, capture_output=True, text=True, check=True)
        assert res.stdout == "" and res.stderr == "", f"unexpected entrypoint output: {res.stdout!r} {res.stderr!r}"

        # Wait for background tailscale-up stub to finish recording
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and not ts_record.exists():
            time.sleep(0.05)

        t3_data = json.loads(t3_record.read_text())
        assert t3_data["CLAUDE_CODE_OAUTH_TOKEN"] == "sk-ant-oat-fixture-secret-claude", (
            f"expected CLAUDE_CODE_OAUTH_TOKEN in t3 serve env on first boot, got {t3_data}"
        )
        assert t3_data["stage_remaining"] == [], (
            f"all staged files in ~/.devbox-new must be removed before t3 serve starts, left: {t3_data['stage_remaining']}"
        )

        ts_data = json.loads(ts_record.read_text())
        assert ts_data == {
            "argv": ["--supervise"],
            "TS_STATE_DIR": str(home / ".local/state/devbox/tailscale"),
            "TS_HOSTNAME": "worker-join-1",
            "TS_LOCAL_T3_PORT": "3773",
            "TS_AUTHKEY_FILE": str(home / ".config/devbox/enrollment/ts-authkey"),
            "key_present": True,
            "has_claude_token": False,
        }, f"unexpected tailscale-up invocation: {ts_data}"

        # Verify installed credential files and modes
        assert (home / "gh-setup-git").is_file()
        (gemini_file,) = (home / ".t3").rglob("antigravity-oauth-token")
        for path, expected_sub in [
            (home / ".config/devbox/op.env", "fixture-secret-op"),
            (home / ".config/devbox/agents.env", "sk-ant-oat-fixture-secret-claude"),
            (home / ".codex/auth.json", "fixture-secret-codex"),
            (home / ".config/devbox/ts-hostname", "worker-join-1"),
            (gemini_file, "fixture-secret-gemini"),
        ]:
            assert stat.S_IMODE(path.stat().st_mode) == 0o600, f"expected 0600 on {path}"
            assert expected_sub in path.read_text(), f"missing content in {path}"

        # Verify T3 settings merged Antigravity and linkedEnvironmentsEnabled
        settings = json.loads((home / ".t3/userdata/settings.json").read_text())
        assert settings["linkedEnvironmentsEnabled"] is True
        assert settings["providerInstances"]["antigravity"]["enabled"] is True

        # Verify no staged files remain anywhere
        assert list(stage.iterdir()) == []
        assert not (home / ".config/devbox/enrollment/ts-authkey").exists()


def test_enroll_injects_staged_inputs_and_excludes_claude_for_gateway() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        worker_home = root / "worker-home"
        (worker_home / ".config/devbox/enrollment").mkdir(parents=True)
        controller_stage = root / "controller-stage"
        controller_stage.mkdir(mode=0o700)
        mock_bin = root / "bin"
        mock_bin.mkdir()
        argv_log = root / "daytona-argv.log"

        (controller_stage / "op.env").write_text("OP_SERVICE_ACCOUNT_TOKEN=fixture-op-1\n")
        (controller_stage / "gh-token").write_text("fixture-gh-1\n")
        (controller_stage / "codex-auth.json").write_text(
            json.dumps({"tokens": {"access_token": "fixture-codex-1"}}) + "\n"
        )
        (controller_stage / "claude-token").write_text("sk-ant-oat-fixture-claude-1\n")
        (controller_stage / "ts-hostname").write_text("worker-mgr-1\n")
        (controller_stage / "ts-authkey").write_text("tskey-auth-fixture-ts-1\n")
        for p in controller_stage.iterdir():
            p.chmod(0o600)

        # Mock daytona CLI: executes the remote command against worker_home
        make_executable(
            mock_bin / "daytona",
            f"""#!/bin/bash
set -eu
printf '%s\\n' "$*" >> {str(argv_log)!r}
shift 4
export HOME={str(worker_home)!r}
exec "$@"
""",
        )

        # Mock worker-side tools: devbox auth --install actually installs files & deletes staged auth files
        make_executable(
            mock_bin / "devbox",
            """#!/usr/bin/env python3
import os, sys
from pathlib import Path
home = Path.home()
stage = home / ".devbox-new"
if sys.argv[1:] == ["auth", "--install"]:
    if (stage / "op.env").is_file():
        (home / ".config/devbox/op.env").write_text((stage / "op.env").read_text())
        (stage / "op.env").unlink()
    if (stage / "gh-token").is_file():
        (home / ".config/gh-devbox").mkdir(parents=True, exist_ok=True)
        (home / ".config/gh-devbox/logged-in").write_text("ok")
        (stage / "gh-token").unlink()
    if (stage / "codex-auth.json").is_file():
        (home / ".codex").mkdir(parents=True, exist_ok=True)
        (home / ".codex/auth.json").write_text((stage / "codex-auth.json").read_text())
        (stage / "codex-auth.json").unlink()
    if (stage / "claude-token").is_file():
        (home / ".config/devbox/agents.env").write_text(
            "CLAUDE_CODE_OAUTH_TOKEN=" + (stage / "claude-token").read_text().strip() + "\\n"
        )
        (stage / "claude-token").unlink()
    sys.exit(0)
if sys.argv[1:] == ["auth"]:
    sys.exit(0)
sys.exit(1)
""",
        )
        make_executable(
            mock_bin / "gh",
            """#!/bin/bash
set -eu
[[ -f "$HOME/.config/gh-devbox/logged-in" ]]
""",
        )
        make_executable(
            mock_bin / "codex",
            """#!/bin/bash
set -eu
[[ -s "$HOME/.codex/auth.json" ]]
""",
        )
        make_executable(mock_bin / "checkout", "#!/bin/sh\nexit 0\n")
        make_executable(mock_bin / "activate-routine", "#!/bin/sh\nexit 0\n")

        enroll_text = (
            ENROLL.read_text()
            .replace("/usr/local/bin/checkout", str(mock_bin / "checkout"))
            .replace("/usr/local/bin/activate-routine", str(mock_bin / "activate-routine"))
        )
        enroll_copy = root / "enroll"
        make_executable(enroll_copy, enroll_text)

        # 1. Worker enrollment via DEVBOX_JOIN_INPUTS_DIR injects all 6 files; auth files consumed, ts-* staged for entrypoint
        res = subprocess.run(
            [str(enroll_copy), "sbx_worker1", "aomi", "main"],
            env={
                "PATH": f"{mock_bin}:/usr/bin:/bin",
                "DAYTONA_BIN": str(mock_bin / "daytona"),
                "DEVBOX_JOIN_INPUTS_DIR": str(controller_stage),
            },
            capture_output=True,
            text=True,
            check=True,
        )
        assert res.stdout.strip() == "routine-verified"
        assert (worker_home / ".config/devbox/agents.env").read_text().strip() == (
            "CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat-fixture-claude-1"
        )
        assert (worker_home / ".config/devbox/op.env").is_file()
        assert (worker_home / ".codex/auth.json").is_file()
        assert sorted(p.name for p in (worker_home / ".devbox-new").iterdir()) == [
            "ts-authkey",
            "ts-hostname",
        ]
        # Verify no secret ever appeared on argv
        argv_text = argv_log.read_text()
        for secret in ("fixture-op-1", "fixture-gh-1", "fixture-codex-1", "fixture-claude-1", "fixture-ts-1"):
            assert secret not in argv_text, f"secret {secret} leaked in daytona argv"

        # 2. Gateway role MUST NEVER receive claude-token even when supplied
        gw_home = root / "gw-home"
        (gw_home / ".config/devbox/enrollment").mkdir(parents=True)
        make_executable(
            mock_bin / "daytona-gw",
            f"""#!/bin/bash
set -eu
shift 4
export HOME={str(gw_home)!r}
exec "$@"
""",
        )
        res_gw = subprocess.run(
            [str(enroll_copy), "sbx_gw1", "aomi", "main"],
            env={
                "PATH": f"{mock_bin}:/usr/bin:/bin",
                "DAYTONA_BIN": str(mock_bin / "daytona-gw"),
                "DEVBOX_JOIN_INPUTS_DIR": str(controller_stage),
                "DEVBOX_CLAUDE_TOKEN_FILE": str(controller_stage / "claude-token"),
                "DEVBOX_ENROLL_ROLE": "gateway",
            },
            capture_output=True,
            text=True,
            check=True,
        )
        assert res_gw.stdout.strip() == "routine-verified"
        assert not (gw_home / ".config/devbox/agents.env").exists(), (
            "Gateway must NEVER receive Claude credentials"
        )
        assert not (gw_home / ".devbox-new/claude-token").exists(), (
            "Gateway must NEVER have claude-token staged"
        )

        # 3. World-readable (0644) file inside DEVBOX_JOIN_INPUTS_DIR must be rejected
        (controller_stage / "gh-token").chmod(0o644)
        res_bad_file = subprocess.run(
            [str(enroll_copy), "sbx_worker2", "aomi", "main"],
            env={
                "PATH": f"{mock_bin}:/usr/bin:/bin",
                "DAYTONA_BIN": str(mock_bin / "daytona"),
                "DEVBOX_JOIN_INPUTS_DIR": str(controller_stage),
            },
            capture_output=True,
            text=True,
            check=False,
        )
        assert res_bad_file.returncode != 0, "enroll must reject world-readable staged file (0644)"
        (controller_stage / "gh-token").chmod(0o600)

        # 4. World-readable (0755) DEVBOX_JOIN_INPUTS_DIR must be rejected
        controller_stage.chmod(0o755)
        res_bad_dir = subprocess.run(
            [str(enroll_copy), "sbx_worker3", "aomi", "main"],
            env={
                "PATH": f"{mock_bin}:/usr/bin:/bin",
                "DAYTONA_BIN": str(mock_bin / "daytona"),
                "DEVBOX_JOIN_INPUTS_DIR": str(controller_stage),
            },
            capture_output=True,
            text=True,
            check=False,
        )
        assert res_bad_dir.returncode != 0, "enroll must reject world-readable join-inputs dir (0755)"
        controller_stage.chmod(0o700)


def main() -> int:
    test_entrypoint_consumes_devbox_new_inputs_on_first_boot()
    test_enroll_injects_staged_inputs_and_excludes_claude_for_gateway()
    print("Daytona native .devbox-new/* credential injection tests passed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
