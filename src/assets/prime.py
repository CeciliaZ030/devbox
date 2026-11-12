import json, os, pathlib, re, signal, socket, subprocess, sys, tempfile, time
import urllib.error, urllib.request


class PrimeFailure(Exception):
    pass


def stop(process):
    try:
        os.killpg(process.pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    try:
        process.wait(timeout=5)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        process.wait(timeout=5)
    # A server can exit before a descendant; always terminate its whole group.
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass


def main():
    context = json.loads(pathlib.Path(sys.argv[1]).read_text())
    plan_path = context.get("plan_path")
    if not plan_path:
        raise PrimeFailure("aomi-dev context has no plan_path; reinstall aomi-dev from the backend checkout")
    plan = json.loads(pathlib.Path(plan_path).read_text())
    frontend = next((service for service in plan["services"] if service["name"] == "frontend"), None)
    if frontend is None or not frontend["command"] or pathlib.Path(frontend["command"][0]).name != "vite":
        print("prime: skipped (saved frontend is not Vite)", flush=True)
        return
    command = list(frontend["command"])
    if not all(isinstance(arg, str) for arg in command):
        raise PrimeFailure("saved frontend command is invalid")
    budget = float(sys.argv[2])
    if budget <= 0:
        raise PrimeFailure("DEVBOX_WARM_BUDGET must be positive")
    deadline = time.monotonic() + budget

    def remaining():
        seconds = deadline - time.monotonic()
        if seconds <= 0:
            raise PrimeFailure("Vite priming budget exhausted")
        return seconds

    helpers = pathlib.Path(context["implementation"]).parent
    root = pathlib.Path(context["repositories"]["frontend"])
    with tempfile.TemporaryFile() as output:
        # These are aomi-dev's canonical, fingerprinted preparation helpers.
        # This entire command already owns an aomi-dev frontend resource grant.
        preparation = [
            [sys.executable, str(helpers / "pnpm-install"), "--require", command[0]],
            [sys.executable, str(helpers / "frontend-packages"), "--app", plan["app"], "--cwd", str(root)],
        ]
        for prepare in preparation:
            process = subprocess.Popen(prepare, cwd=root, stdout=output, stderr=output, start_new_session=True)
            try:
                if process.wait(timeout=remaining()) != 0:
                    raise PrimeFailure("frontend preparation failed; run the canonical frontend dependency/package helpers to inspect it")
            finally:
                stop(process)
        with socket.socket() as reservation:
            reservation.bind(("127.0.0.1", 0))
            port = reservation.getsockname()[1]
        for flag, value in (("--host", "127.0.0.1"), ("--port", str(port))):
            if flag not in command or command.index(flag) + 1 >= len(command):
                raise PrimeFailure("saved Vite command lacks an explicit host/port")
            command[command.index(flag) + 1] = value
        if "--strictPort" not in command:
            command.append("--strictPort")
        process = subprocess.Popen(command, cwd=frontend["cwd"], stdout=output, stderr=output, start_new_session=True)
        try:
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            for path in ("/@vite/client", "/"):
                while True:
                    if process.poll() is not None:
                        raise PrimeFailure("saved Vite frontend exited during priming")
                    try:
                        with opener.open(f"http://127.0.0.1:{port}{path}", timeout=min(60, remaining())) as response:
                            body = response.read(8 * 1024 * 1024)
                            ready = response.status == 200 and bool(body)
                            if path == "/":
                                ready = ready and bool(re.search(rb"<script\b[^>]*\bsrc\s*=", body, re.I))
                            if ready:
                                break
                    except (OSError, urllib.error.URLError):
                        pass
                    time.sleep(min(0.2, remaining()))
            print("prime: saved Vite frontend ready; generated caches preserved", flush=True)
        finally:
            stop(process)


def interrupted(signum, frame):
    raise KeyboardInterrupt


signal.signal(signal.SIGTERM, interrupted)
try:
    main()
except PrimeFailure as error:
    print(f"prime: {error}", file=sys.stderr)
    raise SystemExit(1)
except (OSError, ValueError, KeyError, TypeError, subprocess.TimeoutExpired, KeyboardInterrupt):
    print("prime: could not complete saved frontend priming", file=sys.stderr)
    raise SystemExit(1)
