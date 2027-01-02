#!/usr/bin/env python3
"""Unit and integration tests for gateway/control, gateway/gate, and serve lifecycle done cleanup."""
import ast
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import pwd
import shutil
import socket
import sqlite3
import stat
import subprocess as sp
import sys
import tempfile
import threading
import time

REPO_ROOT = Path(__file__).resolve().parents[1]
DAYTONA_DIR = REPO_ROOT / "scripts/daytona"


def pick_free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def write_exec(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    os.chmod(path, 0o755)


def http_req_raw(port: int, method: str, path: str, body: dict | None = None, headers: dict | None = None):
    hdrs = dict(headers or {})
    raw = None
    if body is not None:
        raw = json.dumps(body).encode("utf-8")
        hdrs["Content-Type"] = "application/json"
        hdrs["Content-Length"] = str(len(raw))
    conn = HTTPConnection("127.0.0.1", port, timeout=10)
    try:
        conn.request(method, path, body=raw, headers=hdrs)
        res = conn.getresponse()
        data = res.read().decode("utf-8")
        return res.status, dict(res.getheaders()), data
    finally:
        conn.close()


def http_req(port: int, method: str, path: str, body: dict | None = None, headers: dict | None = None):
    status, _, data = http_req_raw(port, method, path, body=body, headers=headers)
    return status, json.loads(data) if data.strip() else None


def wait_job(port: int, job_id: str, auth_headers: dict, timeout: float = 10.0) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        status, body = http_req(port, "GET", f"/control/jobs/{job_id}", headers=auth_headers)
        assert status == 200, (status, body)
        if body["status"] != "running":
            return body
        time.sleep(0.1)
    raise AssertionError(f"Job {job_id} did not finish in time")


def setup_fake_root(tmp: Path) -> tuple[Path, Path, Path]:
    root = tmp / "gateway-root"
    state = tmp / "state"
    log_dir = tmp / "logs"
    (root / "gateway").mkdir(parents=True)
    (root / "manager").mkdir(parents=True)
    (root / "bin").mkdir(parents=True)
    state.mkdir(mode=0o700)
    os.chmod(state, 0o700)
    log_dir.mkdir(parents=True)

    for rel in ("gateway/control", "gateway/gate", "gateway/serve"):
        shutil.copy2(DAYTONA_DIR / rel, root / rel)
        os.chmod(root / rel, 0o755)

    # Fake desktop-offer
    write_exec(
        root / "gateway/desktop-offer",
        """#!/usr/bin/python3
import json, os
print(json.dumps([{"name": "gw-test", "cmd": os.environ.get("SSH_ORIGINAL_COMMAND")}]))
""",
    )

    # Fake manager/provision
    write_exec(
        root / "manager/provision",
        f"""#!/usr/bin/python3
import json, os, sqlite3, sys, time
from pathlib import Path

log_file = Path({str(log_dir / "provision.jsonl")!r})
state = Path(os.environ["DEVBOX_GATEWAY_STATE"])
args = sys.argv[1:]
entry = {{
    "args": args,
    "image": os.environ.get("DEVBOX_DAYTONA_IMAGE"),
    "ts_hostname": os.environ.get("DEVBOX_TS_HOSTNAME"),
    "provision_json": os.environ.get("DEVBOX_PROVISION_JSON"),
    "join_inputs_dir": os.environ.get("DEVBOX_JOIN_INPUTS_DIR"),
    "has_api_key": "DAYTONA_API_KEY" in os.environ,
}}
with log_file.open("a") as fh:
    fh.write(json.dumps(entry) + "\\n")

if os.environ.get("FAKE_SLOW_PROVISION"):
    time.sleep(0.5)

if args[0] == "--resume":
    manager = args[1]
    sid = f"sbx_resumed_{{manager}}"
    port = 21111
else:
    manager = args[0]
    sid = f"sbx_{{manager.replace('-', '_')}}"
    port = 21000 + (abs(hash(manager)) % 1000)

browser_url = f"https://3773-{{port:04x}}-abcd.ric-1.daytonaproxy03.net"
with sqlite3.connect(state / "assignments.sqlite") as conn:
    conn.execute("CREATE TABLE IF NOT EXISTS assignments (manager TEXT PRIMARY KEY, sandbox TEXT UNIQUE NOT NULL, port INTEGER UNIQUE NOT NULL, browser_url TEXT)")
    cols = {{row[1] for row in conn.execute("PRAGMA table_info(assignments)").fetchall()}}
    if "browser_url" not in cols:
        conn.execute("ALTER TABLE assignments ADD COLUMN browser_url TEXT")
    conn.execute("CREATE TABLE IF NOT EXISTS reservations (manager TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, port INTEGER UNIQUE NOT NULL, sandbox TEXT UNIQUE, phase TEXT NOT NULL)")
    conn.execute("INSERT OR REPLACE INTO assignments (manager, sandbox, port, browser_url) VALUES (?, ?, ?, ?)", (manager, sid, port, browser_url))
    conn.execute("INSERT OR REPLACE INTO reservations VALUES (?, ?, ?, ?, 'ready')", (manager, "mgr-" + manager, port, sid))

print(json.dumps({{"manager": manager, "sandboxId": sid, "port": port, "projectId": "proj-" + manager, "browserUrl": browser_url}}))
""",
    )

    # Fake bin/t3
    write_exec(
        root / "bin/t3",
        f"""#!/usr/bin/python3
import json, os, sqlite3, sys
from pathlib import Path

state = Path(os.environ["DEVBOX_GATEWAY_STATE"])
log_file = Path({str(log_dir / "t3.jsonl")!r})
args = sys.argv[1:]
with log_file.open("a") as fh:
    fh.write(json.dumps(args) + "\\n")

if args == ["environment", "list", "--json"]:
    envs = []
    static_envs = state / "fake-t3-envs.json"
    if static_envs.is_file():
        envs = json.loads(static_envs.read_text(encoding="utf-8"))
    else:
        db = state / "assignments.sqlite"
        if db.is_file():
            with sqlite3.connect(db) as conn:
                if conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='assignments'").fetchone():
                    for manager, sandbox, port in conn.execute("SELECT manager, sandbox, port FROM assignments").fetchall():
                        envs.append({{
                            "environmentId": f"env-{{manager}}",
                            "label": f"devbox-{{manager}}",
                            "urls": [f"http://127.0.0.1:{{port}}"],
                            "expiresAt": "2030-01-01T00:00:00Z",
                        }})
    print(json.dumps(envs))
    sys.exit(0)

if len(args) == 3 and args[:2] == ["environment", "unlink"]:
    sys.exit(0)

sys.exit(1)
""",
    )

    # Fake bin/daytona
    write_exec(
        root / "bin/daytona",
        f"""#!/usr/bin/python3
import json, sys
from pathlib import Path

args = sys.argv[1:]
with Path({str(log_dir / "daytona.jsonl")!r}).open("a") as fh:
    fh.write(json.dumps(args) + "\\n")
if len(args) >= 4 and args[:3] == ["sandbox", "port", "unexpose"]:
    if Path({str(log_dir / "fail-unexpose.flag")!r}).is_file():
        sys.exit(1)
    sys.exit(0)
if len(args) >= 4 and args[:2] == ["sandbox", "get"]:
    sid = args[2]
    manager = Path({str(log_dir / "daytona-manager.txt")!r}).read_text().strip() if Path({str(log_dir / "daytona-manager.txt")!r}).is_file() else "alpha-1"
    print(json.dumps({{
        "id": sid,
        "status": "running",
        "labels": {{"managed_by": "devbox", "manager_id": manager, "request_id": manager}},
    }}))
    sys.exit(0)

if len(args) >= 5 and args[:2] == ["sandbox", "exec"]:
    cmd = args[4:]
    if cmd == ["archive-agent", "status"]:
        print(json.dumps({{"healthy": True, "state": "ok"}}))
        sys.exit(0)
    if cmd[:2] == ["sh", "-c"]:
        print("t3Ready=1\\nclaude=1\\ncodex=1\\ngh=1\\nop=1")
        sys.exit(0)
    if cmd == ["devbox", "check-active"]:
        sys.exit(0)

sys.exit(0)
""",
    )

    # Seed private runner.key (0600) so serve lifecycle loads DAYTONA_API_KEY
    runner_key = state / "runner.key"
    runner_key.write_text("fake-daytona-runner-key\n", encoding="utf-8")
    os.chmod(runner_key, 0o600)

    # Fake devbox CLI (invoked by serve lifecycle)
    write_exec(
        root / "devbox",
        f"""#!/usr/bin/python3
import json, os, sys
from pathlib import Path

if not os.environ.get("DAYTONA_API_KEY"):
    sys.stderr.write("Set DAYTONA_API_KEY on the cloud runner\\n")
    sys.exit(1)
log_file = Path({str(log_dir / "devbox.jsonl")!r})
with log_file.open("a") as fh:
    fh.write(json.dumps(sys.argv[1:]) + "\\n")
sys.exit(0)
""",
    )

    return root, state, log_dir


def test_control_and_gate() -> None:
    with tempfile.TemporaryDirectory(prefix="devbox-ctrl-test-") as td:
        tmp = Path(td)
        root, state, log_dir = setup_fake_root(tmp)
        control_port = pick_free_port()

        secret = "super-secret-internal-control-key-do-not-leak"
        key_path = state / "control-internal.key"
        key_path.write_text(secret + "\n", encoding="utf-8")
        os.chmod(key_path, 0o600)

        (state / "approved-image").write_text("img_test_approved_01\n", encoding="utf-8")
        (state / "policy.json").write_text(
            json.dumps({"allowed_repos": ["aomi", "product-mono"], "max_managers": 2, "max_creates_per_hour": 2}),
            encoding="utf-8",
        )
        join_dir = state / "join-inputs"
        join_dir.mkdir(mode=0o700)

        env = {
            **os.environ,
            "DEVBOX_GATEWAY_STATE": str(state),
            "CONTROL_PORT": str(control_port),
            "CONTROL_LINK_TIMEOUT_SEC": "5",
            "CONTROL_LINK_POLL_SEC": "0.1",
            "PATH": f"{root / 'bin'}:{os.environ.get('PATH', '/usr/bin:/bin')}",
        }
        proc = sp.Popen(
            [str(root / "gateway/control")],
            env=env,
            stdin=sp.DEVNULL,
            stdout=sp.PIPE,
            stderr=sp.PIPE,
        )
        try:
            # Wait for listener
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                with socket.socket() as s:
                    if s.connect_ex(("127.0.0.1", control_port)) == 0:
                        break
                time.sleep(0.05)
            else:
                raise AssertionError("control daemon did not start")

            auth = {"X-Devbox-Control-Auth": secret, "X-Devbox-Verified-Caller": "dottie"}

            # 1. Auth rejection
            st, _ = http_req(control_port, "GET", "/control/managers")
            assert st == 401, st
            st, _ = http_req(control_port, "GET", "/control/managers", headers={"X-Devbox-Control-Auth": "wrong"})
            assert st == 401, st

            # Empty key -> 503
            key_path.write_text("", encoding="utf-8")
            st, _ = http_req(control_port, "GET", "/control/managers", headers=auth)
            assert st == 503, st
            key_path.write_text(secret + "\n", encoding="utf-8")

            # 2. Validation rejections
            for bad_payload in [
                {"manager": "gateway", "repo": "aomi", "branch": "main"},
                {"manager": "BAD_NAME", "repo": "aomi", "branch": "main"},
                {"manager": "alpha-1", "repo": "evil-repo", "branch": "main"},
                {"manager": "alpha-1", "repo": "aomi", "branch": "HEAD"},
                {"manager": "alpha-1", "repo": "aomi", "branch": "bad..ref"},
            ]:
                st, _ = http_req(control_port, "POST", "/control/provision", bad_payload, auth)
                assert st == 400, (bad_payload, st)

            # 3. Valid provision + receipt + post-link verification
            st, res = http_req(
                control_port,
                "POST",
                "/control/provision",
                {"manager": "alpha-1", "repo": "aomi", "branch": "main", "idempotencyKey": "idem-alpha-1"},
                auth,
            )
            assert st == 202, (st, res)
            assert res["manager"] == "alpha-1"
            assert res["status"] == "running"
            assert res["pollAfterMs"] == 3000
            job_id = res["jobId"]

            done_job = wait_job(control_port, job_id, auth)
            assert done_job["status"] == "succeeded", done_job
            assert done_job["phase"] == "ready", done_job
            receipt = done_job["receipt"]
            assert receipt["manager"] == "alpha-1"
            assert receipt["sandboxId"] == "sbx_alpha_1"
            assert receipt["t3EnvironmentId"] == "env-alpha-1"
            assert receipt["tsHostname"] == "devbox-alpha-1"
            assert receipt["browserUrl"].startswith("https://3773-") and receipt["browserUrl"].endswith(".ric-1.daytonaproxy03.net"), receipt
            assert receipt["archive"]["healthy"] is True
            assert receipt["providers"]["t3Ready"] is True

            prov_logs = [json.loads(line) for line in (log_dir / "provision.jsonl").read_text().splitlines()]
            assert len(prov_logs) == 1
            assert prov_logs[0]["args"] == ["alpha-1", "aomi", "main"]
            assert prov_logs[0]["image"] == "img_test_approved_01"
            assert prov_logs[0]["ts_hostname"] == "devbox-alpha-1"
            assert prov_logs[0]["provision_json"] == "1"
            assert prov_logs[0]["join_inputs_dir"] == str(join_dir)
            assert prov_logs[0]["has_api_key"] is False

            # 4. Idempotency hit returns same jobId without re-running provision
            st, res2 = http_req(
                control_port,
                "POST",
                "/control/provision",
                {"manager": "alpha-1", "repo": "aomi", "branch": "main", "idempotencyKey": "idem-alpha-1"},
                auth,
            )
            assert st == 202 and res2["jobId"] == job_id, (st, res2)
            assert len((log_dir / "provision.jsonl").read_text().splitlines()) == 1

            # Idempotency conflict (different manager)
            st, _ = http_req(
                control_port,
                "POST",
                "/control/provision",
                {"manager": "beta-2", "repo": "aomi", "branch": "main", "idempotencyKey": "idem-alpha-1"},
                auth,
            )
            assert st == 409, st

            # 5. Second manager succeeds, third hits max_managers=2 quota
            st, res_b = http_req(
                control_port,
                "POST",
                "/control/provision",
                {"manager": "beta-2", "repo": "product-mono", "branch": "feat/test"},
                auth,
            )
            assert st == 202, (st, res_b)
            done_b = wait_job(control_port, res_b["jobId"], auth)
            assert done_b["status"] == "succeeded", done_b

            st, err_q = http_req(
                control_port,
                "POST",
                "/control/provision",
                {"manager": "gamma-3", "repo": "aomi", "branch": "main"},
                auth,
            )
            assert st == 429, (st, err_q)

            # Raise max_managers to 10 -> now hits max_creates_per_hour=2
            (state / "policy.json").write_text(
                json.dumps({"allowed_repos": ["aomi", "product-mono"], "max_managers": 10, "max_creates_per_hour": 2}),
                encoding="utf-8",
            )
            st, err_hr = http_req(
                control_port,
                "POST",
                "/control/provision",
                {"manager": "gamma-3", "repo": "aomi", "branch": "main"},
                auth,
            )
            assert st == 429, (st, err_hr)

            # 6. Provision resume
            st, res_r = http_req(control_port, "POST", "/control/provision/resume", {"manager": "alpha-1"}, auth)
            assert st == 202, (st, res_r)
            done_r = wait_job(control_port, res_r["jobId"], auth)
            assert done_r["status"] == "succeeded", done_r

            # 7. GET /control/managers (JSON + HTML fleet picker)
            st, mgrs = http_req(control_port, "GET", "/control/managers", headers=auth)
            assert st == 200, (st, mgrs)
            names = [m["manager"] for m in mgrs["managers"]]
            assert names == ["alpha-1", "beta-2"], mgrs
            assert mgrs["managers"][0]["t3EnvironmentId"] == "env-alpha-1"
            assert mgrs["managers"][0]["browserUrl"] == "https://3773-5277-abcd.ric-1.daytonaproxy03.net", mgrs

            st_html, hdrs_html, body_html = http_req_raw(control_port, "GET", "/control/managers?format=html", headers=auth)
            assert st_html == 200, (st_html, body_html)
            hdrs_lower = {k.lower(): v for k, v in hdrs_html.items()}
            assert "text/html" in hdrs_lower.get("content-type", ""), hdrs_lower
            assert hdrs_lower.get("cache-control") == "no-store", hdrs_lower
            assert "default-src 'none'" in hdrs_lower.get("content-security-policy", ""), hdrs_lower
            assert 'href="https://3773-5277-abcd.ric-1.daytonaproxy03.net"' in body_html, body_html
            assert secret not in body_html, "Secret leaked into HTML fleet picker!"

            # Arbitrary query params remain 404
            st_bad_q, _ = http_req(control_port, "GET", "/control/managers?format=xml", headers=auth)
            assert st_bad_q == 404, st_bad_q

            # XSS escape & unsafe browser_url rejection in HTML fleet picker
            with sqlite3.connect(state / "assignments.sqlite") as conn:
                conn.execute(
                    "INSERT INTO assignments (manager, sandbox, port, browser_url) VALUES (?, ?, ?, ?)",
                    ('xss<script>"1', "sbx_xss<b>1</b>", 29999, "javascript:alert(1)"),
                )
            try:
                st_xss, _, body_xss = http_req_raw(control_port, "GET", "/control/managers?format=html", headers=auth)
                assert st_xss == 200, st_xss
                assert "<script>" not in body_xss and "<b>1</b>" not in body_xss, body_xss
                assert "&lt;script&gt;&quot;1" in body_xss, body_xss
                assert "javascript:alert" not in body_xss, body_xss
            finally:
                with sqlite3.connect(state / "assignments.sqlite") as conn:
                    conn.execute("DELETE FROM assignments WHERE port=29999")

            # 8. Unknown job -> 404; unknown manager lifecycle -> 404
            st, _ = http_req(control_port, "GET", "/control/jobs/" + "a" * 32, headers=auth)
            assert st == 404, st
            st, _ = http_req(control_port, "POST", "/control/managers/nope-1/stop", {}, auth)
            assert st == 404, st

            # 8b. Lifecycle via control daemon (stop & done --keep, resolved by slug and sbx_*)
            def ack_all_drains(stop_ev: threading.Event) -> None:
                while not stop_ev.is_set():
                    try:
                        with sqlite3.connect(state / "assignments.sqlite") as conn:
                            if conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='drain'").fetchone():
                                conn.execute("UPDATE drain SET closed=1 WHERE closed=0")
                    except sqlite3.Error:
                        pass
                    time.sleep(0.05)

            (log_dir / "daytona-manager.txt").write_text("alpha-1", encoding="utf-8")
            drain_ev = threading.Event()
            drain_t = threading.Thread(target=ack_all_drains, args=(drain_ev,), daemon=True)
            drain_t.start()
            try:
                st, stop_res = http_req(control_port, "POST", "/control/managers/alpha-1/stop", {}, auth)
                assert st == 202 and stop_res["sandboxId"] == "sbx_resumed_alpha-1" and stop_res["pollAfterMs"] == 2000, (st, stop_res)
                stop_job = wait_job(control_port, stop_res["jobId"], auth)
                assert stop_job["status"] == "succeeded", stop_job

                st, resume_res = http_req(control_port, "POST", "/control/managers/sbx_resumed_alpha-1/resume", {}, auth)
                assert st == 202 and resume_res["manager"] == "alpha-1", (st, resume_res)
                resume_job = wait_job(control_port, resume_res["jobId"], auth)
                assert resume_job["status"] == "succeeded", resume_job

                st, done_keep_res = http_req(control_port, "POST", "/control/managers/alpha-1/done", {"keep": True}, auth)
                assert st == 202, (st, done_keep_res)
                done_keep_job = wait_job(control_port, done_keep_res["jobId"], auth)
                assert done_keep_job["status"] == "succeeded", done_keep_job
            finally:
                drain_ev.set()
                drain_t.join(timeout=2)

            devbox_calls = [json.loads(ln) for ln in (log_dir / "devbox.jsonl").read_text().splitlines()]
            assert ["stop", "sbx_resumed_alpha-1"] in devbox_calls, devbox_calls
            assert ["resume", "sbx_resumed_alpha-1"] in devbox_calls, devbox_calls
            assert ["done", "sbx_resumed_alpha-1", "--yes", "--keep"] in devbox_calls, devbox_calls

            # 9. Test gateway/gate SSH dispatcher (fail-closed)
            gate_base_env = {k: v for k, v in env.items() if k not in ("DEVBOX_SSH_ROLE", "DEVBOX_CALLER")}

            # (a) Unset DEVBOX_SSH_ROLE defaults to desktop: allows desktop, REJECTS control managers
            r = sp.run(
                [str(root / "gateway/gate")],
                env={**gate_base_env, "SSH_ORIGINAL_COMMAND": "desktop"},
                capture_output=True,
                text=True,
                check=False,
            )
            assert r.returncode == 0, r.stderr
            assert json.loads(r.stdout)[0]["name"] == "gw-test"

            r = sp.run(
                [str(root / "gateway/gate")],
                env={**gate_base_env, "SSH_ORIGINAL_COMMAND": "control managers"},
                capture_output=True,
                text=True,
                check=False,
            )
            assert r.returncode == 1

            # Explicit desktop role allows desktop and blocks control commands
            r = sp.run(
                [str(root / "gateway/gate")],
                env={**gate_base_env, "SSH_ORIGINAL_COMMAND": "desktop", "DEVBOX_SSH_ROLE": "desktop"},
                capture_output=True,
                text=True,
                check=False,
            )
            assert r.returncode == 0, r.stderr
            assert json.loads(r.stdout)[0]["name"] == "gw-test"

            r = sp.run(
                [str(root / "gateway/gate")],
                env={**gate_base_env, "SSH_ORIGINAL_COMMAND": "control managers", "DEVBOX_SSH_ROLE": "desktop", "DEVBOX_CALLER": "mac-admin"},
                capture_output=True,
                text=True,
                check=False,
            )
            assert r.returncode == 1

            # (b) DEVBOX_SSH_ROLE=control without DEVBOX_CALLER (or invalid caller) REJECTS control managers
            r = sp.run(
                [str(root / "gateway/gate")],
                env={**gate_base_env, "SSH_ORIGINAL_COMMAND": "control managers", "DEVBOX_SSH_ROLE": "control"},
                capture_output=True,
                text=True,
                check=False,
            )
            assert r.returncode == 1

            r = sp.run(
                [str(root / "gateway/gate")],
                env={**gate_base_env, "SSH_ORIGINAL_COMMAND": "control managers", "DEVBOX_SSH_ROLE": "control", "DEVBOX_CALLER": "BAD_CALLER"},
                capture_output=True,
                text=True,
                check=False,
            )
            assert r.returncode == 1

            # (c) DEVBOX_SSH_ROLE=control + valid DEVBOX_CALLER=mac-admin succeeds
            gate_control_env = {**gate_base_env, "DEVBOX_SSH_ROLE": "control", "DEVBOX_CALLER": "mac-admin"}
            r = sp.run(
                [str(root / "gateway/gate")],
                env={**gate_control_env, "SSH_ORIGINAL_COMMAND": "control managers"},
                capture_output=True,
                text=True,
                check=False,
            )
            assert r.returncode == 0, r.stderr
            assert len(json.loads(r.stdout)["managers"]) == 2

            # control job via gate
            r = sp.run(
                [str(root / "gateway/gate")],
                env={**gate_control_env, "SSH_ORIGINAL_COMMAND": f"control job {job_id}"},
                capture_output=True,
                text=True,
                check=False,
            )
            assert r.returncode == 0, r.stderr
            assert json.loads(r.stdout)["jobId"] == job_id

            # arbitrary command rejected even with control role
            r = sp.run(
                [str(root / "gateway/gate")],
                env={**gate_control_env, "SSH_ORIGINAL_COMMAND": "cat /etc/passwd"},
                capture_output=True,
                text=True,
                check=False,
            )
            assert r.returncode == 1

            # prepare_sshd() includes strictly-scoped PermitUserEnvironment
            serve_src = (root / "gateway/serve").read_text(encoding="utf-8")
            assert '"PermitUserEnvironment DEVBOX_SSH_ROLE,DEVBOX_CALLER"' in serve_src

            # 10. Audit log checks (0600, valid JSONL, zero secrets)
            audit_path = state / "gate-audit.jsonl"
            assert audit_path.is_file()
            assert (audit_path.stat().st_mode & 0o777) == 0o600
            audit_text = audit_path.read_text(encoding="utf-8")
            assert secret not in audit_text, "Secret leaked into audit log!"
            audit_rows = [json.loads(ln) for ln in audit_text.splitlines() if ln.strip()]
            assert len(audit_rows) >= 5
            assert any(row.get("caller") == "mac-admin" for row in audit_rows)

            # 11. Unsafe join-inputs (world-readable file 0644 or dir 0755) rejected by control
            (state / "policy.json").write_text(
                json.dumps({"allowed_repos": ["aomi", "product-mono"], "max_managers": 10, "max_creates_per_hour": 10}),
                encoding="utf-8",
            )
            prov_before = len((log_dir / "provision.jsonl").read_text().splitlines())
            unsafe_file = join_dir / "gh-token"
            unsafe_file.write_text("fixture-gh-token\n", encoding="utf-8")
            os.chmod(unsafe_file, 0o644)
            st, err_body = http_req(
                control_port,
                "POST",
                "/control/provision",
                {"manager": "unsafe-file-1", "repo": "aomi", "branch": "main"},
                auth,
            )
            assert st == 503, (st, err_body)
            os.chmod(unsafe_file, 0o600)

            os.chmod(join_dir, 0o755)
            st, err_body = http_req(
                control_port,
                "POST",
                "/control/provision",
                {"manager": "unsafe-dir-1", "repo": "aomi", "branch": "main"},
                auth,
            )
            assert st == 503, (st, err_body)
            os.chmod(join_dir, 0o700)
            prov_after = len((log_dir / "provision.jsonl").read_text().splitlines())
            assert prov_after == prov_before, "unsafe join-inputs must never invoke provision"

        finally:
            proc.terminate()
            proc.wait(timeout=5)
    print("Control daemon and gate tests passed")


def test_serve_lifecycle_done_cleanup() -> None:
    with tempfile.TemporaryDirectory(prefix="devbox-serve-done-") as td:
        tmp = Path(td)
        root, state, log_dir = setup_fake_root(tmp)
        db_path = state / "assignments.sqlite"

        def seed_manager(manager: str, sid: str, port: int) -> None:
            (log_dir / "daytona-manager.txt").write_text(manager, encoding="utf-8")
            with sqlite3.connect(db_path) as conn:
                conn.execute("CREATE TABLE IF NOT EXISTS assignments (manager TEXT PRIMARY KEY, sandbox TEXT UNIQUE NOT NULL, port INTEGER UNIQUE NOT NULL)")
                conn.execute("CREATE TABLE IF NOT EXISTS reservations (manager TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, port INTEGER UNIQUE NOT NULL, sandbox TEXT UNIQUE, phase TEXT NOT NULL)")
                conn.execute("CREATE TABLE IF NOT EXISTS enrollment_plans (manager TEXT PRIMARY KEY, image TEXT NOT NULL, repo TEXT NOT NULL, branch TEXT NOT NULL)")
                conn.execute("CREATE TABLE IF NOT EXISTS suspended (manager TEXT PRIMARY KEY)")
                conn.execute("CREATE TABLE IF NOT EXISTS drain (manager TEXT PRIMARY KEY, ticket TEXT, closed INTEGER)")
                conn.execute("INSERT OR REPLACE INTO assignments (manager, sandbox, port) VALUES (?, ?, ?)", (manager, sid, port))
                conn.execute("INSERT OR REPLACE INTO reservations VALUES (?, ?, ?, ?, 'ready')", (manager, "mgr-" + manager, port, sid))
                conn.execute("INSERT OR REPLACE INTO enrollment_plans VALUES (?, 'img_1', 'aomi', 'main')", (manager,))

        def ack_drain_bg(manager: str, stop_ev: threading.Event) -> None:
            while not stop_ev.is_set():
                try:
                    with sqlite3.connect(db_path) as conn:
                        conn.execute("UPDATE drain SET closed=1 WHERE manager=? AND closed=0", (manager,))
                except sqlite3.Error:
                    pass
                time.sleep(0.05)

        env = {
            **os.environ,
            "DEVBOX_GATEWAY_STATE": str(state),
            "PATH": f"{root / 'bin'}:{os.environ.get('PATH', '/usr/bin:/bin')}",
        }

        # Case 0: serve add migrates legacy 3-column assignments table, persists browser_url, rejects invalid URLs
        legacy_port = pick_free_port()
        with sqlite3.connect(db_path) as conn:
            conn.execute("CREATE TABLE assignments (manager TEXT PRIMARY KEY, sandbox TEXT UNIQUE NOT NULL, port INTEGER UNIQUE NOT NULL)")
            conn.execute("CREATE TABLE reservations (manager TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, port INTEGER UNIQUE NOT NULL, sandbox TEXT UNIQUE, phase TEXT NOT NULL)")
            conn.execute("INSERT INTO reservations VALUES ('mig-1', 'mgr-mig-1', ?, 'sbx_mig_1', 'ready')", (legacy_port,))
        r_bad_url = sp.run(
            [str(root / "gateway/serve"), "add", "mig-1", "sbx_mig_1", str(legacy_port), "https://3773-abc.ric-1.daytonaproxy03.net?daytona_token=x"],
            env=env, capture_output=True, text=True, check=False,
        )
        assert r_bad_url.returncode != 0, "Signed browser URL must be rejected by serve add"
        r_mig = sp.run(
            [str(root / "gateway/serve"), "add", "mig-1", "sbx_mig_1", str(legacy_port), "https://3773-abc123.ric-1.daytonaproxy03.net/"],
            env=env, capture_output=True, text=True, check=False,
        )
        assert r_mig.returncode == 0, (r_mig.stdout, r_mig.stderr)
        with sqlite3.connect(db_path) as conn:
            row = conn.execute("SELECT browser_url FROM assignments WHERE manager='mig-1'").fetchone()
            assert row == ("https://3773-abc123.ric-1.daytonaproxy03.net",), row

        # Case 1: lifecycle done --yes (NOT --keep) -> best-effort unexpose 3773 + cleans up SQLite + unlinks T3
        free_port = pick_free_port()
        seed_manager("clean-1", "sbx_clean_1", free_port)
        (state / "fake-t3-envs.json").write_text(
            json.dumps([{
                "environmentId": "env-clean-1",
                "label": "devbox-clean-1",
                "urls": [f"http://127.0.0.1:{free_port}"],
                "expiresAt": "2030-01-01T00:00:00Z",
            }]),
            encoding="utf-8",
        )
        stop_ev = threading.Event()
        t = threading.Thread(target=ack_drain_bg, args=("clean-1", stop_ev), daemon=True)
        t.start()
        try:
            r = sp.run(
                [str(root / "gateway/serve"), "lifecycle", "done", "sbx_clean_1", "--yes"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
        finally:
            stop_ev.set()
            t.join(timeout=2)
        assert r.returncode == 0, (r.stdout, r.stderr)

        with sqlite3.connect(db_path) as conn:
            for tbl in ("assignments", "reservations", "enrollment_plans", "suspended", "drain"):
                cnt = conn.execute(f"SELECT COUNT(*) FROM {tbl} WHERE manager='clean-1'").fetchone()[0]
                assert cnt == 0, f"Row left in {tbl}"

        daytona_calls = [json.loads(ln) for ln in (log_dir / "daytona.jsonl").read_text().splitlines()]
        assert ["sandbox", "port", "unexpose", "sbx_clean_1", "3773"] in daytona_calls, daytona_calls

        t3_calls = [json.loads(ln) for ln in (log_dir / "t3.jsonl").read_text().splitlines()]
        assert ["environment", "unlink", "env-clean-1"] in t3_calls, t3_calls

        # Case 1b: lifecycle stop calls best-effort port unexpose 3773 even when unexpose exits non-zero
        (log_dir / "daytona.jsonl").unlink()
        (log_dir / "fail-unexpose.flag").write_text("1", encoding="utf-8")
        stop_port = pick_free_port()
        seed_manager("stop-1", "sbx_stop_1", stop_port)
        stop_ev_s = threading.Event()
        ts = threading.Thread(target=ack_drain_bg, args=("stop-1", stop_ev_s), daemon=True)
        ts.start()
        try:
            rs = sp.run(
                [str(root / "gateway/serve"), "lifecycle", "stop", "sbx_stop_1"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
        finally:
            stop_ev_s.set()
            ts.join(timeout=2)
            (log_dir / "fail-unexpose.flag").unlink()
        assert rs.returncode == 0, (rs.stdout, rs.stderr)
        daytona_calls_stop = [json.loads(ln) for ln in (log_dir / "daytona.jsonl").read_text().splitlines()]
        assert ["sandbox", "port", "unexpose", "sbx_stop_1", "3773"] in daytona_calls_stop, daytona_calls_stop

        # Case 2: lifecycle done --yes --keep -> preserves SQLite rows & does NOT unlink T3
        (log_dir / "t3.jsonl").unlink()
        free_port2 = pick_free_port()
        seed_manager("keep-1", "sbx_keep_1", free_port2)
        stop_ev2 = threading.Event()
        t2 = threading.Thread(target=ack_drain_bg, args=("keep-1", stop_ev2), daemon=True)
        t2.start()
        try:
            r2 = sp.run(
                [str(root / "gateway/serve"), "lifecycle", "done", "sbx_keep_1", "--yes", "--keep"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
        finally:
            stop_ev2.set()
            t2.join(timeout=2)
        assert r2.returncode == 0, (r2.stdout, r2.stderr)

        with sqlite3.connect(db_path) as conn:
            assert conn.execute("SELECT COUNT(*) FROM assignments WHERE manager='keep-1'").fetchone()[0] == 1
            assert conn.execute("SELECT COUNT(*) FROM reservations WHERE manager='keep-1'").fetchone()[0] == 1
        assert not (log_dir / "t3.jsonl").exists(), "t3 unlink must not run on done --keep"

        # Case 3: Missing root/devbox binary fails BEFORE touching suspended or drain
        free_port3 = pick_free_port()
        seed_manager("nodrv-1", "sbx_nodrv_1", free_port3)
        (root / "devbox").unlink()
        r3 = sp.run(
            [str(root / "gateway/serve"), "lifecycle", "stop", "sbx_nodrv_1"],
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
        assert r3.returncode != 0
        assert "Gateway devbox runtime unavailable" in r3.stderr, r3.stderr
        with sqlite3.connect(db_path) as conn:
            assert conn.execute("SELECT COUNT(*) FROM suspended WHERE manager='nodrv-1'").fetchone()[0] == 0
            assert conn.execute("SELECT COUNT(*) FROM drain WHERE manager='nodrv-1'").fetchone()[0] == 0

        # Case 4: bun-based root/devbox without bun on PATH fails BEFORE touching suspended or drain
        write_exec(root / "devbox", "#!/usr/bin/env bun\nconsole.log('hi')\n")
        env_no_bun = {**env, "PATH": "/nonexistent-empty-path"}
        r4 = sp.run(
            [str(root / "gateway/serve"), "lifecycle", "stop", "sbx_nodrv_1"],
            env=env_no_bun,
            capture_output=True,
            text=True,
            check=False,
        )
        assert r4.returncode != 0
        assert "Gateway devbox runtime unavailable" in r4.stderr, r4.stderr
        with sqlite3.connect(db_path) as conn:
            assert conn.execute("SELECT COUNT(*) FROM suspended WHERE manager='nodrv-1'").fetchone()[0] == 0
            assert conn.execute("SELECT COUNT(*) FROM drain WHERE manager='nodrv-1'").fetchone()[0] == 0

        # Case 5: Missing runner.key (and no DAYTONA_API_KEY in env) fails BEFORE touching suspended or drain
        write_exec(root / "devbox", "#!/usr/bin/python3\nimport sys\nsys.exit(0)\n")
        (state / "runner.key").unlink()
        env_no_key = {k: v for k, v in env.items() if k != "DAYTONA_API_KEY"}
        r5 = sp.run(
            [str(root / "gateway/serve"), "lifecycle", "stop", "sbx_nodrv_1"],
            env=env_no_key,
            capture_output=True,
            text=True,
            check=False,
        )
        assert r5.returncode != 0
        assert "Gateway runner key unavailable" in r5.stderr, r5.stderr
        with sqlite3.connect(db_path) as conn:
            assert conn.execute("SELECT COUNT(*) FROM suspended WHERE manager='nodrv-1'").fetchone()[0] == 0
            assert conn.execute("SELECT COUNT(*) FROM drain WHERE manager='nodrv-1'").fetchone()[0] == 0

    print("Serve lifecycle done cleanup tests passed")


def test_orphan_job_recovery_on_startup() -> None:
    with tempfile.TemporaryDirectory(prefix="devbox-ctrl-orphan-") as td:
        tmp = Path(td)
        root, state, _ = setup_fake_root(tmp)
        control_port = pick_free_port()

        secret = "orphan-test-secret"
        key_path = state / "control-internal.key"
        key_path.write_text(secret + "\n", encoding="utf-8")
        os.chmod(key_path, 0o600)
        (state / "approved-image").write_text("img_test_approved_01\n", encoding="utf-8")
        (state / "policy.json").write_text(
            json.dumps({"allowed_repos": ["aomi"], "max_managers": 1, "max_creates_per_hour": 5}),
            encoding="utf-8",
        )

        # Pre-seed an orphaned running job before starting control daemon
        orphan_id = "11" * 16
        now = int(time.time()) - 120
        with sqlite3.connect(state / "assignments.sqlite") as conn:
            conn.execute(
                """CREATE TABLE control_jobs (
                    job_id TEXT PRIMARY KEY,
                    action TEXT NOT NULL,
                    manager TEXT NOT NULL,
                    sandbox_id TEXT,
                    idempotency_key TEXT UNIQUE,
                    status TEXT NOT NULL,
                    phase TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL,
                    caller TEXT NOT NULL,
                    receipt_json TEXT,
                    error TEXT
                )"""
            )
            conn.execute(
                """INSERT INTO control_jobs
                   (job_id, action, manager, sandbox_id, idempotency_key, status, phase, created_at, updated_at, caller, receipt_json, error)
                   VALUES (?, 'provision', 'orphan-1', NULL, NULL, 'running', 'provisioning', ?, ?, 'dottie', NULL, NULL)""",
                (orphan_id, now, now),
            )

        env = {
            **os.environ,
            "DEVBOX_GATEWAY_STATE": str(state),
            "CONTROL_PORT": str(control_port),
            "CONTROL_LINK_TIMEOUT_SEC": "5",
            "CONTROL_LINK_POLL_SEC": "0.1",
            "PATH": f"{root / 'bin'}:{os.environ.get('PATH', '/usr/bin:/bin')}",
        }
        proc = sp.Popen(
            [str(root / "gateway/control")],
            env=env,
            stdin=sp.DEVNULL,
            stdout=sp.PIPE,
            stderr=sp.PIPE,
        )
        try:
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                with socket.socket() as s:
                    if s.connect_ex(("127.0.0.1", control_port)) == 0:
                        break
                time.sleep(0.05)
            else:
                raise AssertionError("control daemon did not start")

            auth = {"X-Devbox-Control-Auth": secret, "X-Devbox-Verified-Caller": "dottie"}
            st, job = http_req(control_port, "GET", f"/control/jobs/{orphan_id}", headers=auth)
            assert st == 200, (st, job)
            assert job["status"] == "failed", job
            assert job["phase"] == "interrupted", job
            assert job["error"] == "interrupted by gateway restart", job

            audit_rows = [json.loads(ln) for ln in (state / "gate-audit.jsonl").read_text().splitlines() if ln.strip()]
            assert any(r.get("action") == "recover_orphaned_jobs" and r.get("count") == 1 for r in audit_rows), audit_rows

            # Orphaned job must no longer block dedupe OR max_managers=1
            st, res = http_req(
                control_port,
                "POST",
                "/control/provision",
                {"manager": "orphan-1", "repo": "aomi", "branch": "main"},
                auth,
            )
            assert st == 202, (st, res)
            assert res["jobId"] != orphan_id, res
            done = wait_job(control_port, res["jobId"], auth)
            assert done["status"] == "succeeded", done
        finally:
            proc.terminate()
            proc.wait(timeout=5)
    print("Orphan job recovery on startup test passed")


def test_prepare_sshd_authorized_keys_permissions() -> None:
    serve_path = DAYTONA_DIR / "gateway/serve"
    src = serve_path.read_text(encoding="utf-8")
    tree = ast.parse(src, filename=str(serve_path))
    fn_node = next(
        n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "prepare_sshd"
    )
    mod_ast = ast.Module(body=[fn_node], type_ignores=[])
    with tempfile.TemporaryDirectory(prefix="devbox-sshd-perm-") as td:
        tmp = Path(td)
        ns = {
            "os": os,
            "pwd": pwd,
            "sp": sp,
            "stat": stat,
            "ssh_port": 2222,
            "root": tmp,
            "state": tmp,
            "control_port": 18083,
        }
        exec(compile(mod_ast, str(serve_path), "exec"), ns)
        prepare_sshd = ns["prepare_sshd"]

        ssh_dir = tmp / "ssh"
        ssh_dir.mkdir(mode=0o700)
        (ssh_dir / "ssh_host_ed25519_key").write_text("dummy-host-key\n", encoding="utf-8")

        auth_keys = ssh_dir / "authorized_keys"
        auth_keys.write_text("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest test@example\n", encoding="utf-8")

        # 0644 must be rejected with PermissionError
        os.chmod(auth_keys, 0o644)
        try:
            prepare_sshd(ssh_dir)
            raise AssertionError("Expected PermissionError for 0644 authorized_keys")
        except PermissionError:
            pass
        assert not (ssh_dir / "sshd_config").exists()

        # Symlink must be rejected with PermissionError even if target is 0600
        target_keys = tmp / "real_authorized_keys"
        target_keys.write_text("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest test@example\n", encoding="utf-8")
        os.chmod(target_keys, 0o600)
        auth_keys.unlink()
        auth_keys.symlink_to(target_keys)
        try:
            prepare_sshd(ssh_dir)
            raise AssertionError("Expected PermissionError for symlink authorized_keys")
        except PermissionError:
            pass

        # Regular file with 0600 owned by current uid must succeed
        auth_keys.unlink()
        auth_keys.write_text("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest test@example\n", encoding="utf-8")
        os.chmod(auth_keys, 0o600)
        cfg = prepare_sshd(ssh_dir)
        assert cfg.is_file()
        assert (cfg.stat().st_mode & 0o777) == 0o600
    print("prepare_sshd authorized_keys permission tests passed")


if __name__ == "__main__":
    test_control_and_gate()
    test_serve_lifecycle_done_cleanup()
    test_orphan_job_recovery_on_startup()
    test_prepare_sshd_authorized_keys_permissions()
