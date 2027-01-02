"""Offline-only. Run from manager directory via python3 -I fixture.py."""
import json
import os
from pathlib import Path
import runpy
import sqlite3
import subprocess
import tempfile
from unittest.mock import patch

mod = runpy.run_path("provision")
provision = mod["provision"]
calls = []
statuses = []
port_expose_reply = {
    "port": 3773,
    "url": "https://3773-abcdef01-2345.ric-1.daytonaproxy03.net/",
    "public": False,
}
def fixture(*args):
    calls.append(args)
    if args[0] == "list":
        return {"incomplete": False, "items":[]}
    if args[0] == "create":
        return {"id": target}
    if args[0] == "port":
        assert args == ("port", "expose", target, "3773"), args
        return port_expose_reply
    create = next(a for a in calls if a[0] == "create")
    return dict(id=target, region_id=region, name=create[create.index("--name")+1], image={"id":"img_fixture"},
                labels=dict(managed_by="devbox", request_id=owner, manager_id=owner),
                status=statuses.pop(0) if statuses else "running", persistent=True, spot=False, cpu=4, cores_max=16,
                memory_mib=memory, memory_max_mib=32768, lifecycle_policy=dict(
                    timeout_seconds=86400, idle_expiry_seconds=7200, on_timeout="pause",
                    on_idle_timeout="pause", wake_on_request=True))

def run_call(*args, timeout=360, env=None):
    calls.append(args)
    if env is not None:
        enroll_envs.append(env)
    if mod["PROVIDER_CHECK"] in args:
        if not providers_ready:
            raise subprocess.CalledProcessError(1, ["fake-provider-check"], stderr=b"Provider readiness failed: codex=error(unauthenticated)\n")
        return json.dumps({"codex": "ready", "claudeAgent": "ready", "antigravity": "ready"}).encode() + b"\n"
    if mod["ARCHIVE_INSTALL"] in args:
        return json.dumps({"t3EnvironmentId": "env_fixture", "archiveStatus": "healthy"}).encode() + b"\n"
    if mod["PROJECT"] in args:
        assert args[-2:] == ("aomi", "eval")
        if not project_ready:
            raise subprocess.CalledProcessError(1, ["fake-project-check"])
        return b"fixture-id\n"
    if len(args) == 4 and args[1] == "sbx_fixture":
        if not authenticated:
            raise subprocess.CalledProcessError(1, ["fake-login-check"], stderr=b"needs_auth:gh\n")
        return b"routine-pending\n"

enroll_envs = []

