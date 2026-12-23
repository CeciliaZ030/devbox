"""Read-only T3 SQLite archive reader. Never call thread_read or import provider session files."""
import argparse
import atexit
import datetime
import fcntl
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlsplit


def run(*args, cwd=None):
    return subprocess.run(args, cwd=cwd, stdin=subprocess.DEVNULL, capture_output=True,
                          text=True, timeout=30, check=True).stdout.strip()


_conn = None


def close_conn():
    global _conn
    if _conn is not None:
        try:
            _conn.close()
        except OSError:
            pass
        _conn = None


atexit.register(close_conn)


def request(action, **data):
    global _conn
    raw = json.dumps(data, ensure_ascii=False).encode()
    headers = {"Authorization": "Bearer " + token, "Content-Type": "application/json"}
    for attempt in range(3):
        try:
            if _conn is None:
                _conn = transport(endpoint.netloc, timeout=25)
            _conn.request("POST", "/" + action, raw, headers)
            response = _conn.getresponse()
            body = response.read()
            if response.status == 200:
                return json.loads(body)
            if response.status < 500 and response.status != 429:
                raise SystemExit(f"Archive {action} failed (HTTP {response.status})")
        except (OSError, http.client.HTTPException):
            close_conn()
        if attempt < 2:
            time.sleep(2**attempt)
    raise SystemExit(f"Archive {action} unavailable. Retry with the same cursor.")


# Principled redaction: match credential identifiers across full names, XML tags,
# CLI flags, and multiline values without wiping unrelated sibling lines or normal prose.
SECRET_STEM = (
    r"(?:pass(?:word|wd|phrase|code)s?|"
    r"(?<![a-z])pass(?![a-z])|"
    r"secrets?(?!ar)|tokens?(?!iz)|credentials?|cookies?|authorization|docker_auth_config|"
    r"(?:api|private|auth|access|ssh|signing|session|encryption)[ _-]?keys?(?:[ _-]?id)?|"
    r"(?:pairing|recovery)[ _-]?codes?|database[_-]?url|mnemonic|seed[ _-]?phrase|"
    r"(?<![a-z])(?:bearer|jwt)(?![a-z]))"
)
SECRET_IDENT = r"[\w.-]*" + SECRET_STEM + r"[\w.-]*"
SECRET_RE = re.compile(SECRET_STEM, re.I)
ASSIGN_RE = re.compile(r"""(?:^|[\s{\[,("'\\])""" + SECRET_IDENT + r"""(?:\\?["'])?\s*[:=]""", re.I)
FLAG_RE = re.compile(r"(?:^|\s)--?" + SECRET_IDENT + r"(?:\s+\S|\s*=)", re.I)
XML_SECRET_RE = re.compile(r"(?is)<(" + SECRET_IDENT + r")(?:\s[^>]*)?>.*?(?:</\1\s*>|$)")
PRIVATE_KEY_RE = re.compile(r"-----BEGIN [^-]*PRIVATE KEY-----.*?(?:-----END [^-]*PRIVATE KEY-----|$)", re.S)
THOUGHT_TAG_RE = re.compile(r"(?is)<(?:think|thinking|reasoning|analysis)>.*?(?:</(?:think|thinking|reasoning|analysis)>|$)")
URL_QUERY_RE = re.compile(r"(?i)(https?://[^\s?#]+)\?[^\s#]*")
UNSAFE_VALUE_RE = re.compile(r"""(?ix)
    \b(?:bearer|basic)\s+\S+|
    \b[a-z][a-z0-9+.-]{0,20}://[^/\s@]*:[^/\s@]+@|
    (?:gh[pousr]_|github_pat_|sk-(?:live-|proj-|ant-)?|ops_|tskey-|AKIA|ASIA|xox[baprs]-|AIza|glpat-|npm_)[\w-]{8,}|
    \beyJ[\w-]+\.[\w-]+\.|
    data:[^,\s]*;base64,|
    \b(?:0x)?[0-9a-f]{64}\b
""")
SENSITIVE_CMD_RE = re.compile(r"""(?ix)
    (?:\bop://|\bop\s+(?:read|item\s+get|run|inject)|\bprintenv\b|\benv\b\s*(?:[|;]|$)|\b(?:set|export)\s*\||
    gh\s+auth\s+(?:token|status)|
    /(?:\.ssh|\.aws|\.gnupg)/|(?:auth|credentials)\.json|(?:^|/|\s)\.(?:env|netrc|npmrc|pypirc)\b|op\.env|
    (?:secret|password|credential|login|signing)[_-]?request|request_secret|read_secret|
    (?:get|read|fetch|lookup|reveal)[_-]?(?:secret|credential|password|api[_-]?key|access[_-]?token|token\b)|
    (?:echo|printf|os\.getenv|os\.environ|process\.env).*(?:secret|password|token|credential|api[_-]?key|(?<![a-z])pass(?![a-z])))
""")
OMITTED = "[redacted]"
EXACT_REDACTED_KEYS = {
    "blob", "base64", "reasoning", "thinking", "analysis", "encrypted_content",
    "_meta", "rawoutput", "image_url", "imageurl", "bytes", "binary", "headers", "auth", "session",
}
SKIP_KINDS = {
    "reasoning", "secret_request", "checkpoint", "notification",
    "system_notice", "run_interrupt_request", "run_interrupt_result",
    "link_request", "handoff_request",
}


