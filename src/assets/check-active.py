import sqlite3
import sys
from pathlib import Path

# Read the local T3 projection without printing prompts or credentials.
database = Path(sys.argv[1]) / "userdata/statev2.sqlite"
if not database.exists():
    raise SystemExit("Cannot check active T3 work: state database missing")
with sqlite3.connect(database.as_uri() + "?mode=ro", uri=True) as connection:
    count = connection.execute(
        "SELECT count(*) FROM orchestration_v2_projection_runs "
        "WHERE status IN ('preparing','queued','starting','running','waiting')"
    ).fetchone()[0]
if count:
    raise SystemExit(f"{count} active T3 run(s); finish or cancel them before stopping/deleting")