with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {
        "DEVBOX_GATEWAY_STATE":tmp,"DEVBOX_DAYTONA_IMAGE":"img_fixture"},clear=True), \
        patch.dict(provision.__globals__, {"api":fixture, "call":run_call, "sleep":lambda _: None,
            "CLI":Path("/usr/bin/python3").resolve(), "ENROLL":Path("/usr/bin/python3").resolve(),
            "SERVE":Path("/usr/bin/python3").resolve()}):
    def rejected(manager, *args):
        try:
            provision(manager, *args)
        except (SystemExit, sqlite3.IntegrityError):
            return
        raise AssertionError(manager)
    region = "us-east-ric-1"
    memory = 16384
    for target in mod["PROTECTED"]:
        calls.clear()
        rejected("protected-"+str(len(target))+"-"+target[4:8].lower(),"aomi","main")
        assert not any(isinstance(c[0],Path) for c in calls)
    target = "sbx_fixture"
    owner = "wrong"
    calls.clear()
    rejected("other","aomi","main")
    assert not any(isinstance(c[0],Path) for c in calls)
    calls.clear()
    owner = "eval"
    authenticated = False
    rejected("absent")
    rejected(owner,"foreign","main")
    rejected(owner,"aomi","-unsafe")
    assert not calls
    statuses.extend(["starting", "running"])
    rejected(owner,"aomi","work/eval")
    assert calls.count(("get", target)) == 2
    assert calls[-1][1:] == (target,"aomi","work/eval")
    assert not any("complete" in str(c) or "add" in c for c in calls)
    rejected(owner,"product-mono","main")
    create = next(c for c in calls if c[0] == "create")
    for option, value in [("--region","us-east-ric-1"), ("--cpu","4"), ("--memory","16384"), ("--cpu-max","16"), ("--memory-max","32768")]:
        assert create[create.index(option)+1] == value
    region = "us-east-ash-1"
    rejected(owner)
    assert calls[-1] == ("get",target)
    region = "us-east-ric-1"
    memory = 8192
    rejected(owner)
    assert calls[-1] == ("get",target)
    memory = 16384
    authenticated = True
    owner = "different"
    rejected("eval")
    owner = "eval"
    providers_ready = True
    project_ready = False
    rejected(owner)
    assert mod["PROJECT"] in calls[-1]
    assert not any("add" in c for c in calls)
    providers_ready = False
    project_ready = True
    rejected(owner)
    assert mod["PROVIDER_CHECK"] in calls[-1]
    assert not any("add" in c for c in calls)
    providers_ready = True
    provision(owner)
    assert sum(c[1:] == (target,"aomi","work/eval") for c in calls)==4
    assert mod["PROJECT"] in calls[-2] and calls[-3] == ("port", "expose", target, "3773")
    assert mod["ARCHIVE_INSTALL"] in calls[-4] and mod["PROVIDER_CHECK"] in calls[-5] and "ready &&" in calls[-6][-1]
    assert calls[-1][1:4] == ("add",owner,target)
    assert calls[-1][5] == "https://3773-abcdef01-2345.ric-1.daytonaproxy03.net"
    assert enroll_envs and enroll_envs[-1].get("DEVBOX_TS_HOSTNAME") == "devbox-eval"
    rejected(owner)
    rejected("swig-archive","aomi","main")
    assert sum(c[0]=="create" for c in calls)==1
    # Reject public, wrong-port, signed, or non-daytonaproxy preview URLs (fail-closed).
    parse_url = mod["parse_private_preview_url"]
    assert parse_url({"port": 3773, "url": "https://3773-0123abcd.ric-1.daytonaproxy03.net/", "public": False}) == "https://3773-0123abcd.ric-1.daytonaproxy03.net"
    for bad_expose in [
        {"port": 3773, "url": "https://3773-0123abcd.ric-1.daytonaproxy03.net", "public": True},
        {"port": 3773, "url": "https://3773-0123abcd.ric-1.daytonaproxy03.net"},
        {"port": 3774, "url": "https://3773-0123abcd.ric-1.daytonaproxy03.net", "public": False},
        {"port": True, "url": "https://3773-0123abcd.ric-1.daytonaproxy03.net", "public": False},
        {"port": 3773, "url": "https://3773-0123abcd.ric-1.daytonaproxy03.net?daytona_token=signed", "public": False},
        {"port": 3773, "url": "https://3773-0123abcd.ric-1.daytonaproxy03.net/?token=signed", "public": False},
        {"port": 3773, "url": "https://18081-0123abcd.ric-1.daytonaproxy03.net", "public": False},
        {"port": 3773, "url": "https://evil.example.com", "public": False},
    ]:
        try:
            parse_url(bad_expose)
            raise AssertionError(f"Expected rejection for {bad_expose}")
        except SystemExit:
            pass
    print("Mock-only manager fixture passed")

