"""Offline interop test. Real issuer encryption + receiver, mock Mac UI and worker commands."""
import base64
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile

root = Path(__file__).resolve().parent
gateway = runpy.run_path(str(root / "seal-offer.py"))
receiver = (root / "receive-offer.sh").read_text()
with tempfile.TemporaryDirectory() as d:
    def script(name, text):
        path = Path(d) / name
        path.write_text(text)
        path.chmod(0o700)
        return path

    script("uname", "#!/bin/sh\necho Darwin\n")
    for tool in ("xcode-select", "pgrep"):
        script(tool, "#!/bin/sh\nexit 0\n")
    script("xcrun", """#!/bin/sh
[ "$1" = --find ] && exit 0
[ "$1" = swiftc ] && [ "$3" = -o ] && cp "$fixture" "$4"
""")
    fixture = script("fixture", """#!/usr/bin/python3 -I
import json, os, stat, sys
assert stat.S_ISFIFO(os.fstat(0).st_mode)
assert len(sys.argv) == 1
assert not any("PRIVATE KEY" in value for value in os.environ.values())
raw = sys.stdin.buffer.read()
if not raw: sys.exit(1)
assert json.loads(raw) == dict(origin=os.environ["origin"], environmentId=os.environ["identity"],
                               credential="TEST_ONLY_123")
print("Mock Desktop received offer.")
""")
    script("ready", '#!/bin/sh\necho "$identity"\n')
    script("t3", '''#!/bin/sh
[ "$1 $2 $3" = "auth pairing create" ] || exit 1
echo '{"credential":"TEST_ONLY_123"}'
''')
    env = dict(PATH=d + ":/usr/bin:/bin", fixture=str(fixture),
               origin=gateway["ORIGIN"], identity=gateway["IDENTITY"])
    test = script("receive", receiver.replace("export PATH=/usr/bin", "export PATH=" + d + ":/usr/bin"))
    for case in ("valid", "corrupt", "short"):
        with subprocess.Popen([test], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, env=env) as proc:
            pem = b""
            while not pem.endswith(b"-----END PUBLIC KEY-----\n"):
                line = proc.stdout.readline()
                assert line and len(pem) < 1024, proc.stderr.read()
                pem += line
            assert pem.startswith(b"-----BEGIN PUBLIC KEY-----\n")
            ciphertext = subprocess.check_output(
                [sys.executable, "-I", "-c", gateway["ISSUER"], env["origin"], env["identity"],
                 base64.b64encode(pem).decode()], env=env, timeout=10)
            assert len(ciphertext.strip()) == 512
            if case == "corrupt":
                ciphertext = b"A" * 512 + b"\n"
            elif case == "short":
                ciphertext = b"AAAA\n"
            out, err = proc.communicate(ciphertext, timeout=10)
            assert not out and b"TEST_ONLY" not in err and b"PRIVATE KEY" not in err
            assert (proc.returncode == 0) == (case == "valid"), err
            assert (b"Mock Desktop received offer." in err) == (case == "valid")
            print(case, "passed")
