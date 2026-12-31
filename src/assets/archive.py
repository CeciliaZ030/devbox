"""Read-only T3 SQLite archive reader. Never call thread_read or import provider session files."""
import argparse, datetime, fcntl, hashlib, http.client, json, os, re, socket, sqlite3, subprocess, sys, tempfile, time
from pathlib import Path
from urllib.parse import urlsplit


def run(*args, cwd=None):
    return subprocess.run(args, cwd=cwd, stdin=subprocess.DEVNULL, capture_output=True,
                          text=True, timeout=30, check=True).stdout.strip()


_conn = None


def request(action, **data):
    global _conn
    raw = json.dumps(data, ensure_ascii=False).encode()
    headers = {"Authorization": "Bearer " + token, "Content-Type": "application/json"}
    for attempt in range(3):
        try:
            _conn = _conn or transport(endpoint.netloc, timeout=25)
            _conn.request("POST", "/" + action, raw, headers)
            res = _conn.getresponse()
            body = res.read()
            if res.status == 200:
                return json.loads(body)
            if res.status < 500 and res.status != 429:
                raise SystemExit(f"Archive {action} failed (HTTP {res.status})")
        except (OSError, http.client.HTTPException):
            if _conn:
                _conn.close()
            _conn = None
        if attempt < 2:
            time.sleep(2**attempt)
    raise SystemExit(f"Archive {action} unavailable. Retry with the same cursor.")


# Redact labelled credentials (full names, XML tags, CLI flags, multiline values) and
# high-confidence token formats without wiping unrelated sibling lines or normal prose.
SECRET_STEM = (
    r"(?:pass(?:word|wd|phrase|code)s?|(?<![a-z])(?:pass|auth|bearer|jwt)(?![a-z])|"
    r"secrets?(?!ar)|tokens?(?!iz)|credentials?|cookies?|authorization|docker_auth_config|"
    r"[_-]keys?(?:[_-]?id)?|(?:api|private|auth|access|ssh|signing|session|encryption)[ _-]?keys?(?:[ _-]?id)?|"
    r"(?:pairing|recovery)[ _-]?codes?|database[_-]?url|mnemonic|seed[ _-]?phrase)"
)
SECRET_IDENT = r"[\w.-]*" + SECRET_STEM + r"[\w.-]*"
SECRET_RE = re.compile(SECRET_STEM, re.I)
ASSIGN_RE = re.compile(r"(?<![\w.-])" + SECRET_IDENT + r"""(?:\\?["'*`])*\s*[:=]""", re.I)
FLAG_RE = re.compile(r"(?:^|\s)--?" + SECRET_IDENT + r"(?:\s+\S|\s*=)", re.I)
XML_SECRET_RE = re.compile(r"(?is)<(" + SECRET_IDENT + r")(?:\s[^>]*)?>.*?(?:</\1\s*>|$)")
UNSAFE_VAL_RE = re.compile(r"""(?ix)\b(?:bearer|basic)\s+\S+|\b[a-z][a-z0-9+.-]{0,20}://[^/\s@]*:[^/\s@]+@|
    (?:gh[pousr]_|github_pat_|sk-(?:live-|proj-|ant-)?|ops_|tskey-|AKIA|ASIA|xox[baprs]-|AIza|glpat-|npm_)[\w-]{8,}|
    (?<![0-9])[0-9]{5,16}(?::|%3a)[a-z0-9_-]{30,}|
    \beyJ[\w-]+\.[\w-]+\.|data:[^,\s]*;base64,|\b(?:0x)?[0-9a-f]{64}\b""")