# Exercise approved-image fallback, DEVBOX_JOIN_INPUTS_DIR preservation, DEVBOX_PROVISION_JSON=1,
# and ARCHIVE_INSTALL post-ready behavior offline.
with tempfile.TemporaryDirectory() as tmp:
    state = Path(tmp)
    (state / "approved-image").write_text("img_fixture\n")
    calls.clear()
    enroll_envs.clear()
    owner = "eval"
    target = "sbx_fixture"
    region = "us-east-ric-1"
    memory = 16384
    authenticated = True
    providers_ready = True
    project_ready = True
    with patch.dict(os.environ, {
            "DEVBOX_GATEWAY_STATE": tmp,
            "DEVBOX_JOIN_INPUTS_DIR": "/tmp/fake-inputs",
            "DEVBOX_PROVISION_JSON": "1",
        }, clear=True), \
        patch.dict(provision.__globals__, {
            "api": fixture, "call": run_call, "sleep": lambda _: None,
            "CLI": Path("/usr/bin/python3").resolve(),
            "ENROLL": Path("/usr/bin/python3").resolve(),
            "SERVE": Path("/usr/bin/python3").resolve(),
        }):
        import io
        from contextlib import redirect_stdout
        buf = io.StringIO()
        with redirect_stdout(buf):
            provision("eval", "aomi", "work/eval")
        summary = json.loads(buf.getvalue().strip().splitlines()[-1])
        assert summary == {
            "manager": "eval",
            "sandboxId": "sbx_fixture",
            "port": summary["port"],
            "t3EnvironmentId": "env_fixture",
            "projectId": "fixture-id",
            "tsHostname": "devbox-eval",
            "routineActive": False,
            "archiveStatus": "healthy",
            "browserUrl": "https://3773-abcdef01-2345.ric-1.daytonaproxy03.net",
            "providers": {"codex": "ready", "claudeAgent": "ready", "antigravity": "ready"},
        }
        assert enroll_envs[-1].get("DEVBOX_JOIN_INPUTS_DIR") == "/tmp/fake-inputs"
        assert enroll_envs[-1].get("DEVBOX_TS_HOSTNAME") == "devbox-eval"

# Exercise ARCHIVE_INSTALL snippet directly against a mock archive-agent.
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    (root / ".t3/userdata").mkdir(parents=True)
    (root / ".t3/userdata/environment-id").write_text("env-live-1\n")
    (root / ".config/devbox").mkdir(parents=True)
    agent = root / "archive-agent"
    agent.write_text("""#!/bin/sh
echo "$*" >> "$HOME/arch.calls"
if [ "$1" = "status" ]; then
  if [ -f "$HOME/unhealthy" ]; then
    echo '{"healthy": false}'
    exit 0
  fi
  echo '{"healthy": true}'
fi
""")
    agent.chmod(0o700)
    snippet = mod["ARCHIVE_INSTALL"].replace("/usr/local/bin/archive-agent", str(agent))
    # Without op.env: skips install and returns archiveStatus=skipped.
    r_skip = subprocess.run(["/usr/bin/python3", "-I", "-c", snippet],
                            env={"HOME": tmp}, capture_output=True, text=True, check=True)
    assert json.loads(r_skip.stdout) == {"t3EnvironmentId": "env-live-1", "archiveStatus": "skipped"}
    assert not (root / "arch.calls").exists()
    # With op.env: runs install --all and status, returns archiveStatus=healthy.
    (root / ".config/devbox/op.env").write_text("OP_SERVICE_ACCOUNT_TOKEN=tok\n")
    r_ok = subprocess.run(["/usr/bin/python3", "-I", "-c", snippet],
                          env={"HOME": tmp}, capture_output=True, text=True, check=True)
    assert json.loads(r_ok.stdout) == {"t3EnvironmentId": "env-live-1", "archiveStatus": "healthy"}
    assert (root / "arch.calls").read_text().splitlines() == ["install --all", "status"]
    # When status reports healthy=false: exits non-zero.
    (root / "unhealthy").touch()
    r_bad = subprocess.run(["/usr/bin/python3", "-I", "-c", snippet],
                           env={"HOME": tmp}, capture_output=True, text=True)
    assert r_bad.returncode != 0

