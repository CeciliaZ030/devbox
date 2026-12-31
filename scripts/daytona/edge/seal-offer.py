#!/usr/bin/python3 -I
"""Trusted Gateway only. --issue reads a verified, ephemeral Mac RSA-3072 public PEM
from stdin. The worker seals the offer before Daytona can capture its stdout.
Success writes one base64 ciphertext, or nothing in default check-only mode.
"""
import base64
from contextlib import closing
from http.client import HTTPConnection
from pathlib import Path
import sqlite3
import subprocess
import sys

ORIGIN = "https://t3-gateway.zhangyixin319.workers.dev"
IDENTITY = "c4d72f79-d60c-4f73-84c0-998821a81c2b"
WORKER = "sbx_ByMvyzPNogSzDC3FinLMG6-us-east-ric-1"
STATE = Path("/home/user/gateway-state/assignments.sqlite")
CLI = "/opt/daytona-gateway/bin/daytona"
CHECK = Path(__file__).with_name("desktop-check.py")

# Pass only public inputs to sandbox exec. Run the sensitive part inside the worker.
ISSUER = r'''
import base64, json, os, re, subprocess, sys, tempfile

def run(*args, data=b""):
    return subprocess.run(args, input=data, capture_output=True, timeout=15, check=True).stdout

def issue():
    origin, identity, public = sys.argv[1:]
    with tempfile.NamedTemporaryFile() as f:
        f.write(base64.b64decode(public, validate=True))
        f.flush()
        def seal(code):
            message = json.dumps(dict(origin=origin, environmentId=identity, credential=code),
                                 separators=(",", ":")).encode()
            result = run("openssl", "pkeyutl", "-encrypt", "-pubin", "-inkey", f.name,
                         "-pkeyopt", "rsa_padding_mode:oaep", "-pkeyopt", "rsa_oaep_md:sha256",
                         "-pkeyopt", "rsa_mgf1_md:sha256", data=message)
            if len(result) != 384:
                raise ValueError
            return base64.b64encode(result).decode()
        seal("x" * 128)  # Ensure the largest accepted payload fits before minting.
        if run("ready").decode().strip() != identity:
            raise ValueError
        pair = json.loads(run("t3", "auth", "pairing", "create", "--label",
                              "smoke-desktop-edge", "--ttl", "3m", "--json"))
        try:
            code = pair["credential"]
            if not re.fullmatch(r"[a-zA-Z0-9._~-]{8,128}", code):
                raise ValueError
            print(seal(code), flush=True)
        except Exception:
            run("t3", "auth", "pairing", "revoke", pair["id"])
            raise

try:
    issue()
except Exception:
    sys.exit(1)
'''


def run(*args, data=b""):
    return subprocess.run(args, input=data, capture_output=True, check=True, timeout=100).stdout


def verify():
    import json
    if STATE.is_symlink():
        raise ValueError
    with closing(sqlite3.connect(STATE.as_uri() + "?mode=ro", uri=True)) as db:
        rows = db.execute("SELECT manager,sandbox,port FROM assignments "
                          "WHERE manager=? OR sandbox=? OR port=29142",
                          ("manager-smoke", WORKER)).fetchall()
        if rows != [("manager-smoke", WORKER, 29142)]:
            raise ValueError
        if db.execute("SELECT 1 FROM suspended WHERE manager='manager-smoke'").fetchone():
            raise ValueError
    with closing(HTTPConnection("127.0.0.1", 29142, timeout=5)) as conn:
        conn.request("GET", "/.well-known/t3/environment")
        response = conn.getresponse()
        if response.status != 200 or json.loads(response.read(32768))["environmentId"] != IDENTITY:
            raise ValueError


def main(args):
    if args not in ([], ["--issue"]):
        raise ValueError
    if args:
        public = sys.stdin.buffer.read(4097)
        if len(public) > 4096 or not public.startswith(b"-----BEGIN PUBLIC KEY-----"):
            raise ValueError
        rsa = run("openssl", "rsa", "-pubin", "-pubout", data=public)
        if rsa.strip() != public.strip() or b"Public-Key: (3072 bit)" not in run(
                "openssl", "rsa", "-pubin", "-text", "-noout", data=rsa).splitlines():
            raise ValueError
    verify()
    run(sys.executable, "-I", CHECK)
    verify()
    worker = (CLI, "sandbox", "exec", WORKER, "--")
    if run(*worker, "ready").decode().strip() != IDENTITY:
        raise ValueError
    if args:
        output = run(*worker, "python3", "-I", "-c", ISSUER, ORIGIN, IDENTITY,
                     base64.b64encode(rsa).decode()).strip()
        if len(base64.b64decode(output, validate=True)) != 384:
            raise ValueError
        print(output.decode("ascii"))


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except Exception:
        sys.exit("Desktop offer check or delivery failed. Do not retry issuance automatically.")
