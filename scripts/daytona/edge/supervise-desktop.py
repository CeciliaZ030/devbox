"""Private 18082 smoke route only. Stop by deleting its named Daytona session."""
import fcntl
import json
import os
from pathlib import Path
import signal
import sqlite3
import subprocess as sp
import time
from http.client import HTTPConnection

root = Path(__file__).resolve().parent
os.chdir(root)
os.umask(0o077)
lock = open('supervisor.lock', 'a')
fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
env = dict(PATH='/usr/bin:/bin', HOME=str(root), EDGE_HOST='t3-gateway.zhangyixin319.workers.dev')
binary = '/opt/daytona-gateway/bin/caddy'
cmd = [binary, 'run', '--config', 'Desktop.Caddyfile', '--adapter', 'caddyfile']
worker = 'sbx_ByMvyzPNogSzDC3FinLMG6-us-east-ric-1'
identity = 'c4d72f79-d60c-4f73-84c0-998821a81c2b'
stop = False

def shutdown(*_):
    global stop
    stop = True

def assigned():
    db = sqlite3.connect('file:/home/user/gateway-state/assignments.sqlite?mode=ro', uri=True)
    try:
        return db.execute('select manager,sandbox from assignments where port=29142').fetchall() == [('manager-smoke', worker)]
    finally:
        db.close()

def ready():
    c = HTTPConnection('127.0.0.1', 29142, timeout=3)
    try:
        c.request('GET', '/.well-known/t3/environment')
        r = c.getresponse()
        return r.status == 200 and json.load(r)['environmentId'] == identity
    except (OSError, ValueError, KeyError):
        return False
    finally:
        c.close()

for sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
    signal.signal(sig, shutdown)
while not stop and assigned():
    if ready():
        p = sp.Popen(cmd, stdin=sp.DEVNULL, stdout=sp.DEVNULL, stderr=sp.DEVNULL, env=env)
        try:
            while not stop and p.poll() is None and assigned():
                time.sleep(2)
        finally:
            if p.poll() is None:
                p.terminate()
                p.wait(timeout=10)
    if not stop:
        time.sleep(5)