def _leading_spaces(line):
    return len(line) - len(line.lstrip(" \t"))


def _key_indent(line):
    stripped = line.lstrip(" \t")
    indent = len(line) - len(stripped)
    if stripped.startswith("- "):
        return indent + 2
    return indent


def _closes_quote(rest):
    q = rest[0]
    i = 1
    while i < len(rest):
        ch = rest[i]
        if q == '"' and ch == "\\":
            i += 2
            continue
        if ch == q:
            return True
        i += 1
    return False


def _has_closing_quote(line, q):
    i = 0
    while i < len(line):
        ch = line[i]
        if q == '"' and ch == "\\":
            i += 2
            continue
        if ch == q:
            return True
        i += 1
    return False


def _bracket_delta(line):
    depth = 0
    quote = None
    i = 0
    while i < len(line):
        ch = line[i]
        if quote:
            if quote == '"' and ch == "\\":
                i += 2
                continue
            if ch == quote:
                quote = None
        elif ch in ('"', "'"):
            quote = ch
        elif ch in ("{", "["):
            depth += 1
        elif ch in ("}", "]"):
            depth -= 1
        i += 1
    return depth


def clean(text):
    text = PRIVATE_KEY_RE.sub(OMITTED, text)
    text = THOUGHT_TAG_RE.sub(OMITTED, text)
    text = XML_SECRET_RE.sub(OMITTED, text)
    text = URL_QUERY_RE.sub(r"\1?[redacted]", text)
    lines = text.splitlines()
    out = []
    i = 0
    while i < len(lines):
        line = lines[i]
        if token in line:
            out.append(OMITTED)
            i += 1
            continue
        m_assign = ASSIGN_RE.search(line)
        m_flag = FLAG_RE.search(line)
        if m_assign or m_flag:
            out.append(OMITTED)
            if line.rstrip().endswith("\\"):
                while line.rstrip().endswith("\\") and i + 1 < len(lines):
                    i += 1
                    line = lines[i]
                i += 1
                continue
            if m_flag and not m_assign:
                i += 1
                continue
            rest = line[m_assign.end():].strip()
            if rest and rest[0] in ("'", '"') and not _closes_quote(rest):
                q = rest[0]
                i += 1
                while i < len(lines):
                    if _has_closing_quote(lines[i], q):
                        i += 1
                        break
                    i += 1
                continue
            if rest and rest[0] in ("{", "["):
                depth = _bracket_delta(rest)
                i += 1
                while depth > 0 and i < len(lines):
                    depth += _bracket_delta(lines[i])
                    i += 1
                continue
            is_yaml_block = bool(re.match(r"^[|>][+-]?\d*(?:\s+#.*)?$", rest))
            if is_yaml_block or rest == "" or rest.startswith("#"):
                indent = _key_indent(line)
                i += 1
                if i < len(lines) and (is_yaml_block or lines[i].strip() == "" or _leading_spaces(lines[i]) > indent):
                    while i < len(lines):
                        nxt = lines[i]
                        if nxt.strip() == "" or _leading_spaces(nxt) > indent:
                            i += 1
                            continue
                        break
                elif not is_yaml_block and rest == "" and i < len(lines) and lines[i].strip() != "":
                    i += 1
                continue
            i += 1
            continue
        out.append(OMITTED if UNSAFE_VALUE_RE.search(line) else line)
        i += 1
    return "\n".join(out)