SENSITIVE_RE = re.compile(r"""(?ix)(?:\bop://|\bop\s+(?:read|item\s+get|run|inject)|\bprintenv\b|\benv\b\s*(?:[|;]|$)|
    \b(?:set|export)\s*\||gh\s+auth\s+(?:token|status)|/(?:\.ssh|\.aws|\.gnupg)/|(?:auth|credentials)\.json|
    (?:^|/|\s)\.(?:env|netrc|npmrc|pypirc)\b|op\.env|(?:secret|password|credential|login|signing)[_-]?request|
    request_secret|read_secret|(?:get|read|fetch|lookup|reveal)[_-]?(?:secret|credential|password|api[_-]?key|access[_-]?token|token\b)|
    (?:echo|printf|os\.getenv|os\.environ|process\.env).*(?:secret|password|token|credential|api[_-]?key|(?<![a-z])pass(?![a-z])))""")
OMITTED = "[redacted]"
EXACT_KEYS = {"blob", "base64", "reasoning", "thinking", "analysis", "encrypted_content",
              "_meta", "rawoutput", "image_url", "imageurl", "bytes", "binary", "headers", "auth", "session"}
SKIP_KINDS = {"reasoning", "secret_request", "checkpoint", "notification", "system_notice",
              "run_interrupt_request", "run_interrupt_result", "link_request", "handoff_request"}


def clean(text):
    text = re.sub(r"-----BEGIN [^-]*PRIVATE KEY-----.*?(?:-----END [^-]*PRIVATE KEY-----|$)", OMITTED, text, flags=re.S)
    text = re.sub(r"(?is)<(?:think|thinking|reasoning|analysis)>.*?(?:</(?:think|thinking|reasoning|analysis)>|$)", OMITTED, text)
    text = XML_SECRET_RE.sub(OMITTED, text)
    text = re.sub(r"(?i)(https?://[^\s?#]+)\?[^\s#]*", r"\1?[redacted]", text)
    lines, out, i = text.splitlines(), [], 0
    while i < len(lines):
        line = lines[i]
        m_a, m_f = ASSIGN_RE.search(line), FLAG_RE.search(line)
        if (token and token in line) or m_a or m_f:
            out.append(OMITTED)
            if (m_a or m_f) and line.rstrip().endswith("\\"):
                while line.rstrip().endswith("\\") and i + 1 < len(lines):
                    i += 1
                    line = lines[i]
            elif m_a:
                rest = line[m_a.end():].strip()
                if rest[:3] in ('"""', "'''") and rest.count(rest[:3]) < 2:
                    q3 = rest[:3]
                    while i + 1 < len(lines) and q3 not in lines[i + 1]:
                        i += 1
                    i += 1
                elif rest[:1] in ("'", '"') and not re.search(r"(?<!\\)" + rest[0], rest[1:]):
                    q = rest[0]
                    while i + 1 < len(lines) and not re.search(r"(?<!\\)" + q, lines[i + 1]):
                        i += 1
                    i += 1
                elif rest[:1] in ("{", "["):
                    depth = sum(rest.count(c) for c in "{[") - sum(rest.count(c) for c in "}]")
                    while depth > 0 and i + 1 < len(lines):
                        i += 1
                        depth += sum(lines[i].count(c) for c in "{[") - sum(lines[i].count(c) for c in "}]")
                elif rest == "" or rest.startswith("#") or re.match(r"^[|>][+-]?\d*(?:\s+#.*)?$", rest):
                    s = line.lstrip(" \t")
                    indent = len(line) - len(s) + (2 if s.startswith("- ") else 0)
                    j = i + 1
                    while j < len(lines) and (not lines[j].strip() or len(lines[j]) - len(lines[j].lstrip(" \t")) > indent):
                        j += 1
                    i = (j - 1) if j > i + 1 else (i + 1 if rest == "" and i + 1 < len(lines) else i)
        else:
            out.append(OMITTED if UNSAFE_VAL_RE.search(line) else line)
        i += 1
    return "\n".join(out)


def credential_label(v):
    return any(isinstance(v.get(k), str) and SECRET_RE.search(v[k]) for k in ("key", "name", "label"))


