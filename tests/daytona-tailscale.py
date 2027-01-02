#!/usr/bin/env python3
"""Offline tests for scripts/daytona/tailscale-up, gateway/desktop-offer, and entrypoint Tailscale hook."""
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import signal
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time

REPO = Path(__file__).resolve().parents[1]
TAILSCALE_UP = REPO / "scripts/daytona/tailscale-up"
DESKTOP_OFFER = REPO / "scripts/daytona/gateway/desktop-offer"
GATEWAY_SERVE = REPO / "scripts/daytona/gateway/serve"
ENTRYPOINT = REPO / "scripts/daytona/entrypoint"


def make_executable(path: Path, content: str) -> None:
    path.write_text(content)
    path.chmod(0o755)


def test_tailscale_up_validation() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        state_dir = Path(tmp) / "ts"
        # Missing state dir
        res = subprocess.run(
            [str(TAILSCALE_UP), "--hostname", "valid-host"],
            env={"PATH": os.environ["PATH"]},
            capture_output=True,
            text=True,
        )
        assert res.returncode != 0, "expected failure without TS_STATE_DIR"

        # Invalid hostnames
        for bad in ("", "BadHost", "-leading", "trailing-", "has_underscore", "a" * 41, "a.b"):
            res = subprocess.run(
                [str(TAILSCALE_UP), "--state-dir", str(state_dir), "--hostname", bad],
                env={"PATH": os.environ["PATH"]},
                capture_output=True,
                text=True,
            )
            assert res.returncode != 0, f"expected rejection for hostname {bad!r}"

        # Invalid ports
        for bad_port in ("0", "70000", "abc"):
            res = subprocess.run(
                [
                    str(TAILSCALE_UP),
                    "--state-dir",
                    str(state_dir),
                    "--hostname",
                    "valid-host",
                    "--t3-port",
                    bad_port,
                ],
                env={"PATH": os.environ["PATH"]},
                capture_output=True,
                text=True,
            )
            assert res.returncode != 0, f"expected rejection for port {bad_port!r}"


def test_tailscale_up_lifecycle() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        mock_bin = root / "bin"
        mock_bin.mkdir()
        log_file = root / "calls.log"
        state_dir = root / "ts-state"
        authkey = root / "ts-authkey"
        authkey.write_text("tskey-auth-fixture-123\n")
        authkey.chmod(0o600)

        make_executable(
            mock_bin / "tailscaled",
            f"""#!/usr/bin/env python3
import os, signal, sys, time
from pathlib import Path
with open({str(log_file)!r}, "a") as fh:
    fh.write("tailscaled " + " ".join(sys.argv[1:]) + "\\n")
sock = None
for arg in sys.argv[1:]:
    if arg.startswith("--socket="):
        sock = Path(arg.split("=", 1)[1])
if sock:
    sock.write_text("sock")
running = True
def stop(*_):
    global running
    running = False
signal.signal(signal.SIGTERM, stop)
while running:
    time.sleep(0.05)
""",
        )
        make_executable(
            mock_bin / "tailscale",
            f"""#!/usr/bin/env python3
import sys
with open({str(log_file)!r}, "a") as fh:
    fh.write("tailscale " + " ".join(sys.argv[1:]) + "\\n")
""",
        )

        env = {
            "PATH": f"{mock_bin}:{os.environ['PATH']}",
            "TS_STATE_DIR": str(state_dir),
            "TS_HOSTNAME": "gw-daytona-1",
            "TS_AUTHKEY_FILE": str(authkey),
            "TS_LOCAL_T3_PORT": "13783",
            "TS_LOCAL_SSH_PORT": "2222",
        }
        proc = subprocess.Popen([str(TAILSCALE_UP)], env=env)
        try:
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                if log_file.exists() and "serve --bg --tcp=22" in log_file.read_text():
                    break
                time.sleep(0.05)
            lines = log_file.read_text().splitlines()
            assert not authkey.exists(), "authkey file must be deleted immediately after tailscale up"
            assert stat.S_IMODE(state_dir.stat().st_mode) == 0o700, "state dir must be mode 0700"
            sock = state_dir / "tailscaled.sock"
            state_file = state_dir / "tailscaled.state"
            assert f"tailscaled --tun=userspace-networking --state={state_file} --socket={sock}" in lines
            assert (
                f"tailscale --socket={sock} up --hostname=gw-daytona-1 --accept-dns=false --auth-key=file:{authkey}"
                in lines
            )
            assert f"tailscale --socket={sock} serve --bg --tcp=3773 tcp://127.0.0.1:13783" in lines
            assert f"tailscale --socket={sock} serve --bg --tcp=22 tcp://127.0.0.1:2222" in lines
        finally:
            proc.send_signal(signal.SIGTERM)
            assert proc.wait(timeout=5) == 0


