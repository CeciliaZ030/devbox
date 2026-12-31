"""Offline smoke. Stub all Gateway and worker calls except OpenSSL."""
import base64
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("seal", Path(__file__).with_name("seal-offer.py"))
seal = importlib.util.module_from_spec(spec)
spec.loader.exec_module(seal)


class Loopback:
    identity = seal.IDENTITY

    def __init__(self, host, port, timeout):
        assert (host, port) == ("127.0.0.1", 29142)

    def request(self, method, path):
        assert (method, path) == ("GET", "/.well-known/t3/environment")

    def getresponse(self):
        return self

    status = 200

    def read(self, _):
        return json.dumps({"environmentId": self.identity}).encode()

    def close(self):
        pass


def smoke(root):
    seal.HTTPConnection = Loopback
    seal.STATE = root / "state"
    db = sqlite3.connect(seal.STATE)
    with db:
        db.execute("CREATE TABLE assignments(manager, sandbox, port)")
        db.execute("CREATE TABLE suspended(manager)")
        db.execute("INSERT INTO assignments VALUES('manager-smoke', ?, 29142)", (seal.WORKER,))
    seal.CHECK = root / "check.py"
    seal.CHECK.write_text('print("ignored")')
    for exe, body in [
        ("ready", f"echo {seal.IDENTITY}"),
        ("t3", '''test "$1 $2 $3" = "auth pairing create" || exit 1
echo issued >> "$MARKER"
echo '{"credential":"TEST_ONLY_123","id":"fixture"}' '''),
        ("runner", f'''test "$1 $2 $3 $4" = "sandbox exec {seal.WORKER} --" || exit 1
shift 4
exec "$@"'''),
    ]:
        path = root / exe
        path.write_text("#!/bin/sh\nset -eu\n" + body + "\n")
        path.chmod(0o700)
    seal.CLI = str(root / "runner")
    marker = root / "issued"
    os.environ.update(PATH=f"{root}:/usr/bin:/bin", MARKER=str(marker))
    key = root / "private"
    seal.run("openssl", "genrsa", "-out", key, "3072")
    pub = seal.run("openssl", "rsa", "-in", key, "-pubout")

    def invoke(args, data=pub, reject=False):
        result = io.StringIO()
        with patch.object(sys, "stdin", io.TextIOWrapper(io.BytesIO(data))), contextlib.redirect_stdout(result):
            try:
                seal.main(args)
            except (ValueError, subprocess.CalledProcessError):
                if not reject:
                    raise
                assert not result.getvalue() and not marker.exists()
                return
        assert not reject
        return result.getvalue()

    assert invoke([]) == "" and not marker.exists()
    invoke(["--issue"], b"invalid", True)
    invoke(["--issue"], pub + pub, True)
    invoke(["--issue"], seal.run("openssl", "rsa", "-pubout",
                                 data=seal.run("openssl", "genrsa", "2048")), True)
    db.execute("INSERT INTO suspended VALUES('manager-smoke')")
    db.commit()
    invoke(["--issue"], reject=True)
    db.execute("DELETE FROM suspended")
    db.execute("UPDATE assignments SET port=29143")
    db.commit()
    invoke(["--issue"], reject=True)
    db.execute("UPDATE assignments SET port=29142")
    db.commit()
    db.close()
    with patch.object(Loopback, "identity", "wrong"):
        invoke(["--issue"], reject=True)
    seal.CHECK.write_text('raise SystemExit(1)')
    invoke(["--issue"], reject=True)
    seal.CHECK.write_text('print("ignored")')
    offer = invoke(["--issue"])
    assert marker.read_text() == "issued\n"
    plain = seal.run("openssl", "pkeyutl", "-decrypt", "-inkey", key,
                     "-pkeyopt", "rsa_padding_mode:oaep", "-pkeyopt", "rsa_oaep_md:sha256",
                     "-pkeyopt", "rsa_mgf1_md:sha256", data=base64.b64decode(offer.strip(), validate=True))
    assert json.loads(plain) == dict(origin=seal.ORIGIN, environmentId=seal.IDENTITY,
                                    credential="TEST_ONLY_123")


with tempfile.TemporaryDirectory() as tmp:
    smoke(Path(tmp))
print("Offline offer checks passed")
