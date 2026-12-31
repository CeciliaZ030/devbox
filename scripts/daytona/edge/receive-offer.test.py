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
    script("xcode-select", "#!/bin/sh\nexit 0\n")
    script("xcrun", """#!/bin/sh
[ "$1" = --find ] && exit 0
[ "$1" = swiftc ] && [ "$3" = -o ] && cp "$fixture" "$4"
""")
    fixture = script("fixture", """#!/usr/bin/python3 -I
import json, os, stat, sys
if sys.argv[1:] == ["--check-running"]:
    sys.exit(1 if os.environ.get("STOPPED") else 0)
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
    brew = script("brew-ssl", """#!/bin/sh
if [ "$1" = version ]; then echo "OpenSSL 3.6.3"; exit 0; fi
if [ "$1" = pkeyutl ] && [ -n "$BROKEN" ]; then exit 1; fi
exec /usr/bin/openssl "$@"
""")
    libre = script("libre-ssl", '#!/bin/sh\necho "LibreSSL 3.3.6"\n')
    receiver = (receiver.replace("/opt/homebrew/opt/openssl@3/bin/openssl", str(brew))
                .replace("/usr/local/opt/openssl@3/bin/openssl", d + "/absent")
                .replace("/usr/bin/openssl", str(libre)))
    test = script("receive", receiver.replace("export PATH=/usr/bin", "export PATH=" + d + ":/usr/bin"))
    stopped = subprocess.run([test], env=dict(env, STOPPED="1"), input=b"", capture_output=True, timeout=10)
    assert stopped.returncode and not stopped.stdout and b"Desktop preflight failed" in stopped.stderr
    print("stopped app rejected before issuing PEM")
    broken = subprocess.run([test], env=dict(env, BROKEN="1"), input=b"", capture_output=True, timeout=10)
    assert broken.returncode and not broken.stdout and b"lacks RSA-OAEP" in broken.stderr
    print("failed OAEP self-test rejected before issuing PEM")
    unsupported = script("unsupported", test.read_text().replace(str(brew), str(libre)))
    missing = subprocess.run([unsupported], env=env, input=b"", capture_output=True, timeout=10)
    assert missing.returncode and not missing.stdout and b"No supported OpenSSL" in missing.stderr
    print("LibreSSL-only system rejected before issuing PEM")
    for case in ("valid", "corrupt", "short", "oversize", "unterminated"):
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
            elif case == "oversize":
                ciphertext = ciphertext.strip() + b"A\n"
            elif case == "unterminated":
                ciphertext = ciphertext.strip()
            out, err = proc.communicate(ciphertext, timeout=10)
            assert not out and b"TEST_ONLY" not in err and b"PRIVATE KEY" not in err
            assert (proc.returncode == 0) == (case == "valid"), err
            assert (b"Mock Desktop received offer." in err) == (case == "valid")
            print(case, "passed")
