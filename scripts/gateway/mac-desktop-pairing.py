#!/usr/bin/env python3
"""Pair gateway-created boxes when this Mac is awake and T3 Desktop is open."""
import json
import re
import subprocess
import sys
import time
from pathlib import Path
from urllib.parse import urlencode

home = Path.home()
state = home / ".local/state/devbox/desktop-paired"
gateway = ["ssh", "-oBatchMode=yes", "-oConnectTimeout=8", "-oStrictHostKeyChecking=yes",
           "-i", str(home / ".ssh/ascii_box_ed25519"), "user@t3-gateway.ratfish-drum.ts.net",
           "cd /tmp && sudo -n -Hu devbox-controller /opt/devbox-controller/bin/desktop-pairing"]

def output(args, **kwargs):
    return subprocess.run(args, stdout=subprocess.PIPE, text=True, timeout=60, check=True, **kwargs).stdout

def sync(name, vm):
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,39}", name) or not re.fullmatch(r"bx_[a-z0-9]+", vm):
        raise ValueError("invalid registration")
    receipt = state / vm
    if receipt.exists():
        return
    url = "http://" + name + ".ratfish-drum.ts.net:3773"
    def code():
        data = json.loads(output([*gateway, name, vm]))
        return data.get("credential") or data["token"]
    cli = str(home / ".local/bin/t3")
    output([cli, "environment", "link", "--from", "-", "--access", "full-access"],
           input=url + " " + code() + "\n")
    link = "t3code://pair?" + urlencode({"pairingUrl": url + "/pair#token=" + code()})
    subprocess.run(["/usr/bin/open", "-g", "-a", "T3 Code (Beta)", link], check=True)
    for _ in range(15):
        connected = subprocess.run(["/usr/sbin/lsof", "-nP", "-a", "-c", "T3 Code",
                                    "-iTCP@" + name + ".ratfish-drum.ts.net:3773", "-sTCP:ESTABLISHED"],
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if connected.returncode == 0:
            receipt.touch(mode=0o600)
            print("Connected", name, flush=True)
            return
        time.sleep(2)
    raise RuntimeError("Desktop connection still pending")

if __name__ == "__main__":
    if subprocess.run(["/usr/bin/pgrep", "-fx", r"/Applications/T3 Code \(Beta\)\.app/Contents/MacOS/T3 Code \(Beta\)"], stdout=subprocess.DEVNULL).returncode:
        sys.exit(0)
    state.mkdir(parents=True, mode=0o700, exist_ok=True)
    for name, vm in json.loads(output([*gateway, "list"])).items():
        try:
            sync(name, vm)
        except (ValueError, KeyError, OSError, RuntimeError, subprocess.SubprocessError) as exc:
            print(name, type(exc).__name__, file=sys.stderr)