def credential_input(v):
    if isinstance(v, dict):
        return credential_label(v) or any(SECRET_RE.search(k) or credential_input(val) for k, val in v.items())
    if isinstance(v, list):
        return any(credential_input(x) for x in v)
    return isinstance(v, str) and (token in v or bool(SENSITIVE_RE.search(v))
                                   or any(SECRET_RE.search(n) for n in re.findall(r"\$\{?[!#]?([a-zA-Z_]\w*)", v)))


def sanitize(v):
    if isinstance(v, dict):
        if v.get("type") in ("image", "image_url", "audio", "video", "reasoning", "thinking", "file") or (
                "data" in v and any(k in v for k in ("mimeType", "mime_type", "encoding"))):
            return "[attachment or private content omitted]"
        if credential_label(v):
            return OMITTED
        return {clean(k): OMITTED if SECRET_RE.search(k) or k.lower() in EXACT_KEYS else sanitize(val) for k, val in v.items()}
    if isinstance(v, list):
        return [sanitize(x) for x in v]
    return clean(v) if isinstance(v, str) else v


FIELDS = {
    "command_execution": ("input", "exitCode"),
    "dynamic_tool": ("toolName", "input", "output", "viewedImagePath"),
    "file_search": ("pattern", "results"), "web_search": ("patterns", "results"),
    "file_change": ("fileName", "additions", "deletions"),
    "subagent": ("prompt", "result", "progress"), "error": ("failure",),
    "proposed_plan": ("markdown",), "user_input_request": ("questions", "questionAnswer"),
    "todo_list": ("explanation", "steps"), "approval_request": ("prompt", "reason"),
    "compaction": ("summary",), "handoff": ("summary",),
}