def credential_label(value):
    return any(isinstance(value.get(k), str) and SECRET_RE.search(value[k]) for k in ("key", "name", "label"))


def credential_input(value):
    # Withhold tool output when the request explicitly passes or reads credentials.
    if isinstance(value, dict):
        return credential_label(value) or any(SECRET_RE.search(k) or credential_input(v) for k, v in value.items())
    if isinstance(value, list):
        return any(credential_input(v) for v in value)
    if not isinstance(value, str):
        return False
    return (token in value or bool(SENSITIVE_CMD_RE.search(value))
            or any(SECRET_RE.search(name) for name in re.findall(r"\$\{?[!#]?([a-zA-Z_]\w*)", value)))


def sanitize(value):
    if isinstance(value, dict):
        if value.get("type") in ("image", "image_url", "audio", "video", "reasoning", "thinking", "file") or (
                "data" in value and any(k in value for k in ("mimeType", "mime_type", "encoding"))):
            return "[attachment or private content omitted]"
        if credential_label(value):
            return OMITTED
        return {clean(k): OMITTED if SECRET_RE.search(k) or k.lower() in EXACT_REDACTED_KEYS
                else sanitize(v) for k, v in value.items()}
    if isinstance(value, list):
        return [sanitize(v) for v in value]
    return clean(value) if isinstance(value, str) else value


FIELDS = {
    "command_execution": ("input", "output", "exitCode"),
    "dynamic_tool": ("toolName", "input", "output", "viewedImagePath"),
    "file_search": ("pattern", "results"), "web_search": ("patterns", "results"),
    "file_change": ("fileName", "additions", "deletions"),
    "subagent": ("prompt", "result", "progress"), "error": ("failure",),
    "proposed_plan": ("markdown",), "user_input_request": ("questions", "questionAnswer"),
    "todo_list": ("explanation", "steps"), "approval_request": ("prompt", "reason"),
    "compaction": ("summary",), "handoff": ("summary",),
}