# Exercise PROVIDER_CHECK snippet directly against mock T3 provider caches.
with tempfile.TemporaryDirectory() as tmp:
    import hashlib
    root = Path(tmp)
    caches = root / ".t3/caches"
    caches.mkdir(parents=True)
    (root / ".codex").mkdir(parents=True)
    (root / ".codex/auth.json").write_text("{}\n")
    (root / ".config/devbox").mkdir(parents=True)
    (root / ".config/devbox/agents.env").write_text("CLAUDE_CODE_OAUTH_TOKEN=tok\n")
    (root / ".t3/userdata").mkdir(parents=True)
    (root / ".t3/userdata/settings.json").write_text(json.dumps({
        "providerInstances": {"antigravity": {"driver": "antigravity", "enabled": True}}
    }))
    agy_hash = hashlib.sha256(b"antigravity").hexdigest()
    agy_tok = root / ".t3/userdata/providers/antigravity" / agy_hash / "antigravity-acp/antigravity-oauth-token"
    agy_tok.parent.mkdir(parents=True)
    agy_tok.write_text("tok\n")
    ready_payload = json.dumps({"installed": True, "status": "ready", "auth": {"status": "authenticated"}})
    for name in ("codex.json", "claudeAgent.json", "antigravity.json"):
        (caches / name).write_text(ready_payload)
    p_ok = subprocess.run(["/usr/bin/python3", "-I", "-c", mod["PROVIDER_CHECK"]],
                          env={"HOME": tmp, "DEVBOX_PROVIDER_CHECK_TIMEOUT": "1"},
                          capture_output=True, text=True, check=True)
    assert json.loads(p_ok.stdout) == {"codex": "ready", "claudeAgent": "ready", "antigravity": "ready"}
    # Revoked Codex token (installed=True, status=error, auth=unauthenticated) must fail.
    (caches / "codex.json").write_text(json.dumps({"installed": True, "status": "error", "auth": {"status": "unauthenticated"}}))
    p_codex_bad = subprocess.run(["/usr/bin/python3", "-I", "-c", mod["PROVIDER_CHECK"]],
                                 env={"HOME": tmp, "DEVBOX_PROVIDER_CHECK_TIMEOUT": "1"},
                                 capture_output=True, text=True)
    assert p_codex_bad.returncode != 0 and "codex=error(unauthenticated)" in p_codex_bad.stderr
    (caches / "codex.json").write_text(ready_payload)
    # Missing Antigravity runtime (installed=False) must fail.
    (caches / "antigravity.json").write_text(json.dumps({"installed": False, "status": "error", "auth": {"status": "unknown"}}))
    p_agy_bad = subprocess.run(["/usr/bin/python3", "-I", "-c", mod["PROVIDER_CHECK"]],
                               env={"HOME": tmp, "DEVBOX_PROVIDER_CHECK_TIMEOUT": "1"},
                               capture_output=True, text=True)
    assert p_agy_bad.returncode != 0 and "antigravity=not-installed(error)" in p_agy_bad.stderr
print("Mock-only provision approved-image, JSON output, provider readiness and post-ready archive install passed")

