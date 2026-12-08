#!/usr/bin/env python3
"""Install or update the per-user Mac desktop pairing job."""
import os
import plistlib
import shutil
import subprocess
import sys
from pathlib import Path

home = Path.home()
label = "dev.cecilia.devbox-desktop-pairing"
script = home / ".local/lib/devbox/mac-desktop-pairing.py"
script.parent.mkdir(parents=True, exist_ok=True)
shutil.copyfile(Path(__file__).with_name(script.name), script)
plist = home / "Library/LaunchAgents" / (label + ".plist")
job = {"Label": label, "ProgramArguments": [sys.executable, str(script)],
       "StartInterval": 90, "RunAtLoad": True, "LimitLoadToSessionType": "Aqua",
       "StandardErrorPath": str(home / "Library/Logs/devbox-desktop-pairing.log"),
       "StandardOutPath": str(home / "Library/Logs/devbox-desktop-pairing.log")}
plist.write_bytes(plistlib.dumps(job))
domain = "gui/" + str(os.getuid())
subprocess.run(["launchctl", "bootout", domain + "/" + label], stderr=subprocess.DEVNULL)
subprocess.run(["launchctl", "bootstrap", domain, str(plist)], check=True)