def test_desktop_offer_contract_and_rate_limit() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        state = root / "state"
        state.mkdir(mode=0o700)
        mock_bin = root / "bin"
        mock_bin.mkdir()

        # 1. Reject missing or wrong SSH_ORIGINAL_COMMAND
        for bad_cmd in ("", "list", "desktop --extra"):
            res = subprocess.run(
                [str(DESKTOP_OFFER)],
                env={"PATH": os.environ["PATH"], "DEVBOX_GATEWAY_STATE": str(state), "SSH_ORIGINAL_COMMAND": bad_cmd},
                capture_output=True,
                text=True,
            )
            assert res.returncode != 0, f"expected rejection for SSH_ORIGINAL_COMMAND={bad_cmd!r}"

        # 2. Setup gateway ts-hostname and assignments.sqlite
        (state / "ts-hostname").write_text("daytona-gw\n")
        db = state / "assignments.sqlite"
        with sqlite3.connect(db) as conn:
            conn.execute("CREATE TABLE assignments (manager TEXT PRIMARY KEY, sandbox TEXT UNIQUE NOT NULL, port INTEGER UNIQUE NOT NULL)")
            conn.execute("CREATE TABLE suspended (manager TEXT PRIMARY KEY)")
            conn.execute("INSERT INTO assignments VALUES ('alpha_1', 'sbx_alpha', 13784)")
            conn.execute("INSERT INTO assignments VALUES ('paired-box', 'sbx_paired', 13785)")
            conn.execute("INSERT INTO assignments VALUES ('expiring-box', 'sbx_expiring', 13786)")
            conn.execute("INSERT INTO assignments VALUES ('suspended-box', 'sbx_suspended', 13787)")
            conn.execute("INSERT INTO assignments VALUES ('broken-box', 'sbx_broken', 13788)")
            conn.execute("INSERT INTO suspended VALUES ('suspended-box')")

        far_future = (datetime.now(timezone.utc) + timedelta(days=20)).isoformat().replace("+00:00", "Z")
        soon = (datetime.now(timezone.utc) + timedelta(hours=12)).isoformat().replace("+00:00", "Z")

        # Mock local t3 (for gateway): no desktop sessions, returns `credential`
        make_executable(
            mock_bin / "t3",
            """#!/usr/bin/env python3
import json, os, sys
assert os.environ.get("T3CODE_HOME", "").endswith("/state/t3")
if sys.argv[1:] == ["auth", "session", "list", "--json"]:
    print(json.dumps([]))
elif sys.argv[1:] == ["auth", "pairing", "create", "--ttl", "5m", "--json"]:
    print(json.dumps({"credential": "GWCODE123"}))
else:
    sys.exit(2)
""",
        )

        # Mock daytona CLI (for workers)
        make_executable(
            mock_bin / "daytona",
            f"""#!/usr/bin/env python3
import json, sys
assert sys.argv[1:3] == ["sandbox", "exec"]
sbx = sys.argv[3]
assert sys.argv[4:6] == ["--", "t3"]
sub = sys.argv[6:]
if sbx == "sbx_broken":
    sys.exit(1)
if sub == ["auth", "session", "list", "--json"]:
    if sbx == "sbx_alpha":
        print(json.dumps([{{"client": {{"deviceType": "web", "ipAddress": "127.0.0.1"}}, "expiresAt": {far_future!r}}}]))
    elif sbx == "sbx_paired":
        # Userspace tailscale serve loopback IP counts as paired
        print(json.dumps([{{"client": {{"deviceType": "desktop", "ipAddress": "127.0.0.1"}}, "expiresAt": {far_future!r}}}]))
    elif sbx == "sbx_expiring":
        # Expires in < 2 days -> should re-offer
        print(json.dumps([{{"client": {{"deviceType": "desktop", "ipAddress": "100.64.0.9"}}, "expiresAt": {soon!r}}}]))
    else:
        sys.exit(1)
elif sub == ["auth", "pairing", "create", "--ttl", "5m", "--json"]:
    if sbx == "sbx_alpha":
        print(json.dumps({{"token": "ALPHATOKEN"}}))
    elif sbx == "sbx_expiring":
        print(json.dumps({{"credential": "RENEWCODE"}}))
    else:
        sys.exit(1)
else:
    sys.exit(2)
""",
        )

        base_env = {
            "PATH": f"{mock_bin}:{os.environ['PATH']}",
            "DEVBOX_GATEWAY_STATE": str(state),
            "DAYTONA_BIN": str(mock_bin / "daytona"),
            "TS_DOMAIN": "ratfish-drum.ts.net",
            "SSH_ORIGINAL_COMMAND": "desktop",
            "SSH_CONNECTION": "100.64.0.9 54321 127.0.0.1 2222",
        }

        res1 = subprocess.run([str(DESKTOP_OFFER)], env=base_env, capture_output=True, text=True, check=True)
        offers1 = json.loads(res1.stdout)
        assert offers1 == [
            {"name": "daytona-gw", "pairingUrl": "http://daytona-gw.ratfish-drum.ts.net:3773/pair#token=GWCODE123"},
            {"name": "alpha-1", "pairingUrl": "http://alpha-1.ratfish-drum.ts.net:3773/pair#token=ALPHATOKEN"},
            {"name": "expiring-box", "pairingUrl": "http://expiring-box.ratfish-drum.ts.net:3773/pair#token=RENEWCODE"},
        ], f"unexpected offers1: {offers1}"

        # Immediate second call for same client is rate-limited
        res2 = subprocess.run([str(DESKTOP_OFFER)], env=base_env, capture_output=True, text=True, check=True)
        assert json.loads(res2.stdout) == [], f"expected rate-limited empty list, got {res2.stdout}"

        # Different client IP gets offers immediately
        other_env = dict(base_env, SSH_CONNECTION="100.64.0.42 54322 127.0.0.1 2222")
        res3 = subprocess.run([str(DESKTOP_OFFER)], env=other_env, capture_output=True, text=True, check=True)
        offers3 = json.loads(res3.stdout)
        assert [o["name"] for o in offers3] == ["daytona-gw", "alpha-1", "expiring-box"]

        # Aging out the rate limit allows re-offer for original client
        offered_file = state / "desktop-offered.json"
        offered = json.loads(offered_file.read_text())
        offered["alpha-1 100.64.0.9"] = int((time.time() - 601) * 1000)
        offered_file.write_text(json.dumps(offered))
        res4 = subprocess.run([str(DESKTOP_OFFER)], env=base_env, capture_output=True, text=True, check=True)
        assert json.loads(res4.stdout) == [
            {"name": "alpha-1", "pairingUrl": "http://alpha-1.ratfish-drum.ts.net:3773/pair#token=ALPHATOKEN"},
        ]


