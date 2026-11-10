"""Exercise the shipped primer with saved commands and a real loopback server."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
import unittest


REPO = Path(__file__).resolve().parents[1]


class PrimeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.frontend = self.root / "frontend checkout"
        self.app = self.frontend / "app"
        self.app.mkdir(parents=True)
        self.helpers = self.root / "helpers"
        self.helpers.mkdir()
        self.temps = self.root / "private-temps"
        self.temps.mkdir()
        self.log = self.root / "calls"
        self.state = self.root / "server.json"
        self.env = dict(os.environ, HOME=str(self.root), TMPDIR=str(self.temps),
                        PATH=str(self.bin) + os.pathsep + os.environ["PATH"],
                        DEVBOX_CONFIG="/nonexistent", DEVBOX_WARM_BUDGET="1.5",
                        PRIME_TEST_ROOT=str(self.root), PRIME_TEST_CALLS=str(self.log),
                        PRIME_TEST_STATE=str(self.state))
        self.script(self.bin / "aomi-dev", '''
import json, os, pathlib, subprocess, sys
root = pathlib.Path(os.environ["PRIME_TEST_ROOT"])
if sys.argv[1] == "context":
    print((root / "context.json").read_text())
elif sys.argv[1:5] == ["exec", "--repo", "frontend", "fixture"]:
    command = sys.argv[sys.argv.index("--") + 1:]
    env = dict(os.environ, PRIME_TEST_MANAGED="expected-private-fixture")
    raise SystemExit(subprocess.run(command, env=env).returncode)
else:
    raise SystemExit(80)
''')
        helper = '''
import os, pathlib, sys
with open(os.environ["PRIME_TEST_CALLS"], "a") as output:
    output.write(pathlib.Path(sys.argv[0]).name + "\\n")
print("do-not-print-provider-value", flush=True)
raise SystemExit(81 if os.environ.get("PRIME_TEST_PREP_FAIL") else 0)
'''
        self.script(self.helpers / "pnpm-install", helper)
        self.script(self.helpers / "frontend-packages", helper)
        self.vite = self.bin / "vite"
        self.script(self.vite, '''
import http.server, json, os, pathlib, subprocess, sys, time
args = sys.argv[1:]
assert os.environ.get("PRIME_TEST_MANAGED") == "expected-private-fixture"
assert args[args.index("--fixture-option") + 1] == "kept"
assert "--strictPort" in args
host = args[args.index("--host") + 1]
port = int(args[args.index("--port") + 1])
assert host == "127.0.0.1" and port != 9
child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
pathlib.Path(os.environ["PRIME_TEST_STATE"]).write_text(json.dumps({
    "pid": os.getpid(), "child": child.pid, "cwd": os.getcwd(), "port": port}))
pathlib.Path("generated-vite-cache").write_text("preserved")
print("do-not-print-provider-value", flush=True)
if os.environ.get("PRIME_TEST_EXIT"):
    raise SystemExit(82)
class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        with open(os.environ["PRIME_TEST_CALLS"], "a") as output:
            output.write(self.path + "\\n")
        body = b"export const vite = true" if self.path == "/@vite/client" else b'<html><script src="/app.js"></script></html>'
        if self.path == "/" and os.environ.get("PRIME_TEST_NO_SCRIPT"):
            body = b"<html>not ready</html>"
        self.send_response(200)
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *args): pass
http.server.HTTPServer((host, port), Handler).serve_forever()
''')
        self.plan = {"app": "portal", "services": [{
            "name": "frontend", "cwd": str(self.app),
            "command": [str(self.vite), "dev", "--host", "0.0.0.0", "--port", "9", "--fixture-option", "kept"],
        }]}
        self.context = {"plan_path": str(self.root / "plan.json"),
                        "implementation": str(self.helpers / "aomi-dev"),
                        "repositories": {"frontend": str(self.frontend)}}

    def script(self, path, body):
        path.write_text("#!/usr/bin/env python3\n" + body)
        path.chmod(0o755)

    def run_prime(self, **overrides):
        (self.root / "context.json").write_text(json.dumps(self.context))
        (self.root / "plan.json").write_text(json.dumps(self.plan))
        result = subprocess.run([str(REPO / "bin/devbox"), "prime", "fixture"],
                                env=dict(self.env, **overrides), capture_output=True, text=True, timeout=15)
        self.assertNotIn("do-not-print-provider-value", result.stdout + result.stderr)
        self.assertEqual(list(self.temps.iterdir()), [])
        return result

    def assert_stopped(self):
        if not self.state.exists():
            return
        state = json.loads(self.state.read_text())
        for pid in (state["pid"], state["child"]):
            for _ in range(20):
                try:
                    os.kill(pid, 0)
                    stat = Path(f"/proc/{pid}/stat")
                    if stat.exists() and stat.read_text().split()[2] == "Z":
                        break
                except ProcessLookupError:
                    break
                time.sleep(0.05)
            else:
                self.fail(f"primer left process {pid} running")

    def test_saved_command_env_cwd_and_process_group_cleanup(self):
        result = self.run_prime()
        self.assertEqual(result.returncode, 0, result.stderr)
        calls = self.log.read_text().splitlines()
        self.assertEqual(calls[:2], ["pnpm-install", "frontend-packages"])
        self.assertLess(calls.index("/@vite/client"), calls.index("/"))
        self.assertEqual(json.loads(self.state.read_text())["cwd"], str(self.app))
        self.assertEqual((self.app / "generated-vite-cache").read_text(), "preserved")
        self.assert_stopped()

    def test_non_vite_is_explicitly_skipped(self):
        self.plan["services"][0]["command"][0] = "/unused/next"
        result = self.run_prime()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("skipped", result.stdout)
        self.assertFalse(self.state.exists())
        self.assertFalse(self.log.exists())

    def test_missing_public_plan_location_fails_actionably(self):
        self.context.pop("plan_path")
        result = self.run_prime()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("reinstall aomi-dev", result.stderr)

    def test_failed_preparation_never_starts_server(self):
        result = self.run_prime(PRIME_TEST_PREP_FAIL="1")
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.state.exists())

    def test_failed_frontend_cleans_descendants(self):
        result = self.run_prime(PRIME_TEST_EXIT="1")
        self.assertNotEqual(result.returncode, 0)
        self.assert_stopped()

    def test_root_without_scripts_times_out_and_cleans_descendants(self):
        result = self.run_prime(PRIME_TEST_NO_SCRIPT="1", DEVBOX_WARM_BUDGET="0.7")
        self.assertNotEqual(result.returncode, 0)
        self.assert_stopped()


if __name__ == "__main__":
    unittest.main()
