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
def fixture(*args):
    calls.append(args)
    if args[0] == "list":
        return {"incomplete": False, "items":[]}
    if args[0] == "create":
        return {"id": target}
    create = next(a for a in calls if a[0] == "create")
    return dict(id=target, region_id=region, name=create[create.index("--name")+1], image={"id":"img_fixture"},
                labels=dict(managed_by="devbox", request_id=owner, manager_id=owner),
                status=statuses.pop(0) if statuses else "running", persistent=True, spot=False, cpu=4, cores_max=16,
                memory_mib=memory, memory_max_mib=32768, lifecycle_policy=dict(
                    timeout_seconds=86400, idle_expiry_seconds=7200, on_timeout="pause",
                    on_idle_timeout="pause", wake_on_request=True))

def run_call(*args, timeout=360):
    calls.append(args)
    if mod["PROJECT"] in args:
        assert args[-2:] == ("aomi", "eval")
        if not project_ready:
            raise subprocess.CalledProcessError(1, ["fake-project-check"])
        return b"fixture-id\n"
    if len(args) == 4 and args[1] == "sbx_fixture":
        if not authenticated:
            raise subprocess.CalledProcessError(1, ["fake-login-check"])
        return b"routine-pending\n"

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
    project_ready = False
    rejected(owner)
    assert mod["PROJECT"] in calls[-1]
    assert not any("add" in c for c in calls)
    project_ready = True
    provision(owner)
    assert sum(c[1:] == (target,"aomi","work/eval") for c in calls)==3
    assert mod["PROJECT"] in calls[-2] and "ready &&" in calls[-3][-1]
    assert calls[-1][1:4] == ("add",owner,target)
    rejected(owner)
    rejected("swig-archive","aomi","main")
    assert sum(c[0]=="create" for c in calls)==1
    print("Mock-only manager fixture passed")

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
    for fail in ["gh auth status --hostname github.com","codex login status","devbox auth",
                 "checkout aomi work/test","checkout product-mono main",""]:
        (root / "calls").write_text("")
        result = subprocess.run(["bash","-c",text,"enroll","sbx_fixture","aomi","work/test"],
                                env={"HOME":tmp,"PATH":tmp+":/usr/bin:/bin","FAIL":fail}, capture_output=True)
        if not fail:
            assert result.stdout == b"routine-pending\n"
        assert (result.returncode == 0) == (not fail)
        assert (root / "calls").read_text().splitlines()[-1] == (fail or "checkout product-mono main")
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
            result = subprocess.run(["bash","-c",text,"enroll","sbx_fixture","product-mono","main"],
                                    env={"HOME":tmp,"PATH":tmp+":/usr/bin:/bin","FAIL":fail}, capture_output=True)
            assert (result.returncode == 0) == (not fail)
            assert result.stdout == (b"" if fail else b"routine-verified\n")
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
    res = subprocess.run(["/usr/bin/python3", "-I", str(script_copy)], env=env, capture_output=True, text=True)
    assert res.returncode == 0, res.stderr
    assert (root / ".config/devbox/op.env").is_file() and not op_src.exists()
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

# Exercise activity pre-pause archive checkpoint hook offline.
act = runpy.run_path("activity")
act_calls = []
fail_checkpoint = False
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
        return "0"
    if args[:3] == ("exec", "sbx_fixture", "--") and args[3] == "sh" and fail_checkpoint:
        raise subprocess.CalledProcessError(1, ["daytona", "sandbox", *args])
    return ""

now_ts = 1767240000.0  # 2026-01-01T04:00:00Z (4h > 2h idle)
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
print("Mock-only activity pre-pause archive checkpoint hook passed")