def chunks(row):
    item = json.loads(row["payload_json"])
    kind = row["type"]
    if kind in SKIP_KINDS:
        return
    if kind in ("assistant_message", "user_message"):
        message = json.loads(row["message"] or "{}")
        text = clean(message.get("text") or item.get("text") or "")
        for a in message.get("attachments") or item.get("attachments") or []:
            text += "\n[reference only] " + json.dumps(sanitize({
                k: a[k] for k in ("name", "mimeType", "sizeBytes", "id") if k in a}))
    elif kind in FIELDS:
        evidence = {k: item[k] for k in FIELDS[kind] if k in item}
        source = item.get("input", "")
        command = str(item.get("toolName", "")) + " " + (source if isinstance(source, str) else "")
        if SENSITIVE_CMD_RE.search(command) or credential_input(source):
            text = "[sensitive tool call and result withheld]"
        else:
            text = json.dumps(sanitize(evidence), ensure_ascii=False)
    else:
        text = "[unsupported T3 item, content withheld]"
    warning = bool(re.search(r'(?i)\btruncated\b(?!\s*":)|earlier output omitted|output omitted', row["payload_json"])
                   or item.get("truncated") or item.get("outputTruncated") or item.get("outputOmitted")
                   or (item.get("textOmitted") and not text))
    parts = max(1, (len(text) + 4095) // 4096)
    # Leave one slot after each native ordinal for unpaired messages.
    ordinal = 2 * (row["ordinal"] + 1) + (row["status"] == "unpaired")
    key = "message/" + row["mid"] if row["mid"] else row["turn_item_id"]
    if len(key.encode()) > 512 or key.startswith("sha256:") or re.search(r"[\x00-\x1f]", key):
        key = "sha256:" + hashlib.sha256(key.encode()).hexdigest()
    for part in range(parts):
        yield dict(id=key, ordinal=ordinal, part=part, body=dict(
            kind=kind, status=row["status"], at=row["activity_at"], run=row["run_id"],
            model=clean(row["model"] or "unknown"), parts=parts, truncated=warning,
            text=text[part * 4096:(part + 1) * 4096]))


REPO_RE = re.compile(r"[\w.-]+/[\w.-]+")
BRANCH_RE = re.compile(r"[\w./-]+")
ORIGIN_RE = re.compile(r"(?:https://github\.com/|ssh://git@github\.com/|git@github\.com:)([\w.-]+/[\w.-]+?)(?:\.git)?")
PR_URL_RE = re.compile(r"https://github\.com/([\w.-]+/[\w.-]+)/pull/([1-9]\d*)")


def valid_repo(repo):
    return bool(REPO_RE.fullmatch(repo)) and repo.split("/")[0] not in (".", "..") and repo.split("/")[1] not in (".", "..")


def valid_branch(branch):
    return bool(branch and len(branch) <= 255 and BRANCH_RE.fullmatch(branch))


def remote(repo, branch):
    if not valid_repo(repo) or not valid_branch(branch):
        raise SystemExit("Invalid repository or branch")
    ref = "refs/heads/" + branch
    run("git", "check-ref-format", ref)
    output = run("git", "ls-remote", "https://github.com/" + repo + ".git", ref, cwd="/")
    return next((line.split()[0] for line in output.splitlines() if line.endswith("\t" + ref)), None)


def verified_pin(path, branch=None):
    origin = run("git", "config", "--get", "remote.origin.url", cwd=path)
    match = ORIGIN_RE.fullmatch(origin)
    current = run("git", "branch", "--show-current", cwd=path)
    if not match or not valid_branch(current) or (branch and current != branch):
        return None
    repo = match[1]
    if not valid_repo(repo):
        return None
    head = run("git", "rev-parse", "HEAD", cwd=path)
    if remote(repo, current) == head:
        return dict(repo=repo, branch=current, head=head,
                    verified=datetime.datetime.now(datetime.timezone.utc).isoformat())


def links_for(db, thread, desc):
    # T3 v2's explicit array supersedes the legacy link, even when empty.
    links = desc.get("pullRequests")
    if links is None:
        links = [dict(row) for row in db.execute(
            "SELECT * FROM projection_thread_pull_requests WHERE thread_id=?", (thread,))]
        if not links and desc.get("linkedPullRequest"):
            links = [desc["linkedPullRequest"]]
    result = {}
    for link in links:
        url = link["url"]
        if link.get("source") == "stack-dismissed" or not PR_URL_RE.fullmatch(url):
            continue
        result[url.lower()] = link
    return list(result.values())


def pr_pin(link, expected_branch=None):
    url = link["url"]
    match = PR_URL_RE.fullmatch(url)
    if not match:
        return None
    repo, number = match.groups()
    if (not valid_repo(repo) or link.get("host", "github.com") != "github.com"
            or link.get("repository", repo).lower() != repo.lower() or str(link.get("number", number)) != number):
        return None
    # Ask GitHub for identity and head only. Never fetch a fork or a URL supplied by a tool.
    base, source, branch, sha = json.loads(run(
        "gh", "api", "--hostname", "github.com", f"repos/{repo}/pulls/{number}",
        "--jq", "[.base.repo.full_name,.head.repo.full_name,.head.ref,.head.sha]", cwd="/"))
    snapshot = link.get("snapshot") or json.loads(link.get("snapshot_json") or "{}")
    watched = (link.get("watch") or {}).get("headSha")
    if (not source or not valid_repo(source) or base.lower() != repo.lower() or source.lower() != repo.lower()
            or not valid_branch(branch) or not sha or not re.fullmatch("[0-9a-f]{40}", sha)
            or (expected_branch and branch != expected_branch)
            or (snapshot.get("headBranch") and snapshot["headBranch"] != branch)
            or (watched and watched != sha) or remote(source, branch) != sha):
        return None
    return dict(repo=source, branch=branch, head=sha, pr=url,
                verified=datetime.datetime.now(datetime.timezone.utc).isoformat())


def history(db, thread, since, through, full):
    # The event log is only a change index. Read current values from projections.
    # The ordinal is thread-wide. Recover messages without a corresponding item too.
    return db.execute("""
      WITH changes AS (
        SELECT json_extract(payload_json,'$.id') id, event_type, json_extract(payload_json,'$.runAttemptId') attempt FROM orchestration_events
        WHERE stream_id=:thread AND application_event_version=2 AND aggregate_kind='thread'
          AND sequence>:since AND sequence<=:through AND :full=0
      ), paired AS (
        SELECT i.turn_item_id,i.ordinal,i.status,i.type,i.updated_at,i.run_id,i.payload_json,
               coalesce(m.created_at,json_extract(i.payload_json,'$.startedAt'),i.updated_at) activity_at,
               m.payload_json message, json_extract(i.payload_json,'$.messageId') mid
        FROM orchestration_v2_projection_turn_items i LEFT JOIN orchestration_v2_projection_messages m
          ON m.thread_id=i.thread_id AND m.message_id=json_extract(i.payload_json,'$.messageId')
        WHERE i.thread_id=:thread
      ), entries AS (
        SELECT * FROM paired
        UNION ALL
        SELECT 'message/'||m.message_id,
               coalesce((SELECT min(ordinal)-1 FROM paired WHERE activity_at>m.created_at),
                        (SELECT max(ordinal) FROM paired),-1),
               'unpaired',m.role||'_message',m.updated_at,m.run_id,
               m.payload_json,m.created_at,m.payload_json,m.message_id
        FROM orchestration_v2_projection_messages m
        WHERE m.thread_id=:thread AND m.role IN ('user','assistant') AND m.message_id NOT IN (
          SELECT coalesce(json_extract(i.payload_json,'$.messageId'),'')
          FROM orchestration_v2_projection_turn_items i WHERE i.thread_id=:thread
            AND i.type IN ('user_message','assistant_message'))
      )
      SELECT e.*, (SELECT json_extract(p.payload_json,'$.model')
        FROM orchestration_v2_projection_provider_turns p
        WHERE p.thread_id=:thread AND p.run_attempt_id=json_extract(r.payload_json,'$.activeAttemptId')
        ORDER BY p.ordinal DESC LIMIT 1) model
      FROM entries e LEFT JOIN orchestration_v2_projection_runs r ON r.run_id=e.run_id
      WHERE :full OR e.turn_item_id IN (SELECT id FROM changes) OR e.mid IN (SELECT id FROM changes)
        OR e.run_id IN (SELECT id FROM changes WHERE event_type='run.updated')
        OR json_extract(r.payload_json,'$.activeAttemptId') IN (
          SELECT attempt FROM changes WHERE event_type='provider-turn.updated')
      ORDER BY e.ordinal,e.turn_item_id
    """, dict(thread=thread, since=since, through=through, full=full))


def sync(args):
    lock_key = hashlib.sha256(str(userdata.resolve()).encode()).hexdigest()[:12]
    lock_path = Path(tempfile.gettempdir()) / f"devbox-archive-{lock_key}.lock"
    with open(lock_path, "a+") as lock_file:
        fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX)
        return _sync_locked(args)