# Exercise the exact worker checks via local inert programs, never real logins.
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    (root / ".config/devbox/enrollment").mkdir(parents=True)
    (root / "runner").write_text('#!/bin/sh\nshift 4\nexec "$@"\n')
    (root / "tool").write_text("""#!/bin/sh
echo "${0##*/} $*" >>"$HOME/calls"
[ "$FAIL" != "${0##*/} $*" ]
""")
    for path in ["runner","tool"]:
        (root / path).chmod(0o700)
    (root / ".codex").mkdir()
    (root / ".codex/auth.json").write_text("{}")
    for tool in ["gh","codex","devbox","checkout","activate-routine"]:
        (root / tool).symlink_to(root / "tool")
    text = Path("enroll").read_text().replace("/opt/daytona-gateway/bin/daytona", str(root / "runner"))
    text = text.replace("/usr/local/bin/checkout", str(root / "checkout"))
    text = text.replace("/usr/local/bin/activate-routine", str(root / "activate-routine"))
    expected_phase = {
        "gh auth status --hostname github.com": b"needs_auth:gh\n",
        "codex login status": b"needs_auth:codex\n",
        "devbox auth": b"needs_auth:claude\n",
    }
    for fail in ["gh auth status --hostname github.com","codex login status","devbox auth",
                 "checkout aomi work/test","checkout product-mono main",""]:
        (root / "calls").write_text("")
        result = subprocess.run(["bash","-c",text,"enroll","sbx_fixture","aomi","work/test"],
                                env={"HOME":tmp,"PATH":tmp+":/usr/bin:/bin","FAIL":fail}, capture_output=True)
        if not fail:
            assert result.stdout == b"routine-pending\n"
        assert (result.returncode == 0) == (not fail)
        assert (root / "calls").read_text().splitlines()[-1] == (fail or "checkout product-mono main")
        if fail in expected_phase:
            assert result.stderr == expected_phase[fail], result.stderr
    assert (root / "calls").read_text().splitlines()[-2:] == ["checkout aomi work/test", "checkout product-mono main"]
    (root / "calls").write_text("")
    subprocess.run(["bash","-c",text,"enroll","sbx_fixture","product-mono","work/backend"],
                   env={"HOME":tmp,"PATH":tmp+":/usr/bin:/bin","FAIL":""}, check=True)
    assert (root / "calls").read_text().splitlines()[-2:] == ["checkout product-mono work/backend", "checkout aomi main"]
    for folder in (".devbox-new", ".config/devbox"):
        staged = root / folder / "op.env"
        staged.parent.mkdir(exist_ok=True)
        staged.touch()
        for fail in ("activate-routine ", ""):
            (root / "calls").write_text("")
            result = subprocess.run(["bash","-c",text,"enroll","sbx_fixture","product-mono","main"],
                                    env={"HOME":tmp,"PATH":tmp+":/usr/bin:/bin","FAIL":fail}, capture_output=True)
            assert (result.returncode == 0) == (not fail)
            assert result.stdout == (b"" if fail else b"routine-verified\n")
            if fail:
                assert result.stderr == b"needs_auth:routine\n", result.stderr
            else:
                # devbox auth MUST run after activate-routine so installGemini() sees op.env.
                assert (root / "calls").read_text().splitlines()[-2:] == ["activate-routine ", "devbox auth"]
        staged.unlink()
print("Mock-only enrollment checks passed")

# Use a private projection and a mock T3 binary to exercise registration and retry.
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    for repo in ["aomi", "product-mono", "agent-skills"]:
        (root / "code" / repo / ".git").mkdir(parents=True)
    data = root / ".t3/userdata"
    data.mkdir(parents=True)
    db = sqlite3.connect(data / "statev2.sqlite")
    db.execute("""CREATE TABLE projection_projects (project_id,title,workspace_root,
                   tracked_folders_json,archived_at,deleted_at)""")
    t3 = root / "t3"
    t3.write_text("""#!/usr/bin/python3 -I
from pathlib import Path
import sys, sqlite3, json
home = Path.home()
if sys.argv[1:] == ["environment","name","devbox-eval"]:
    (home/"named").touch()
    sys.exit(0)
assert (home/"named").exists()
_, cmd, add, path, title, name, track1, peer, track2, skills = sys.argv
assert (cmd, add, title, track1, track2) == ("project","add","--title","--track","--track")
assert peer == str(home/"code/aomi") and skills == str(home/"code/agent-skills")
tracked = json.dumps([{"path":skills}, {"path":peer}])
with sqlite3.connect(home/".t3/userdata/statev2.sqlite") as db:
    db.execute("INSERT INTO projection_projects VALUES ('fixture',?,?,?,NULL,NULL)", (name,path,tracked))
""")
    t3.chmod(0o700)
    def register():
        return subprocess.run(["/usr/bin/python3","-I","-c",mod["PROJECT"],"product-mono","eval"],
                              env={"HOME":tmp,"PATH":tmp}, capture_output=True)
    for _ in range(2):
        receipt = register()
        assert receipt.returncode == 0 and receipt.stdout == b"fixture\n"
    with db:
        db.execute("UPDATE projection_projects SET tracked_folders_json=json_remove(tracked_folders_json,'$[1]')")
    assert register().returncode != 0
    assert db.execute("SELECT COUNT(*) FROM projection_projects").fetchone() == (1,)
    db.close()
