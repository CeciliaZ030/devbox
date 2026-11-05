#!/usr/bin/env -S python3 -I
"""Phase 1 import into the 1Password "Aomi Dev" vault. See README.md."""
import argparse, json, os, re, shutil, subprocess, sys, tempfile
from pathlib import Path

if sys.version_info < (3, 11):
    raise SystemExit(f"op-import-phase1.py needs Python 3.11 or newer for tomllib. This is {sys.version.split()[0]}.")

HOME = Path.home()


class ProdGuard:
    """Refuses anything that looks like a production secret."""

    NAME_PATTERNS = [
        re.compile(r"(^|_)PROD(UCTION)?($|_)", re.I),
        re.compile(r"^AOMI_.*_PRIVATE_KEY_PRODUCTION$"),
    ]
    PROD_HOSTS = {
        "aomi.dev", "api.aomi.dev", "chat.aomi.dev", "build.aomi.dev",
        "agent.aomi.dev", "payment.aomi.dev", "commit.aomi.dev",
    }
    URL = re.compile(r"^[a-z][a-z0-9+.-]*://(?:[^@/]*@)?([^/:?#]+)", re.I)

    def name_reason(self, name):
        for pattern in self.NAME_PATTERNS:
            if pattern.search(name):
                return "production-looking name"
        return None

    def label_reason(self, label):
        return "production-looking label" if re.search(r"prod", label, re.I) else None

    def value_reason(self, value):
        match = self.URL.match(value.strip())
        if not match:
            return None
        host = match.group(1).lower()
        if host in self.PROD_HOSTS or "prod" in host:
            return "production host in value"
        return None


class Entry:
    def __init__(self, env, item, field, source, kind="CONCEALED", optional=False):
        self.env, self.item, self.field = env, item, field
        self.source, self.kind, self.optional = source, kind, optional
        self.value = None
        self.origin = None
        self.status = None