def _sync_locked(args):
    env = (userdata / "environment-id").read_text().strip()
    box = socket.gethostname()
    state = request("state", env=env)
    since = state["seq"] if state else 0
    db = sqlite3.connect((userdata / "statev2.sqlite").as_uri() + "?mode=ro", uri=True)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA query_only=ON")
    db.execute("BEGIN")
    marks = dict(db.execute("""SELECT projection_name,last_sequence
        FROM orchestration_v2_projection_metadata WHERE projection_name IN
        ('thread-projections','event-log-pruned-through')"""))
    through = marks["thread-projections"]
    if db.execute("SELECT schema_version FROM orchestration_v2_projection_metadata "
                  "WHERE projection_name='thread-projections'").fetchone()[0] not in (1, 2):
        raise SystemExit("Unsupported T3 projection version")
    if since > through:
        raise SystemExit("Local history behind archive. Check source identity.")
    pruned = since < marks.get("event-log-pruned-through", 0)
    full = not state or pruned or args.reconcile
    if through == since and not args.pin and not full:
        db.close()
        return dict(env=env, previous=since, seq=through, threads=0, chunks=0, mode="incremental")
    changed = {r[0] for r in db.execute("""SELECT DISTINCT stream_id FROM orchestration_events
        WHERE application_event_version=2 AND aggregate_kind='thread' AND sequence>? AND sequence<=?""",
        (since, through))} if not full else set()
    if args.pin:
        changed.add(args.pin[0])
    threads = db.execute("""SELECT t.thread_id,t.title,t.updated_at,t.project_id,t.payload_json,
        p.title project,p.workspace_root FROM orchestration_v2_projection_threads t
        LEFT JOIN projection_projects p USING(project_id) WHERE t.deleted_at IS NULL""").fetchall()
    if args.pin and not any(t["thread_id"] == args.pin[0] for t in threads):
        raise SystemExit("Unknown local thread")
    # Release the T3 WAL snapshot before GitHub or HTTP waits. Only sanitized
    # batches enter this unlinked temporary file. The durable cursor stays in D1.
    spool = tempfile.TemporaryFile(mode="w+")
    pr_candidates = {}
    count = sent = 0
    for t in threads:
        tid = t["thread_id"]
        if not full and tid not in changed:
            continue
        desc = json.loads(t["payload_json"])
        links = links_for(db, tid, desc)
        prs = [link["url"] for link in links]
        if len(links) == 1:
            pr_candidates[tid] = links[0]
        raw_branch = desc.get("branch") or ""
        meta = dict(title=clean(t["title"])[:512] or "(untitled)", updated=t["updated_at"],
                    box=box, project=clean(t["project"] or ""), projectId=t["project_id"],
                    prs=prs[:20], branch=raw_branch if valid_branch(raw_branch) else "")
        payload = dict(env=env, thread=tid, seq=through, meta=meta)
        batches = []
        batch = []
        size = 0
        for row in history(db, tid, since, through, full):
            for chunk in chunks(row):
                chunk_size = len(json.dumps(chunk, ensure_ascii=False))
                if batch and (size + chunk_size > 400000 or len(batch) == 40):
                    batches.append(batch)
                    batch, size = [], 0
                batch.append(chunk)
                size += chunk_size
                sent += 1
        batches.append(batch)
        print(json.dumps({"payload": payload, "batches": batches}, ensure_ascii=False), file=spool)
        count += 1
    db.close()
    spool.seek(0)
    by_id = {t["thread_id"]: t for t in threads}
    for line in spool:
        record = json.loads(line)
        payload = record["payload"]
        tid = payload["thread"]
        t = by_id[tid]
        description = json.loads(t["payload_json"])
        meta = payload["meta"]
        pin = None
        if args.pin and tid == args.pin[0]:
            pin = verified_pin(Path(args.pin[1]).resolve())
            if not pin:
                raise SystemExit("Cannot pin. HEAD must match a pushed GitHub branch.")
            pin["explicit"] = True
        else:
            branch = description.get("branch")
            root = description.get("worktreePath") or t["workspace_root"]
            try:
                if len(meta["prs"]) > 1:
                    meta["gitWarning"] = "Multiple linked PRs. Ask which revision to use."
                elif tid in pr_candidates:
                    pin = pr_pin(pr_candidates[tid], branch)
                    if not pin:
                        meta["gitWarning"] = "PR is forked, moved or unverified. Confirm the branch before pinning."
                elif branch and root and Path(root).resolve().is_relative_to(code) and (Path(root) / ".git").exists():
                    pin = verified_pin(root, branch)
                    if not pin:
                        meta["gitWarning"] = "Source branch or HEAD does not match GitHub"
                elif branch:
                    meta["gitWarning"] = "Source checkout unavailable or outside code directory. Confirm the branch before pinning."
            except (OSError, subprocess.SubprocessError, ValueError):
                meta["gitWarning"] = "Unable to refresh GitHub evidence"
        if pin:
            pin["sourceBranch"] = meta["branch"]
        payload["pin"] = pin
        for batch in record["batches"]:
            request("write", **payload, rows=batch)
    spool.close()
    ack = request("ack", env=env, box=box, previous=since, seq=through, reconciled=pruned)
    if ack["seq"] != through:
        raise SystemExit("Archive did not acknowledge the complete page set")
    return dict(env=env, previous=since, seq=through, threads=count, chunks=sent,
                mode="reconcile" if full else "incremental", pruned=pruned)