print("Mock-only dual repository project and legacy conflict checks passed")

with tempfile.TemporaryDirectory() as tmp:
    home = Path(tmp)
    def initialize():
        subprocess.run(["/usr/bin/python3","-I","-c",mod["INIT"]],env={"HOME":tmp},check=True)
    initialize()
    policy = home / ".cache/aomi-dev/policy.json"
    assert json.loads(policy.read_text()) == {"build_memory_gib":12,"max_jobs":4}
    marker = home / ".config/devbox/stack-off"
    marker.unlink()
    policy.write_text('{"max_jobs":2}')
    initialize()
    assert not marker.exists() and json.loads(policy.read_text()) == {"max_jobs":2}
print("Manager build policy and retry passed")

# Exercise activate-routine archive-agent install hook offline.
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    bin_dir = root / "bin"
    bin_dir.mkdir()
    script_copy = bin_dir / "activate-routine"
    script_copy.write_text(Path("activate-routine").read_text())
    script_copy.chmod(0o700)
    (bin_dir / "check-routine.py").write_text("import sys; sys.exit(0)\n")
    (root / ".config/devbox").mkdir(mode=0o700, parents=True)
    (root / ".devbox-new").mkdir(mode=0o700, parents=True)
    op_src = root / ".devbox-new/op.env"
    op_src.write_text("OP_SERVICE_ACCOUNT_TOKEN=fixture_token_12345\n")
    op_src.chmod(0o600)
    agent = bin_dir / "archive-agent"
    agent.write_text("""#!/bin/sh
echo "$*" >> "$HOME/agent.calls"
[ ! -f "$HOME/fail-agent" ] || exit 1
echo all > "$HOME/.config/devbox/archive-scope"
""")
    agent.chmod(0o700)
    env = {"HOME": tmp, "PATH": str(bin_dir) + ":/usr/bin:/bin"}
    # Cold boot (no userdata/environment-id yet): installs op.env and skips archive-agent install.
    res0 = subprocess.run(["/usr/bin/python3", "-I", str(script_copy)], env=env, capture_output=True, text=True)
    assert res0.returncode == 0, res0.stderr
    assert (root / ".config/devbox/op.env").is_file() and not op_src.exists()
    assert not (root / "agent.calls").exists()
    assert not (root / ".config/devbox/archive-scope").exists()
    # Live box (userdata/environment-id exists): runs archive-agent install --all.
    (root / ".t3/userdata").mkdir(parents=True)
    (root / ".t3/userdata/environment-id").write_text("env-fixture\n")
    res = subprocess.run(["/usr/bin/python3", "-I", str(script_copy)], env=env, capture_output=True, text=True)
    assert res.returncode == 0, res.stderr
    assert (root / "agent.calls").read_text().splitlines() == ["install --all"]
    # Second run skips archive-agent when archive-scope is already configured.
    res2 = subprocess.run(["/usr/bin/python3", "-I", str(script_copy)], env=env, capture_output=True, text=True)
    assert res2.returncode == 0, res2.stderr
    assert (root / "agent.calls").read_text().splitlines() == ["install --all"]
    # Failing archive-agent blocks activation when archive-scope is absent.
    (root / ".config/devbox/archive-scope").unlink()
    (root / "fail-agent").touch()
    res3 = subprocess.run(["/usr/bin/python3", "-I", str(script_copy)], env=env, capture_output=True, text=True)
    assert res3.returncode != 0
print("Mock-only activate-routine archive hook passed")