class Sources:
    """Reads values from where they live on the Mac today. Never prints them."""

    def __init__(self, zshenv, official_toml):
        self.zshenv_path = zshenv
        self.zshenv = self._parse_shell(zshenv)
        self.official_path = official_toml
        self.official = self._parse_toml(official_toml) if official_toml else {}

    @staticmethod
    def _parse_shell(path):
        values = {}
        if not path.exists():
            return values
        line_re = re.compile(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$")
        for raw in path.read_text(encoding="utf-8", errors="replace").splitlines():
            match = line_re.match(raw)
            if not match:
                continue
            name, rest = match.group(1), match.group(2).strip()
            if rest[:1] == '"' and rest.endswith('"') and len(rest) >= 2:
                body = rest[1:-1]
                shaped = "$(" not in body and "`" not in body and not re.search(r"\$[A-Za-z_{]", body)
                values[name] = body if shaped else None
            elif rest[:1] == "'" and rest.endswith("'") and len(rest) >= 2:
                values[name] = rest[1:-1]
            elif rest and not rest.startswith("$") and "`" not in rest:
                values[name] = re.split(r"\s+#", rest, maxsplit=1)[0]
            else:
                values[name] = None  # command substitution or $'..': unsupported shape
        return values

    @staticmethod
    def _parse_toml(path):
        import tomllib
        with open(path, "rb") as handle:
            return tomllib.load(handle).get("apps", {})

    def resolve(self, entry):
        kind, _, ref = entry.source.partition(":")
        if kind == "zshenv":
            if ref in self.zshenv:
                if self.zshenv[ref] is None:
                    return None, f"{self.zshenv_path} (unsupported shape)"
                return self.zshenv[ref], str(self.zshenv_path)
            if os.environ.get(ref):
                return os.environ[ref], "shell environment"
            return None, "not found on this Mac"
        if kind == "toml":
            app, _, slot = ref.partition(".")
            value = self.official.get(app, {}).get(slot)
            return (value or None), str(self.official_path)
        if kind == "generate":
            return None, f"generate ({ref})"
        raise SystemExit(f"unknown source kind for {entry.env}")

    @staticmethod
    def generate(kind):
        import secrets
        if kind == "hex32":
            return secrets.token_hex(32)
        if kind == "app-secret-key":
            return "dev-1:" + secrets.token_hex(32)
        raise SystemExit(f"unknown generator {kind}")


class Plan:
    TAGS = ["aomi", "phase1", "dev"]

    BASE = [
        Entry("ANTHROPIC_API_KEY", "Anthropic", "credential", "zshenv:ANTHROPIC_API_KEY"),
        Entry("OPENAI_API_KEY", "OpenAI", "credential", "zshenv:OPENAI_API_KEY"),
        Entry("OPENROUTER_API_KEY", "OpenRouter", "credential", "zshenv:OPENROUTER_API_KEY"),
        Entry("BLOCKRUN_API_KEY", "BlockRun", "credential", "zshenv:BLOCKRUN_API_KEY", optional=True),
        Entry("ALCHEMY_API_KEY", "Alchemy", "credential", "zshenv:ALCHEMY_API_KEY"),
        Entry("ETHERSCAN_API_KEY", "Etherscan", "credential", "zshenv:ETHERSCAN_API_KEY"),
        Entry("HELIUS_API_KEY", "Helius", "credential", "zshenv:HELIUS_API_KEY", optional=True),
        Entry("INFURA_API_KEY", "Infura", "credential", "zshenv:INFURA_API_KEY", optional=True),
        Entry("ANKR_API_KEY", "Ankr", "credential", "zshenv:ANKR_API_KEY", optional=True),
        Entry("BRAVE_SEARCH_API_KEY", "Brave Search", "credential", "zshenv:BRAVE_SEARCH_API_KEY"),
        Entry("FIRECRAWL_API_KEY", "Firecrawl", "credential", "zshenv:FIRECRAWL_API_KEY", optional=True),
        Entry("PARA_SECRET_API_KEY", "Para Staging", "secret_api_key", "zshenv:PARA_SECRET_API_KEY", optional=True),
        Entry("PARA_TEST_AGENT_WALLET_ID", "Para Staging", "test_agent_wallet_id", "zshenv:PARA_TEST_AGENT_WALLET_ID", "STRING", optional=True),
        Entry("PARA_TEST_AGENT_ADDRESS", "Para Staging", "test_agent_address", "zshenv:PARA_TEST_AGENT_ADDRESS", "STRING", optional=True),
        Entry("PIMLICO_API_KEY", "Pimlico", "credential", "zshenv:PIMLICO_API_KEY", optional=True),
        Entry("PIMLICO_SPONSORSHIP_POLICY_ID", "Pimlico", "sponsorship_policy_id", "zshenv:PIMLICO_SPONSORSHIP_POLICY_ID", "STRING", optional=True),
        Entry("BANANA_PRIVATE_KEY", "Banana Test Wallet", "private_key", "zshenv:BANANA_PRIVATE_KEY"),
        Entry("AOMI_BOT_TOKEN_ENCRYPTION_KEY", "Backend Dev Keys", "bot_token_encryption_key", "generate:hex32"),
        Entry("AOMI_APP_SECRET_KEY", "Backend Dev Keys", "app_secret_key", "generate:app-secret-key"),
    ]
    OFFICIAL_SLOTS = [
        ("cambrian", "CAMBRIAN_API_KEY"), ("vaultsfyi", "VAULTS_FYI_API_KEY"),
        ("dune", "DUNE_API_KEY"), ("lifi", "LIFI_API_KEY"), ("neynar", "NEYNAR_API_KEY"),
        ("stablefx", "STABLEFX_API_KEY"), ("x", "X_API_KEY"), ("zerox", "ZEROX_API_KEY"),
    ]

    def __init__(self, args):
        self.args = args
        self.guard = ProdGuard()
        self.entries = list(self.BASE)
        if args.official_toml:
            self.entries += [
                Entry(f"{slot} (toml)", "Official Apps", slot, f"toml:{app}.{slot}")
                for app, slot in self.OFFICIAL_SLOTS
            ]
        self.sources = Sources(args.zshenv, args.official_toml)

    def resolve(self):
        refused = []
        for reason in filter(None, [self.guard.label_reason(self.args.vault)]):
            refused.append((f"vault {self.args.vault}", reason))
        for entry in self.entries:
            entry.value, entry.origin = self.sources.resolve(entry)
            reason = (
                self.guard.name_reason(entry.env.split(" ")[0])
                or self.guard.label_reason(entry.item)
                or self.guard.label_reason(entry.field)
                or (self.guard.value_reason(entry.value) if entry.value else None)
            )
            if reason:
                entry.status = f"REFUSED ({reason})"
                entry.value = None
                refused.append((entry.env, reason))
            elif entry.source.startswith("generate:"):
                entry.status = "generate if absent"
            elif entry.value:
                entry.status = "ready"
            else:
                entry.status = "missing (optional)" if entry.optional else "MISSING"
        return refused


class OnePassword:
    """Thin wrapper over the op CLI. Output is captured and never printed."""

    def __init__(self, vault):
        self.vault = vault
        if not shutil.which("op"):
            raise SystemExit("op CLI not found. Install it and run `op signin` first.")
        self._run(["op", "whoami"], "op is not signed in. Run `op signin`.")
        self._run(["op", "vault", "get", vault], f"vault {vault!r} not found or not readable.")
        if "--template" not in self._run(["op", "item", "edit", "--help"], "op item edit --help failed."):
            raise SystemExit("this op version lacks `op item edit --template`. Update the op CLI.")
        self.tmp = Path(tempfile.mkdtemp(prefix="op-import-"))
        os.chmod(self.tmp, 0o700)

    @staticmethod
    def _run(cmd, failure):
        result = subprocess.run(cmd, capture_output=True, text=True)
        if result.returncode != 0:
            raise SystemExit(failure)
        return result.stdout

    def get(self, title):
        """Returns the one item titled `title`, or None when the vault has none.

        Fails closed: a failed or unparseable listing, or two items with the
        same title, stops the run. A wrong "absent" answer would create a
        duplicate item and regenerate the dev encryption keys.
        """
        listing = self._run(
            ["op", "item", "list", "--vault", self.vault, "--format", "json"],
            f"op item list failed in vault {self.vault!r}. Nothing was written for {title!r}.",
        )
        try:
            items = json.loads(listing)
        except ValueError:
            items = None
        if not isinstance(items, list) or not all(
            isinstance(i, dict) and isinstance(i.get("id"), str) and isinstance(i.get("title"), str) for i in items
        ):
            raise SystemExit(f"op item list returned unreadable output. Nothing was written for {title!r}.")
        matches = [i for i in items if i["title"] == title]
        if not matches:
            return None
        if len(matches) > 1:
            ids = ", ".join(i["id"] for i in matches)
            raise SystemExit(f"{len(matches)} items are titled {title!r} ({ids}). Merge them by hand, then rerun.")
        item_id = matches[0]["id"]
        output = self._run(
            ["op", "item", "get", item_id, "--vault", self.vault, "--format", "json"],
            f"op item get {item_id} failed. Nothing was written for {title!r}.",
        )
        try:
            item = json.loads(output)
        except ValueError:
            raise SystemExit(f"op item get {item_id} returned unreadable output. Nothing was written for {title!r}.")
        if item.get("id") != item_id:
            raise SystemExit(f"op item get {item_id} returned a different item. Nothing was written for {title!r}.")
        return item

    def upsert(self, title, entries):
        existing = self.get(title)
        item = existing or {"title": title, "category": "API_CREDENTIAL", "fields": []}
        item["tags"] = sorted(set(item.get("tags", [])) | set(Plan.TAGS))
        fields = item.setdefault("fields", [])
        changed = []
        for entry in entries:
            current = next((f for f in fields if f.get("label") == entry.field), None)
            if entry.source.startswith("generate:"):
                if current and current.get("value"):
                    continue  # never replace a generated dev key
                entry.value = Sources.generate(entry.source.partition(":")[2])
            if not entry.value:
                continue
            if current is None:
                current = {"label": entry.field, "type": entry.kind}
                if entry.field == "credential":
                    current["id"] = "credential"
                fields.append(current)
            current["value"] = entry.value
            current["type"] = entry.kind
            changed.append(entry.field)
        if not changed:
            return "unchanged"
        path = self.tmp / "item.json"
        descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
                json.dump(item, handle)
            if existing:
                cmd = ["op", "item", "edit", existing["id"], "--vault", self.vault, f"--template={path}"]
            else:
                cmd = ["op", "item", "create", "--vault", self.vault, f"--template={path}"]
            self._run(cmd, f"op failed on item {title!r}. Values were not printed.")
        finally:
            path.unlink(missing_ok=True)
        return ("updated " if existing else "created ") + ", ".join(changed)

    def close(self):
        shutil.rmtree(self.tmp, ignore_errors=True)


def main():
    parser = argparse.ArgumentParser(prog="op-import-phase1.py")
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--vault", default="Aomi Dev")
    parser.add_argument("--official-toml", type=Path, default=None)
    parser.add_argument("--zshenv", type=Path, default=HOME / ".zshenv")
    args = parser.parse_args()
    if args.official_toml and not args.official_toml.is_file():
        raise SystemExit(f"--official-toml {args.official_toml} is not a file.")

    plan = Plan(args)
    refused = plan.resolve()
    for e in plan.entries:
        print(f"{e.item}/{e.field}  {e.origin.replace(str(HOME), '~')}  {e.status}")
    if refused:
        raise SystemExit("\n".join(["refused:"] + [f"  {name}: {reason}" for name, reason in refused]
                                   + ["Nothing was written."]))
    if not args.apply:
        return

    op = OnePassword(args.vault)
    try:
        by_item = {}
        for entry in plan.entries:
            by_item.setdefault(entry.item, []).append(entry)
        for title, entries in by_item.items():
            print(f"{title}: {op.upsert(title, entries)}")
    finally:
        op.close()
        for entry in plan.entries:
            entry.value = None


main()
