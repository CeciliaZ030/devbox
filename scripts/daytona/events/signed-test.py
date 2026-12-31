"""Run inside the patched upstream checkout. Only a disposable local callback is used."""
from pathlib import Path
import subprocess

root = Path.cwd()
server = root / "apps/server"
folder = server / "src/milestones"
source = (folder / "MilestoneEvents.test.ts").read_text()
start = source.index('it.effect("delivers one signed event')
before, test = source[:start], source[start:]
before = before.replace('label: "Bot", access: "read-only"', 'label: "Bot", access: "full-access"')
test = test.replace('hub.publish(settled("a"))',
                    'hub.publish({ ...settled("a"), environmentId: "source-west" })', 1)
test = test.replace('data: { id: "a" }', 'data: { id: "a", environmentId: "source-west" }', 1)
if test.count('environmentId: "source-west"') != 2 or 'label: "Bot", access: "full-access"' not in before:
    raise SystemExit("Unexpected upstream fixture")
fixture = folder / "ForwardSigned.test.ts"
with fixture.open("x") as f:
    f.write(before + test)
try:
    subprocess.run([root / "node_modules/.bin/vp", "test", "run", str(fixture.relative_to(server)),
                    "-t", "delivers one signed event"], cwd=server, check=True)
finally:
    fixture.unlink()
