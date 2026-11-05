#!/usr/bin/env bash
# Phase 1 import into the 1Password "Aomi Dev" vault.
#
# Cecilia runs this once on her Mac after the 1Password Business account and
# the "Aomi Dev" vault exist. It reads each dev or staging value from where it
# lives today and creates or updates one 1Password item per provider.
#
# Usage:
#   op-import-phase1.sh                 dry run (default). No op login needed.
#   op-import-phase1.sh --apply         write to 1Password (needs `op signin`).
#   op-import-phase1.sh --check-guard   show what the production guard refuses.
#
# Options:
#   --vault NAME              target vault (default "Aomi Dev")
#   --include-official-apps   also import the official bundle app keys
#   --official-toml PATH      read official app keys from this file
#   --zshenv PATH             shell env file to read (default ~/.zshenv)
#
# Safety:
#   * Values never reach stdout, stderr, argv or logs. They move from the
#     source file into a 0600 JSON template in a private temp dir, which
#     `op item create|edit --template` reads and the script then deletes.
#   * Any variable, item, field, vault or URL host that looks like production
#     stops the run before the first write.
#   * Existing fields that are already set are overwritten only for imported
#     values. Generated dev keys are created once and never replaced.
set -euo pipefail

IFS= read -r -d '' PROGRAM <<'PY' || true
import argparse, glob, json, os, re, shutil, subprocess, sys, tempfile
from pathlib import Path

HOME = Path.home()
CODE = HOME / "Code"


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
        if kind == "env":
            if os.environ.get(ref):
                return os.environ[ref], "shell environment"
            return None, "not found on this Mac"
        raise SystemExit(f"unknown source kind for {entry.env}")

    @staticmethod
    def generate(kind):
        import secrets
        if kind == "hex32":
            return secrets.token_hex(32)
        if kind == "app-secret-key":
            return "dev-1:" + secrets.token_hex(32)
        raise SystemExit(f"unknown generator {kind}")


class OfficialToml:
    ROOTS = [CODE / "product-mono-worktrees", CODE / ".worktrees"]
    PREFERRED = [
        CODE / "product-mono-worktrees/migration-retry-main/aomi/bin/backend/official_apps.secrets.toml",
        CODE / "product-mono-worktrees/verify-staging-release-20260917/aomi/bin/backend/official_apps.secrets.toml",
    ]

    @classmethod
    def copies(cls):
        found = []
        for root in cls.ROOTS:
            found += glob.glob(str(root / "**/aomi/bin/backend/official_apps.secrets.toml"), recursive=True)
        return sorted(set(found))

    @classmethod
    def default(cls):
        for path in cls.PREFERRED:
            if path.exists():
                return path
        copies = cls.copies()
        return Path(copies[0]) if copies else None

    @classmethod
    def identical(cls, copies):
        blobs = {Path(c).read_bytes() for c in copies}
        return len(blobs) <= 1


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
        if args.include_official_apps:
            self.entries += [
                Entry(f"{slot} (toml)", "Official Apps", slot, f"toml:{app}.{slot}")
                for app, slot in self.OFFICIAL_SLOTS
            ]
        self.sources = Sources(args.zshenv, args.official_toml if args.include_official_apps else None)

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

    def report(self, refused):
        width = (20, 26, 30, 44)
        print(f"vault: {self.args.vault}")
        header = ("ITEM", "FIELD", "ENV NAME", "SOURCE")
        print("  ".join(h.ljust(w) for h, w in zip(header, width)) + "  STATUS")
        for e in self.entries:
            origin = e.origin.replace(str(HOME), "~")
            if len(origin) > width[3]:
                origin = "..." + origin[-(width[3] - 3):]
            cols = (e.item, e.field, e.env, origin)
            print("  ".join(c.ljust(w) for c, w in zip(cols, width)) + f"  {e.status}")
        if not self.args.include_official_apps:
            print("Official Apps        (8 slots)                   skipped: pass --include-official-apps")
        counts = {}
        for e in self.entries:
            key = e.status.split(" ")[0]
            counts[key] = counts.get(key, 0) + 1
        items = sorted({e.item for e in self.entries})
        print(f"\nsummary: {len(items)} items, {len(self.entries)} fields: "
              + ", ".join(f"{v} {k}" for k, v in sorted(counts.items())))
        copies = OfficialToml.copies()
        if copies:
            same = "identical" if OfficialToml.identical(copies) else "DIFFERENT"
            print(f"official_apps.secrets.toml: {len(copies)} stray copies found, contents {same}")
        self.report_unmapped()
        if refused:
            print("\nrefused entries:")
            for name, reason in refused:
                print(f"  {name}: {reason}")

    def report_unmapped(self):
        mapped = {e.source.partition(":")[2] for e in self.entries if e.source.startswith("zshenv:")}
        names = sorted(n for n in self.sources.zshenv if n not in mapped and n != "PATH")
        refused = [n for n in names if self.guard.name_reason(n)]
        other = [n for n in names if n not in refused]
        print(f"\nother names in {str(self.sources.zshenv_path).replace(str(HOME), '~')} (not imported in phase 1):")
        print(f"  refused as production-looking ({len(refused)}): {', '.join(refused) or '-'}")
        print(f"  out of phase 1 scope ({len(other)}): {', '.join(other) or '-'}")