# Exercise activity pre-pause archive checkpoint hook & 4h stack-idle guard offline.
act = runpy.run_path("activity")
act_calls = []
fail_checkpoint = False
probe_reply = "0"
down_reply = "down"
def fake_act_cli(*args, timeout=30):
    act_calls.append((args, timeout))
    if args[0] == "get":
        return json.dumps({
            "id": "sbx_fixture", "persistent": True, "status": "running",
            "started_at": "2026-01-01T00:00:00Z",
            "labels": {"managed_by": "devbox", "manager_id": "eval", "request_id": "eval"},
            "lifecycle_policy": {
                "timeout_seconds": 86400, "idle_expiry_seconds": 7200,
                "on_timeout": "pause", "on_idle_timeout": "pause",
                "timeout_at": "2026-01-02T00:00:00Z",
            },
        })
    if args[:3] == ("exec", "sbx_fixture", "--") and args[3] == "python3":
        return probe_reply
    if args[:3] == ("exec", "sbx_fixture", "--") and args[3] == "sh" and "aomi-dev down vm" in args[5]:
        return down_reply(args[5]) if callable(down_reply) else down_reply
    if args[:3] == ("exec", "sbx_fixture", "--") and args[3] == "sh" and "archive-agent checkpoint" in args[5] and fail_checkpoint:
        raise subprocess.CalledProcessError(1, ["daytona", "sandbox", *args])
    return ""