def main(args):
    if args.action == "sync":
        return sync(args)
    if args.action == "find":
        result = request("search", box=args.box, query=args.query)
        result["resolution"] = ["missing", "unique", "ambiguous"][min(2, len(result["matches"]))]
        return result
    key = dict(env=args.env, thread=args.thread)
    if args.action == "page":
        return request("page", **key, cursor=args.cursor, limit=args.limit,
                       reverse=args.latest, query=args.contains)
    matches = request("search", **key)["matches"]
    if len(matches) != 1:
        raise SystemExit("No unique predecessor")
    record = matches[0]
    if args.action == "show":
        return record
    if record["meta"].get("gitWarning"):
        raise SystemExit(record["meta"]["gitWarning"])
    if not record["pins"]:
        raise SystemExit("No verified pushed branch. Ask for the repository and revision.")
    ok = not record["pending"]
    for pin in record["pins"].values():
        meta = record["meta"]
        if (pin.get("sourceBranch") != meta.get("branch") or
                (pin.get("pr") and pin["pr"] not in meta["prs"]) or
                (not pin.get("explicit") and not pin.get("pr") and pin["branch"] != meta.get("branch"))):
            raise SystemExit("Source branch or PR changed. Ask for the repository and revision.")
        try:
            if pin.get("pr"):
                current = pr_pin({"url": pin["pr"]}, pin["branch"])
                pin["current"] = current["head"] if current and current["repo"] == pin["repo"] else None
            else:
                pin["current"] = remote(pin["repo"], pin["branch"])
        except (OSError, subprocess.SubprocessError, ValueError):
            pin["current"] = "unreachable"
        ok &= pin["current"] == pin["head"]
    print(json.dumps(record))
    if not ok:
        raise SystemExit("Archive pending, branch missing or HEAD changed. Ask before continuing.")