class OnePassword:
    """Thin wrapper over the op CLI. Output is captured and never printed."""

    def __init__(self, vault):
        self.vault = vault
        if not shutil.which("op"):
            raise SystemExit("op CLI not found. Install it and run `op signin` first.")
        self._run(["op", "whoami"], "op is not signed in. Run `op signin`.")
        self._run(["op", "vault", "get", vault], f"vault {vault!r} not found or not readable.")
        help_text = subprocess.run(["op", "item", "edit", "--help"], capture_output=True, text=True).stdout
        if "--template" not in help_text:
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
        listing = subprocess.run(
            ["op", "item", "list", "--vault", self.vault, "--format", "json"],
            capture_output=True, text=True,
        )
        if listing.returncode != 0:
            raise SystemExit(f"op item list failed in vault {self.vault!r} (exit {listing.returncode}). Nothing was written for {title!r}.")
        try:
            matches = [i for i in json.loads(listing.stdout or "[]") if i.get("title") == title]
        except (ValueError, AttributeError):
            raise SystemExit(f"op item list returned unreadable output. Nothing was written for {title!r}.")
        if not matches:
            return None
        if len(matches) > 1:
            ids = ", ".join(i.get("id", "?") for i in matches)
            raise SystemExit(f"{len(matches)} items are titled {title!r} ({ids}). Merge them by hand, then rerun.")
        item_id = matches[0].get("id")
        result = subprocess.run(
            ["op", "item", "get", item_id, "--vault", self.vault, "--format", "json"],
            capture_output=True, text=True,
        )
        if result.returncode != 0:
            raise SystemExit(f"op item get {item_id} failed (exit {result.returncode}). Nothing was written for {title!r}.")
        try:
            item = json.loads(result.stdout)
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
            result = subprocess.run(cmd, capture_output=True, text=True)
        finally:
            path.unlink(missing_ok=True)
        if result.returncode != 0:
            raise SystemExit(f"op failed on item {title!r} (exit {result.returncode}). Values were not printed.")
        return ("updated " if existing else "created ") + ", ".join(changed)

    def close(self):
        shutil.rmtree(self.tmp, ignore_errors=True)


def check_guard():
    guard = ProdGuard()
    samples = [
        ("name", "AOMI_ADMIN_SERVICE_PRIVATE_KEY_PRODUCTION"),
        ("name", "PRODUCTION_ADMIN_PRIVATE_KEY"),
        ("name", "TF_TOKEN_PRODUCTION"),
        ("name", "AOMI_STRIPE_SECRET_KEY_PROD"),
        ("name", "AOMI_PORTAL_SERVICE_PRIVATE_KEY_STAGING"),
        ("name", "ANTHROPIC_API_KEY"),
        ("label", "Aomi Prod"),
        ("label", "Aomi Dev"),
        ("value", "https://api.aomi.dev/v1"),
        ("value", "https://prometheus-prod-56-prod-us-east-2.grafana.net/api"),
        ("value", "https://chat-staging.aomi.dev"),
        ("value", "http://localhost:8080"),
    ]
    for kind, sample in samples:
        reason = {"name": guard.name_reason, "label": guard.label_reason, "value": guard.value_reason}[kind](sample)
        print(f"  {kind:<5} {sample:<62} {'REFUSED: ' + reason if reason else 'allowed'}")


def main():
    parser = argparse.ArgumentParser(prog="op-import-phase1.sh")
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--check-guard", action="store_true")
    parser.add_argument("--vault", default="Aomi Dev")
    parser.add_argument("--include-official-apps", action="store_true")
    parser.add_argument("--official-toml", type=Path, default=None)
    parser.add_argument("--zshenv", type=Path, default=HOME / ".zshenv")
    args = parser.parse_args()

    if args.check_guard:
        print("production guard self-check:")
        check_guard()
        return
    if args.include_official_apps:
        args.official_toml = args.official_toml or OfficialToml.default()
        if not args.official_toml or not args.official_toml.exists():
            raise SystemExit("no official_apps.secrets.toml found. Pass --official-toml PATH.")

    plan = Plan(args)
    refused = plan.resolve()
    print(f"op-import-phase1: {'APPLY' if args.apply else 'DRY RUN (no op calls, nothing written)'}")
    plan.report(refused)
    if refused:
        raise SystemExit("\nstopping: production-looking entries present. Nothing was written.")
    if not args.apply:
        print("\nre-run with --apply after `op signin` to write these items.")
        return

    op = OnePassword(args.vault)
    try:
        by_item = {}
        for entry in plan.entries:
            by_item.setdefault(entry.item, []).append(entry)
        print()
        for title, entries in by_item.items():
            print(f"  {title}: {op.upsert(title, entries)}")
    finally:
        op.close()
        for entry in plan.entries:
            entry.value = None


main()
PY

exec python3 -I -c "$PROGRAM" "$@"