def test_entrypoint_starts_tailscale() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        home = Path(tmp)
        mock_bin = home / "bin"
        mock_bin.mkdir()
        (home / ".config/devbox/enrollment").mkdir(parents=True)
        (home / ".config/devbox/ts-hostname").write_text("worker-abc\n")
        (home / ".config/devbox/enrollment/ts-authkey").write_text("tskey-worker-1\n")
        ts_record = home / "ts-called.json"

        make_executable(
            mock_bin / "tailscale-up",
            f"""#!/usr/bin/env python3
import json, os, sys
with open({str(ts_record)!r}, "w") as fh:
    json.dump({{
        "argv": sys.argv[1:],
        "TS_STATE_DIR": os.environ.get("TS_STATE_DIR"),
        "TS_HOSTNAME": os.environ.get("TS_HOSTNAME"),
        "TS_LOCAL_T3_PORT": os.environ.get("TS_LOCAL_T3_PORT"),
        "TS_AUTHKEY_FILE": os.environ.get("TS_AUTHKEY_FILE"),
    }}, fh)
""",
        )
        make_executable(mock_bin / "t3", "#!/bin/sh\nexit 0\n")

        env = {
            "HOME": str(home),
            "PATH": f"{mock_bin}:{os.environ['PATH']}",
        }
        subprocess.run([str(ENTRYPOINT), "serve"], env=env, check=True)
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and not ts_record.exists():
            time.sleep(0.05)
        data = json.loads(ts_record.read_text())
        assert data == {
            "argv": ["--supervise"],
            "TS_STATE_DIR": str(home / ".local/state/devbox/tailscale"),
            "TS_HOSTNAME": "worker-abc",
            "TS_LOCAL_T3_PORT": "3773",
            "TS_AUTHKEY_FILE": str(home / ".config/devbox/enrollment/ts-authkey"),
        }, f"unexpected tailscale-up invocation: {data}"