devbox, home, root = sys.argv[1:4]
userdata, code = Path(home) / "userdata", Path(root).resolve()
cli = argparse.ArgumentParser(prog="devbox archive")
commands = cli.add_subparsers(dest="action", required=True)
capture = commands.add_parser("sync", help="copy sanitized changes from this box")
capture.add_argument("--reconcile", action="store_true")
capture.add_argument("--pin", nargs=2, metavar=("THREAD", "REPO"))
find = commands.add_parser("find", help="search box and title or thread ID")
find.add_argument("box")
find.add_argument("query")
for action in ("show", "verify", "page"):
    sub = commands.add_parser(action)
    sub.add_argument("env")
    sub.add_argument("thread")
    if action == "page":
        sub.add_argument("--latest", action="store_true")
        sub.add_argument("--cursor", default="")
        sub.add_argument("--contains", default="")
        sub.add_argument("--limit", type=int, choices=range(1, 9), default=3)
args = cli.parse_args(sys.argv[4:])
os.environ["GIT_TERMINAL_PROMPT"] = "0"
try:
    ref = "op://Routine/devbox thread archive/"
    endpoint = urlsplit(run(devbox, "op", "read", ref + "url"))
    token = run(devbox, "op", "read", ref + "credential")
    if len(token) < 32 or endpoint.username or endpoint.path not in ("", "/") or endpoint.query or endpoint.fragment:
        raise SystemExit("Invalid archive configuration")
    if endpoint.scheme == "https" and endpoint.hostname:
        transport = http.client.HTTPSConnection
    elif endpoint.scheme == "http" and endpoint.hostname == "127.0.0.1":
        transport = http.client.HTTPConnection
    else:
        raise SystemExit("Archive requires HTTPS")
    result = main(args)
    if result is not None:
        print(json.dumps(result, ensure_ascii=False))
except subprocess.CalledProcessError as e:
    if e.cmd[0] == devbox:
        raise SystemExit("Missing Routine devbox thread archive url/credential or 1Password access")
    raise SystemExit("Cannot verify T3 or GitHub. Check installation, repository and authentication.")
except (sqlite3.Error, OSError, ValueError, KeyError, TypeError, subprocess.TimeoutExpired) as e:
    raise SystemExit(f"Archive stopped ({type(e).__name__}). Check T3 schema, configuration and connectivity.")