def chunks(row):
    item, kind = json.loads(row["payload_json"]), row["type"]
    if kind in SKIP_KINDS:
        return
    if kind in ("assistant_message", "user_message"):
        msg = json.loads(row["message"] or "{}")
        text = clean(msg.get("text") or item.get("text") or "")
        for a in msg.get("attachments") or item.get("attachments") or []:
            text += "\n[reference only] " + json.dumps(sanitize({k: a[k] for k in ("name", "mimeType", "sizeBytes", "id") if k in a}))
    elif kind in FIELDS:
        src = item.get("input", "")
        cmd = str(item.get("toolName", "")) + " " + (src if isinstance(src, str) else "")
        if SENSITIVE_RE.search(cmd) or credential_input(src) or re.search(r"(?i)\b(?:apply_patch|git\s+(?:diff|show))\b", cmd):
            text = "[sensitive tool call and result withheld]"
        else:
            ev = sanitize({k: item[k] for k in FIELDS[kind] if k in item})
            if kind == "command_execution" and "output" in item:
                ev["output"] = "[command output omitted]"
            text = json.dumps(ev, ensure_ascii=False)
    else:
        text = "[unsupported T3 item, content withheld]"
    warning = bool(re.search(r'(?i)\btruncated\b(?!\s*":)|earlier output omitted|output omitted', row["payload_json"])
                   or item.get("truncated") or item.get("outputTruncated") or item.get("outputOmitted")
                   or (item.get("textOmitted") and not text))
    parts = max(1, (len(text) + 4095) // 4096)
    ordinal = 2 * (row["ordinal"] + 1) + (row["status"] == "unpaired")
    key = "message/" + row["mid"] if row["mid"] else row["turn_item_id"]
    if len(key.encode()) > 512 or key.startswith("sha256:") or re.search(r"[\x00-\x1f]", key):
        key = "sha256:" + hashlib.sha256(key.encode()).hexdigest()
    for part in range(parts):
        yield dict(id=key, ordinal=ordinal, part=part, body=dict(
            kind=kind, status=row["status"], at=row["activity_at"], run=row["run_id"],
            model=clean(row["model"] or "unknown"), parts=parts, truncated=warning,
            text=text[part * 4096:(part + 1) * 4096]))


ORIGIN_RE = re.compile(r"(?:https://github\.com/|ssh://git@github\.com/|git@github\.com:)([\w.-]+/[\w.-]+?)(?:\.git)?")
PR_URL_RE = re.compile(r"https://github\.com/([\w.-]+/[\w.-]+)/pull/([1-9]\d*)")
valid_repo = lambda r: bool(re.fullmatch(r"[\w.-]+/[\w.-]+", r)) and not set(r.split("/")) & {".", ".."}
valid_branch = lambda b: bool(b and len(b) <= 255 and re.fullmatch(r"[\w./-]+", b))


def remote(repo, branch):
    if not valid_repo(repo) or not valid_branch(branch):
        raise SystemExit("Invalid repository or branch")
    ref = "refs/heads/" + branch
    run("git", "check-ref-format", ref)
    out = run("git", "ls-remote", "https://github.com/" + repo + ".git", ref, cwd="/")
    return next((l.split()[0] for l in out.splitlines() if l.endswith("\t" + ref)), None)


def verified_pin(path, branch=None):
    m = ORIGIN_RE.fullmatch(run("git", "config", "--get", "remote.origin.url", cwd=path))
    cur = run("git", "branch", "--show-current", cwd=path)
    if not m or not valid_repo(m[1]) or not valid_branch(cur) or (branch and cur != branch):
        return None
    head = run("git", "rev-parse", "HEAD", cwd=path)
    if remote(m[1], cur) == head:
        return dict(repo=m[1], branch=cur, head=head, verified=datetime.datetime.now(datetime.timezone.utc).isoformat())


def links_for(db, thread, desc):
    links = desc.get("pullRequests")
    if links is None:
        links = [dict(r) for r in db.execute("SELECT * FROM projection_thread_pull_requests WHERE thread_id=?", (thread,))]
        if not links and desc.get("linkedPullRequest"):
            links = [desc["linkedPullRequest"]]
    return list({l["url"].lower(): l for l in links if l.get("source") != "stack-dismissed" and PR_URL_RE.fullmatch(l["url"])}.values())


def pr_pin(link, expected_branch=None):
    m = PR_URL_RE.fullmatch(link["url"])
    if not m:
        return None
    repo, number = m.groups()
    if (not valid_repo(repo) or link.get("host", "github.com") != "github.com"
            or link.get("repository", repo).lower() != repo.lower() or str(link.get("number", number)) != number):
        return None
    base, src, branch, sha = json.loads(run(
        "gh", "api", "--hostname", "github.com", f"repos/{repo}/pulls/{number}",
        "--jq", "[.base.repo.full_name,.head.repo.full_name,.head.ref,.head.sha]", cwd="/"))
    snap = link.get("snapshot") or json.loads(link.get("snapshot_json") or "{}")
    watched = (link.get("watch") or {}).get("headSha")
    if (not src or not valid_repo(src) or base.lower() != repo.lower() or src.lower() != repo.lower()
            or not valid_branch(branch) or not sha or not re.fullmatch("[0-9a-f]{40}", sha)
            or (expected_branch and branch != expected_branch) or (snap.get("headBranch") and snap["headBranch"] != branch)
            or (watched and watched != sha) or remote(src, branch) != sha):
        return None
    return dict(repo=src, branch=branch, head=sha, pr=link["url"],
                verified=datetime.datetime.now(datetime.timezone.utc).isoformat())


def history(db, thread, since, through, full):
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
               'unpaired',m.role||'_message',m.updated_at,m.run_id,m.payload_json,m.created_at,m.payload_json,m.message_id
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
    lock_path = Path(tempfile.gettempdir()) / f"devbox-archive-{hashlib.sha256(str(userdata.resolve()).encode()).hexdigest()[:12]}.lock"
    with open(lock_path, "a+") as lk:
        fcntl.flock(lk.fileno(), fcntl.LOCK_EX)
        env, box = (userdata / "environment-id").read_text().strip(), socket.gethostname()
        if args.only_thread is not None:
            if not args.only_thread or (args.pin and args.pin[0] != args.only_thread):
                raise SystemExit("Expected a single matching thread")
            env += ":thread:" + hashlib.sha256(args.only_thread.encode()).hexdigest()
            box += "-scoped"
        state = request("state", env=env)
        since = state["seq"] if state else 0
        db = sqlite3.connect((userdata / "statev2.sqlite").as_uri() + "?mode=ro", uri=True)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA query_only=ON")
        db.execute("BEGIN")
        marks = dict(db.execute("""SELECT projection_name,last_sequence FROM orchestration_v2_projection_metadata
            WHERE projection_name IN ('thread-projections','event-log-pruned-through')"""))
        through = marks["thread-projections"]
        if db.execute("SELECT schema_version FROM orchestration_v2_projection_metadata WHERE projection_name='thread-projections'").fetchone()[0] not in (1, 2):
            raise SystemExit("Unsupported T3 projection version")
        if since > through:
            raise SystemExit("Local history behind archive. Check source identity.")
        pruned = since < marks.get("event-log-pruned-through", 0)
        full = bool(args.only_thread) or not state or pruned or args.reconcile
        if through == since and not args.pin and not full:
            db.close()
            return dict(env=env, previous=since, seq=through, threads=0, chunks=0, mode="incremental")
        changed = {r[0] for r in db.execute("""SELECT DISTINCT stream_id FROM orchestration_events
            WHERE application_event_version=2 AND aggregate_kind='thread' AND sequence>? AND sequence<=?""", (since, through))} if not full else set()
        if args.pin:
            changed.add(args.pin[0])
        threads = db.execute("""SELECT t.thread_id,t.title,t.updated_at,t.project_id,t.payload_json,p.title project,p.workspace_root
            FROM orchestration_v2_projection_threads t LEFT JOIN projection_projects p USING(project_id) WHERE t.deleted_at IS NULL
            AND (? IS NULL OR t.thread_id=?)""", (args.only_thread, args.only_thread)).fetchall()
        if args.only_thread and len(threads) != 1:
            raise SystemExit("Unknown local thread")
        if args.pin and not any(t["thread_id"] == args.pin[0] for t in threads):
            raise SystemExit("Unknown local thread")
        spool, pr_candidates, count, sent = tempfile.TemporaryFile(mode="w+"), {}, 0, 0
        for t in threads:
            tid = t["thread_id"]
            if not full and tid not in changed:
                continue
            desc = json.loads(t["payload_json"])
            links = links_for(db, tid, desc)
            if len(links) == 1:
                pr_candidates[tid] = links[0]
            raw_branch = desc.get("branch") or ""
            meta = dict(title=clean(t["title"])[:512] or "(untitled)", updated=t["updated_at"], box=box,
                        project=clean(t["project"] or ""), projectId=t["project_id"],
                        prs=[l["url"] for l in links][:20], branch=raw_branch if valid_branch(raw_branch) else "")
            batches, batch, size = [], [], 0
            for row in history(db, tid, since, through, full):
                if args.text_only and row["type"] not in ("assistant_message", "user_message"):
                    continue
                for chunk in chunks(row):
                    csz = len(json.dumps(chunk, ensure_ascii=False))
                    if batch and (size + csz > 400000 or len(batch) == 40):
                        batches.append(batch)
                        batch, size = [], 0
                    batch.append(chunk)
                    size += csz
                    sent += 1
            batches.append(batch)
            print(json.dumps({"payload": dict(env=env, thread=tid, seq=through, meta=meta), "batches": batches}, ensure_ascii=False), file=spool)
            count += 1
        db.close()
        spool.seek(0)
        by_id = {t["thread_id"]: t for t in threads}
        for line in spool:
            rec = json.loads(line)
            payload, tid = rec["payload"], rec["payload"]["thread"]
            t, meta, pin = by_id[tid], rec["payload"]["meta"], None
            desc = json.loads(t["payload_json"])
            if args.pin and tid == args.pin[0]:
                pin = verified_pin(Path(args.pin[1]).resolve())
                if not pin:
                    raise SystemExit("Cannot pin. HEAD must match a pushed GitHub branch.")
                pin["explicit"] = True
            else:
                branch, root = desc.get("branch"), desc.get("worktreePath") or t["workspace_root"]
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
            for batch in rec["batches"]:
                request("write", **payload, rows=batch)
        spool.close()
        ack = request("ack", env=env, box=box, previous=since, seq=through, reconciled=pruned)
        if ack["seq"] != through:
            raise SystemExit("Archive did not acknowledge the complete page set")
        return dict(env=env, previous=since, seq=through, threads=count, chunks=sent,
                    mode="reconcile" if full else "incremental", pruned=pruned)


def export_text(args):
    if not args.thread or (userdata / "environment-id").read_text().strip() != args.env:
        raise SystemExit("Wrong source environment or missing thread")
    db = sqlite3.connect((userdata / "statev2.sqlite").as_uri() + "?mode=ro", uri=True)
    db.execute("PRAGMA query_only=ON")
    db.execute("BEGIN")
    seq, version = db.execute("""SELECT last_sequence,schema_version FROM orchestration_v2_projection_metadata
        WHERE projection_name='thread-projections'""").fetchone()
    if version not in (1, 2):
        raise SystemExit("Unsupported T3 projection version")
    thread = db.execute("""SELECT title,updated_at FROM orchestration_v2_projection_threads
        WHERE thread_id=? AND deleted_at IS NULL""", (args.thread,)).fetchone()
    if not thread:
        raise SystemExit("Unknown local thread")
    # No event log, tool input, attachments, provider data, repository, or sibling threads.
    messages = []
    for mid, role, at, text, streaming in db.execute("""
        SELECT message_id,role,created_at,json_extract(payload_json,'$.text'),
               json_extract(payload_json,'$.streaming')
        FROM orchestration_v2_projection_messages
        WHERE thread_id=? AND role IN ('user','assistant') ORDER BY created_at,message_id
    """, (args.thread,)):
        if streaming or not isinstance(text, str):
            raise SystemExit("Incomplete message. Retry after the turn settles.")
        messages.append([hashlib.sha256(mid.encode()).hexdigest(), role, at, clean(text)])
    db.close()
    if not messages:
        raise SystemExit("No messages to archive")
    return dict(env=args.env, thread=args.thread, seq=seq, title=clean(thread[0]), updated=thread[1], messages=messages)


def import_text(args):
    # Only a complete document may advance this source's dedicated cursor.
    raw = sys.stdin.buffer.read(16 * 1024 * 1024 + 1)
    if len(raw) > 16 * 1024 * 1024:
        raise SystemExit("Text relay exceeds 16 MiB")
    doc = json.loads(raw)
    if doc["env"] != args.env or doc["thread"] != args.thread or not args.thread:
        raise SystemExit("Unexpected relay source")
    seq = doc["seq"]
    if type(seq) is not int or not 0 <= seq < 2**53 or not doc["messages"]:
        raise SystemExit("Invalid text checkpoint")
    env = args.env + ":text:" + hashlib.sha256(args.thread.encode()).hexdigest()
    box = args.env + "-text"
    meta = dict(box=box, title=clean(doc["title"])[:512] or "(untitled)", updated=doc["updated"],
                gitWarning="Text only. Verify the GitHub revision separately.")
    rows, seen = [], set()
    for ordinal, (mid, role, at, text) in enumerate(doc["messages"]):
        if not re.fullmatch("[a-f0-9]{64}", mid) or mid in seen or role not in ("user", "assistant"):
            raise SystemExit("Invalid relay message")
        seen.add(mid)
        datetime.datetime.fromisoformat(at.replace("Z", "+00:00"))
        rows.extend(chunks(dict(payload_json="{}", type=role + "_message", message=json.dumps(dict(text=text)),
                                ordinal=ordinal, status="completed", mid=mid, activity_at=at, run_id=None, model=None)))
    datetime.datetime.fromisoformat(meta["updated"].replace("Z", "+00:00"))
    state = request("state", env=env)
    previous = state["seq"] if state else 0
    if seq < previous:
        raise SystemExit("Text checkpoint is stale")
    for offset in range(0, len(rows), 40):
        request("write", env=env, thread=args.thread, seq=seq, meta=meta, rows=rows[offset:offset+40])
    ack = request("ack", env=env, box=box, previous=previous, seq=seq, reconciled=False)
    if ack["seq"] != seq:
        raise SystemExit("Text checkpoint was not acknowledged")
    return dict(env=env, thread=args.thread, seq=seq, messages=len(seen), chunks=len(rows), mode="text-only")


def main(args):
    if args.action == "import-text":
        return import_text(args)
    if args.action == "sync":
        return sync(args)
    if args.action == "find":
        res = request("search", box=args.box, query=args.query)
        res["resolution"] = ["missing", "unique", "ambiguous"][min(2, len(res["matches"]))]
        return res
    key = dict(env=args.env, thread=args.thread)
    if args.action == "page":
        return request("page", **key, cursor=args.cursor, limit=args.limit, reverse=args.latest, query=args.contains)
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
        if (pin.get("sourceBranch") != meta.get("branch") or (pin.get("pr") and pin["pr"] not in meta["prs"])
                or (not pin.get("explicit") and not pin.get("pr") and pin["branch"] != meta.get("branch"))):
            raise SystemExit("Source branch or PR changed. Ask for the repository and revision.")
        try:
            cur = pr_pin({"url": pin["pr"]}, pin["branch"]) if pin.get("pr") else None
            pin["current"] = (cur["head"] if cur and cur["repo"] == pin["repo"] else None) if pin.get("pr") else remote(pin["repo"], pin["branch"])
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
capture.add_argument("--text-only", action="store_true", help="omit tool records")
capture.add_argument("--only-thread", metavar="THREAD", help="use a separate source cursor for this thread only")
capture.add_argument("--reconcile", action="store_true")
capture.add_argument("--if-enabled", action="store_true")
capture.add_argument("--pin", nargs=2, metavar=("THREAD", "REPO"))
find = commands.add_parser("find", help="search box and title or thread ID")
find.add_argument("box")
find.add_argument("query")
for action in ("show", "verify", "page", "export-text", "import-text"):
    sub = commands.add_parser(action)
    sub.add_argument("env")
    sub.add_argument("thread")
    if action == "page":
        sub.add_argument("--latest", action="store_true")
        sub.add_argument("--cursor", default="")
        sub.add_argument("--contains", default="")
        sub.add_argument("--limit", type=int, choices=range(1, 9), default=3)
args = cli.parse_args(sys.argv[4:])
if args.action == "sync" and args.if_enabled and not (Path.home() / ".config/devbox/archive-enabled").exists():
    raise SystemExit("Archive sync skipped: archive-enabled marker missing")
os.environ["GIT_TERMINAL_PROMPT"] = "0"
try:
    if args.action == "export-text":
        token = None
        print(json.dumps(export_text(args), ensure_ascii=False))
        sys.exit(0)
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
    raise SystemExit("Missing Routine devbox thread archive url/credential or 1Password access" if e.cmd[0] == devbox
                     else "Cannot verify T3 or GitHub. Check installation, repository and authentication.")
except (sqlite3.Error, OSError, ValueError, KeyError, TypeError, subprocess.TimeoutExpired) as e:
    raise SystemExit(f"Archive stopped ({type(e).__name__}). Check T3 schema, configuration and connectivity.")