def test_gateway_serve_sets_t3_label_from_ts_hostname() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        gw_dir = root / "gateway"
        gw_dir.mkdir()
        mock_bin = root / "bin"
        mock_bin.mkdir()
        state = root / "state"
        state.mkdir(mode=0o700)
        (state / "ts-hostname").write_text("daytona-gateway\n")
        serve_copy = gw_dir / "serve"
        serve_copy.write_text(GATEWAY_SERVE.read_text())
        serve_copy.chmod(0o755)

        t3_record = root / "t3-env.json"
        make_executable(
            mock_bin / "t3",
            f"""#!/usr/bin/env python3
import json, os, signal, sys, time
with open({str(t3_record)!r}, "w") as fh:
    json.dump({{
        "argv": sys.argv[1:],
        "T3CODE_ENVIRONMENT_LABEL": os.environ.get("T3CODE_ENVIRONMENT_LABEL"),
    }}, fh)
running = True
def stop(*_):
    global running
    running = False
signal.signal(signal.SIGTERM, stop)
while running:
    time.sleep(0.05)
""",
        )
        make_executable(
            root / "tailscale-up",
            """#!/usr/bin/env python3
import signal, time
running = True
def stop(*_):
    global running
    running = False
signal.signal(signal.SIGTERM, stop)
while running:
    time.sleep(0.05)
""",
        )

        env = {
            "HOME": str(root),
            "PATH": os.environ["PATH"],
            "DEVBOX_GATEWAY_STATE": str(state),
            "GATEWAY_PORT": "16391",
            "EDGE_PORT": "16392",
        }
        proc = subprocess.Popen([str(serve_copy)], env=env)
        try:
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline and not t3_record.exists():
                time.sleep(0.05)
            assert t3_record.exists(), "gateway/serve did not launch t3"
            data = json.loads(t3_record.read_text())
            assert data["T3CODE_ENVIRONMENT_LABEL"] == "daytona-gateway", f"unexpected t3 env: {data}"
            assert data["argv"][:2] == ["serve", "--host"], f"unexpected t3 argv: {data}"
        finally:
            proc.send_signal(signal.SIGTERM)
            proc.wait(timeout=5)


def main() -> int:
    test_tailscale_up_validation()
    test_tailscale_up_lifecycle()
    test_desktop_offer_contract_and_rate_limit()
    test_entrypoint_starts_tailscale()
    test_gateway_serve_sets_t3_label_from_ts_hostname()
    print("Daytona Tailscale & desktop-offer offline tests passed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