now_ts = 1767240000.0  # 2026-01-01T04:00:00Z (4h >= 4h stack-idle and >= 2h idle)
with patch.dict(act["sample"].__globals__, {"cli": fake_act_cli}):
    assert act["sample"]("eval", "sbx_fixture", now_ts) == 3
    cmds = [c[0] for c in act_calls]
    sh_idx = next(i for i, c in enumerate(cmds) if c[:4] == ("exec", "sbx_fixture", "--", "sh"))
    pause_idx = cmds.index(("pause", "sbx_fixture"))
    assert sh_idx < pause_idx
    assert act_calls[sh_idx][1] >= 240
    # Verify the shell command itself guards on archive-scope and fails if checkpoint fails.
    sh_snippet = cmds[sh_idx][5]
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        (root / ".config/devbox").mkdir(parents=True)
        stub = root / "archive-agent"
        stub.write_text('#!/bin/sh\necho "$*" >> "$HOME/ckpt"\nexit "${FAIL:-0}"\n')
        stub.chmod(0o700)
        senv = {"HOME": tmp, "PATH": tmp + ":/usr/bin:/bin"}
        # Without archive-scope: succeeds without calling archive-agent.
        assert subprocess.run(["sh", "-ec", sh_snippet], env=senv).returncode == 0
        assert not (root / "ckpt").exists()
        # With archive-scope: runs checkpoint; non-zero fails.
        (root / ".config/devbox/archive-scope").write_text("all\n")
        assert subprocess.run(["sh", "-ec", sh_snippet], env=senv).returncode == 0
        assert (root / "ckpt").read_text().splitlines() == ["checkpoint"]
        assert subprocess.run(["sh", "-ec", sh_snippet], env={**senv, "FAIL": "1"}).returncode != 0
    # When checkpoint fails, activity must NOT pause.
    act_calls.clear()
    fail_checkpoint = True
    try:
        act["sample"]("eval", "sbx_fixture", now_ts)
        raise AssertionError("Expected checkpoint failure to abort pause")
    except subprocess.CalledProcessError:
        pass
    assert ("pause", "sbx_fixture") not in [c[0] for c in act_calls]

    # 4-hour stack-idle guard:
    # 1) stack_running with idle age < 4h (3h = 10800s) -> stay awake (return 0), no down, no pause.
    fail_checkpoint = False
    probe_reply = "stack:0"
    act_calls.clear()
    three_h_ts = 1767236400.0  # 2026-01-01T03:00:00Z (3h < 4h)
    assert act["sample"]("eval", "sbx_fixture", three_h_ts) == 0
    assert ("pause", "sbx_fixture") not in [c[0] for c in act_calls]
    assert not any("aomi-dev down vm" in str(c[0]) for c in act_calls)

    # 2) stack_running with idle age >= 4h (14400s) -> check-active -> aomi-dev down vm + stack-off + rm portal-port -> checkpoint -> pause.
    act_calls.clear()
    assert act["sample"]("eval", "sbx_fixture", now_ts) == 3
    cmds = [c[0] for c in act_calls]
    down_idx = next(i for i, c in enumerate(cmds) if c[:4] == ("exec", "sbx_fixture", "--", "sh") and "aomi-dev down vm" in c[5])
    ckpt_idx = next(i for i, c in enumerate(cmds) if c[:4] == ("exec", "sbx_fixture", "--", "sh") and "archive-agent checkpoint" in c[5])
    pause_idx = cmds.index(("pause", "sbx_fixture"))
    assert down_idx < ckpt_idx < pause_idx
    assert "stack-off" in cmds[down_idx][5] and "portal-port" in cmds[down_idx][5]

    # 2b) aomi-dev down vm exits non-zero AND stack is STILL listening ->
    #     does NOT write stack-off, does NOT checkpoint, does NOT pause, returns 0!
    import socket as _socket
    with tempfile.TemporaryDirectory() as tmp:
        droot = Path(tmp)
        (droot / ".config/devbox").mkdir(parents=True)
        aomi_stub = droot / "aomi-dev"
        aomi_stub.write_text("#!/bin/sh\nexit 1\n")
        aomi_stub.chmod(0o700)
        denv = {"HOME": tmp, "PATH": tmp + ":/usr/bin:/bin"}
        with _socket.socket(_socket.AF_INET, _socket.SOCK_STREAM) as srv:
            srv.bind(("127.0.0.1", 0))
            srv.listen(1)
            live_port = srv.getsockname()[1]
            (droot / ".config/devbox/portal-port").write_text(f"{live_port}\n")

            def run_down_live(snippet):
                res = subprocess.run(["sh", "-ec", snippet], env=denv, capture_output=True, text=True, check=True)
                return res.stdout.strip()

            act_calls.clear()
            down_reply = run_down_live
            err_buf = io.StringIO()
            from contextlib import redirect_stderr
            with redirect_stderr(err_buf):
                assert act["sample"]("eval", "sbx_fixture", now_ts) == 0
            assert "stack teardown failed; stack still up, leaving box running" in err_buf.getvalue()
            assert not (droot / ".config/devbox/stack-off").exists()
            assert (droot / ".config/devbox/portal-port").is_file()
            assert ("pause", "sbx_fixture") not in [c[0] for c in act_calls]
            assert not any("archive-agent checkpoint" in str(c[0]) for c in act_calls)

        # 2c) aomi-dev down vm exits non-zero BUT stack is confirmed down (port closed, no aomi-dev) ->
        #     writes stack-off, removes portal-port, checkpoints, and pauses (exit 3)!
        act_calls.clear()
        down_reply = lambda snippet: subprocess.run(
            ["sh", "-ec", snippet], env=denv, capture_output=True, text=True, check=True
        ).stdout.strip()
        assert act["sample"]("eval", "sbx_fixture", now_ts) == 3
        assert (droot / ".config/devbox/stack-off").is_file()
        assert not (droot / ".config/devbox/portal-port").exists()
        cmds_2c = [c[0] for c in act_calls]
        assert any("archive-agent checkpoint" in str(c) for c in cmds_2c)
        assert ("pause", "sbx_fixture") in cmds_2c
    down_reply = "down"

    # 3) stack_running with idle age >= 4h but checkpoint fails -> abort pause!
    act_calls.clear()
    fail_checkpoint = True
    try:
        act["sample"]("eval", "sbx_fixture", now_ts)
        raise AssertionError("Expected checkpoint failure to abort stack-idle pause")
    except subprocess.CalledProcessError:
        pass
    assert ("pause", "sbx_fixture") not in [c[0] for c in act_calls]

    # 4) active_run / keep-awake ("active") -> stay awake even >= 4h!
    fail_checkpoint = False
    probe_reply = "active"
    act_calls.clear()
    assert act["sample"]("eval", "sbx_fixture", now_ts) == 0
    assert ("pause", "sbx_fixture") not in [c[0] for c in act_calls]
print("Mock-only activity pre-pause archive checkpoint and 4h stack-idle guard passed")
