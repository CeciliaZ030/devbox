// Run from the devbox root after bun run build. All resources are synthetic and disposable.
const { Miniflare } = require("miniflare");
const { DatabaseSync } = require("node:sqlite");
const { randomBytes, createHash } = require("node:crypto");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const fs = require("node:fs");
const assert = require("node:assert/strict");
const exec = promisify(execFile);
const temp = fs.mkdtempSync("/tmp/devbox-archive-");
const token = randomBytes(32).toString("hex");
const mf = new Miniflare({ modules: true, scriptPath: "archive/worker.js",
  compatibilityDate: "2026-01-01", d1Databases: ["DB"], bindings: { ARCHIVE_TOKEN: token } });

async function testWorker(url, db) {
  for (const p of ["search", "page", "write", "state", "ack"])
    for (const c of ["", "Bearer " + "x".repeat(64)])
      assert.equal((await fetch(url + p, { method: "POST", headers: { authorization: c } })).status, 401);
  const post = async (p, d) => {
    const r = await fetch(url + p, { method: "POST", headers: { authorization: "Bearer " + token }, body: JSON.stringify(d) });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  assert.equal((await post("write", { env: "b", thread: "t", seq: 1, rows: [], meta: { title: "x", updated: "2026-12-01", box: "b" }, pin: { repo: 'evil/x"', branch: "main", head: "a".repeat(40) } })).status, 400);
  const chunked = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(JSON.stringify({ env: "b" }))); c.close(); } });
  assert.equal((await fetch(url + "state", { method: "POST", headers: { authorization: "Bearer " + token }, body: chunked, duplex: "half" })).status, 200);
  assert.equal((await post("state", { env: "x".repeat(1000001) })).status, 400);
  // Pre-ack visibility: written thread before first /ack is searchable with pending=1.
  assert.equal((await post("write", { env: "pre", thread: "t1", seq: 1, rows: [], meta: { title: "Unacked", updated: "2026-12-01", box: "pre-box" } })).status, 200);
  assert.equal((await post("search", { box: "pre-box", query: "Unacked" })).json.matches[0].pending, 1);
  // Server stale-write / atomic concurrency protection (pre-ack and post-ack).
  const write = (seq, rows, thread = "r") => post("write", { env: "race", thread, seq, rows, meta: { title: "v" + seq, updated: "2026-12-01", box: "rb" }, pin: { repo: "example/pr", branch: "main", head: "h" + seq } }).then(r => r.status);
  const ack = (previous, seq) => post("ack", { env: "race", box: "rb", previous, seq }).then(r => r.status);
  const row = (id, part, parts, text) => ({ id, ordinal: 1, part, body: { text, parts } });
  const snap = () => Promise.all(["threads", "items"].map(async t => (await db.prepare("SELECT * FROM " + t + " WHERE env='race' ORDER BY rowid").all()).results));
  const base = [row("shrink", 0, 2, "old"), row("shrink", 1, 2, "tail"), row("kept", 0, 2, "k0"), row("kept", 1, 2, "k1"), row("same", 0, 1, "same")];
  const newest = [row("shrink", 0, 1, "short"), row("same", 0, 1, "same")];
  const older = [row("kept", 0, 1, "del"), row("shrink", 1, 2, "res"), row("same", 0, 1, "rev"), row("extra", 0, 1, "ins")];
  assert.equal(await write(1, base), 200);
  assert.equal(await ack(0, 1), 200);
  assert.equal(await write(3, newest), 200);
  const gold = await snap();
  assert.deepEqual(gold[1].map(r => [r.id, r.part, r.seq]), [["shrink", 0, 3], ["kept", 0, 1], ["kept", 1, 1], ["same", 0, 3]]);
  for (const stage of ["pre-ack", "post-ack"]) {
    assert.deepEqual(await Promise.all([write(3, newest), write(2, older), write(3, newest), write(2, [older[1]])]), [200, 409, 200, 409]);
    assert.deepEqual(await snap(), gold);
    if (stage === "pre-ack") assert.equal(await ack(1, 3), 200);
  }
  assert.equal(await write(2, older, "absent"), 409);
  assert.equal(await ack(1, 2), 409);
  assert.equal(await ack(3, 3), 200);
}

async function drill() {
  const url = String(await mf.ready);
  const db = await mf.getD1Database("DB");
  for (const sql of fs.readFileSync("archive/schema.sql", "utf8").split(";")) if (sql.trim()) await db.prepare(sql).run();
  await testWorker(url, db);

  const repo = temp + "/fixture", source = temp + "/userdata", remote = temp + "/upstream.git";
  const env = {
    PATH: temp + ":" + process.env.PATH, HOME: temp, T3CODE_HOME: temp, DEVBOX_CODE_DIR: temp,
    GIT_ALLOW_PROTOCOL: "file", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "url.file://" + remote + ".insteadOf", GIT_CONFIG_VALUE_0: "https://github.com/example/fixture.git",
    GIT_CONFIG_KEY_1: "url.file://" + remote + ".insteadOf", GIT_CONFIG_VALUE_1: "ssh://git@github.com/example/fixture.git",
    FIXTURE_URL: url, FIXTURE_AUTH: token,
  };
  fs.mkdirSync(temp + "/.config/devbox", { recursive: true });
  fs.writeFileSync(temp + "/.config/devbox/op.env", "OP_SERVICE_ACCOUNT_TOKEN=fixture\n");
  fs.writeFileSync(temp + "/op", `#!/bin/sh\necho "$*" >> "${temp}/op.calls"\ntest "$1" = read || exit 1\ncase "$2" in 'op://Routine/devbox thread archive/url') echo "$FIXTURE_URL";; 'op://Routine/devbox thread archive/credential') echo "$FIXTURE_AUTH";; *) exit 1;; esac\n`, { mode: 0o700 });
  fs.writeFileSync(temp + "/t3", '#!/bin/sh\necho "t3 v0.1.15"\n', { mode: 0o700 });
  const git = async (...a) => (await exec("git", a, { env })).stdout.trim();
  const cli = async (...a) => JSON.parse((await exec("./dist/devbox", ["archive", ...a], { env })).stdout);

  await git("init", "-q", "--bare", remote);
  await git("init", "-q", "-b", "benchmark", repo);
  await git("-C", repo, "remote", "add", "origin", "https://github.com/example/fixture.git");
  fs.writeFileSync(repo + "/samples", "11\n23\n37\n");
  await git("-C", repo, "add", "samples");
  await git("-C", repo, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-qm", "fixture");
  await git("-C", repo, "push", "-q", "origin", "benchmark");
  let head = await git("-C", repo, "rev-parse", "HEAD");
  const link = "https://github.com/example/fixture/pull/42";
  env.FIXTURE_PR = JSON.stringify(["example/fixture", "example/fixture", "benchmark", head]);
  fs.writeFileSync(temp + "/gh", '#!/bin/sh\ntest "$1 $2 $3 $4 $5" = "api --hostname github.com repos/example/fixture/pulls/42 --jq" || exit 42\necho "$FIXTURE_PR"\n', { mode: 0o700 });

  fs.mkdirSync(source);
  fs.writeFileSync(source + "/environment-id", "fixture-env\n");
  const file = source + "/statev2.sqlite", t = new DatabaseSync(file);
  t.exec(`CREATE TABLE orchestration_v2_projection_metadata(projection_name,last_sequence,schema_version);
    INSERT INTO orchestration_v2_projection_metadata VALUES ('thread-projections',1,2);
    CREATE TABLE orchestration_v2_projection_threads(thread_id,title,updated_at,project_id,payload_json,deleted_at);
    INSERT INTO orchestration_v2_projection_threads VALUES ('fed','Fed benchmark','2026-12-01','p','{"branch":null}',NULL),('other','Fed benchmark retry','2026-12-02','p','{}',NULL);
    CREATE TABLE projection_projects(project_id,title,workspace_root);
    CREATE TABLE projection_thread_pull_requests(thread_id,url,source,snapshot_json);
    INSERT INTO projection_thread_pull_requests VALUES ('fed','https://github.com/example/fixture/pull/42','agent','{"headBranch":"benchmark"}');
    CREATE TABLE orchestration_v2_projection_messages(message_id,thread_id,role,created_at,updated_at,run_id,payload_json);
    CREATE TABLE orchestration_v2_projection_turn_items(turn_item_id,thread_id,ordinal,type,status,updated_at,run_id,payload_json);
    CREATE TABLE orchestration_v2_projection_runs(run_id,payload_json);
    INSERT INTO orchestration_v2_projection_runs VALUES ('run','{"activeAttemptId":"attempt","model":"requested"}');
    CREATE TABLE orchestration_v2_projection_provider_turns(thread_id,run_attempt_id,ordinal,payload_json);
    INSERT INTO orchestration_v2_projection_provider_turns VALUES ('fed','attempt',1,'{"model":"executed"}');
    CREATE TABLE orchestration_events(stream_id,sequence,application_event_version,aggregate_kind,event_type,payload_json);
    INSERT INTO orchestration_events VALUES ('fed',1,2,'thread','thread.created','{}');`);
  t.prepare("INSERT INTO projection_projects VALUES ('p','example',?)").run(temp);
  const add = (i, type, data) => t.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?,'fed',?,?,'completed','2026-12-01','run',?)").run("i" + i, i, type, JSON.stringify(data));
  const canary = "CANARY_NO_EXPORT", probe = "SYNTHETIC_PROBE_ONLY";
  const transcript = "A repeated benchmark observation. ".repeat(1200) + "End of long observation.";
  t.prepare("INSERT INTO orchestration_v2_projection_messages VALUES ('m','fed','user','2026-12-01','2026-12-01','run',?)")
    .run(JSON.stringify({ text: "Compute the median of samples.\nAPI_KEY=" + canary, attachments: [{ id: "s", name: "plot.png", mimeType: "image/png", data: canary }] }));
  add(1, "user_message", { messageId: "m" });
  add(2, "assistant_message", { text: transcript });
  add(3, "reasoning", { text: canary });
  add(4, "dynamic_tool", { toolName: "read", input: { path: "samples", author: "fixture" }, output: { text: "[Earlier output truncated]\n11\n23\n37", token: canary } });
  add(5, "command_execution", { input: "op read op://Routine/example/credential", output: canary });
  add(6, "command_execution", { input: "cat samples", output: "11\n23\n37\nAuthorization: Bearer " + canary });
  add(7, "dynamic_tool", { toolName: "request_secret", input: {}, output: canary });
  add(8, "assistant_message", { text: "-----BEGIN PRIVATE KEY-----\n" + canary + "\n-----END PRIVATE KEY-----" });
  add(9, "file_change", { fileName: "report", diffStr: canary });
  add(243, "dynamic_tool", { toolName: "read", input: { path: "report" }, outputOmitted: true });
  add(244, "dynamic_tool", { toolName: "read", output: { mimeType: "image/jpeg", data: canary } });
  add(246, "checkpoint", { summary: "skip" });
  add(247, "notification", { text: "skip" });
  for (let i = 10; i <= 240; i++) if (i < 21 || i > 99) add(i, i % 2 ? "user_message" : "assistant_message", { text: "exchange " + i });
  add(21, "command_execution", { input: 'echo "$API_KEY"', output: probe });
  add(22, "dynamic_tool", { toolName: "read", input: { credential: probe }, output: { text: probe } });
  add(23, "dynamic_tool", { toolName: "read", input: { path: "samples" }, output: { text: "[Earlier output truncated]\n" + probe } });
  add(24, "dynamic_tool", { toolName: "read", input: { options: [{ password: canary }] }, output: { text: canary } });
  add(25, "command_execution", { input: 'some_command "${API_KEY}"', output: canary });
  add(26, "dynamic_tool", { toolName: "getCredential", input: {}, output: { text: canary } });
  add(27, "dynamic_tool", { toolName: "read", input: { name: "API_KEY" }, output: { text: canary } });
  add(28, "dynamic_tool", { toolName: "read", input: { path: "op://Routine/fixture/value" }, output: { text: canary } });
  const multi = [
    [29, "password: |+\n  " + canary + "\n\n  " + canary + "\nvisible: ok"],
    [31, 'PASSWORD="first\n' + canary + '"\nvisible: ok'],
    [32, "password: 'first\n  " + canary + "'\nvisible: ok"],
    [33, '{\n  "credentials": {\n    "value": "' + canary + '"\n  }\n}\nvisible: ok'],
    [35, "prefix ".repeat(600) + "api_key: [\n  " + canary + "\n]\nvisible: ok"],
    [36, "  'api_key': >- # demo\r\n    " + canary + "\r\n  visible: ok"],
    [37, "credentials:\n  provider:\n    value: " + canary + "\nvisible: ok"],
    [38, "- password: |\n    " + canary + "\n  visible: ok"],
    [39, "API_KEY=\n" + canary + "\nvisible: ok"],
    [40, '{"DOCKER_AUTH_CONFIG":"' + canary + '"}\nvisible: ok'],
    [41, JSON.stringify(JSON.stringify({ DOCKER_AUTH_CONFIG: canary })) + "\nvisible: ok"],
  ];
  for (const [id, text] of multi) add(id, "assistant_message", { text });
  add(30, "dynamic_tool", { toolName: "read", input: { path: "config" }, output: { DOCKER_AUTH_CONFIG: canary, DOCKER_CONTEXT: "safe-build", logs: ["  password: >-\r\n    " + canary + "\r\n  visible: kept"] } });
  ["TOKEN_STAGING=" + canary, "SECRET_VALUE=" + canary, "API_KEYS=" + canary, "PASSWORD_1=" + canary, "secrets: " + canary, "DB_PASS=" + canary, "<password>" + canary + "</password>", "login --password \\\n  " + canary, "STRIPE_KEY=" + canary, "Set `API_KEY=" + canary + "` first", "**Password:** " + canary, "grant_type=x&client_secret=" + canary, "Server=db;User=a;Password=" + canary, "https://e.invalid/cb#access_token=" + canary, '{"auths":{"r":{"auth":"' + canary + '"}}}', 'client_secret = """\n' + canary + '\n"""']
    .forEach((txt, i) => { add(60 + i, "assistant_message", { text: txt + "\nvisible: ok" }); add(80 + i, "command_execution", { input: "cat config", output: txt + "\nvisible: ok" }); });
  const ordinary = "author: review\nDOCKER_CONTEXT: safe-build\nkey: id\nsession: s1\nseed: 7\nsignature: fn()\npassed_tests: 10\nbypass_cache: true\n" + "=".repeat(84) + "\n/home/user/code/devbox/very/long/repository/path/exceeding/eighty/chars/archive.py\nhttps://github.com/CeciliaZ030/devbox/blob/main/archive/README.md#L42\nvisible: ok";
  add(34, "assistant_message", { text: ordinary });
  add(58, "command_execution", { input: "git diff src/main.ts", output: "+const key = 'ok';" });
  add(59, "dynamic_tool", { toolName: "apply_patch", input: { path: "src/main.ts", key: "v" }, output: { status: "applied" } });
  add(241, "command_execution", { input: "touch " + temp + "/NEVER_REPLAY", output: "historical action only" });
  add(98, "assistant_message", { text: "A_b-1".repeat(4096) });
  add(242, "dynamic_tool", { toolName: "inspect", output: { headers: { "X-Auth-Key": canary }, privateKey: canary, session: canary, auth: canary, extra: [{ name: "API_KEY", value: canary }], logs: ["https://api.telegram.org/bot123456789:" + "a".repeat(32) + canary + "/sendMessage", "123456789%3A" + "a".repeat(32) + canary, "ssh://user:" + canary + "@example.invalid", "DATABASE_URL=" + canary, "0x" + "ab".repeat(32), "https://example.invalid/path?sig=" + canary + "#L9", "<analysis>" + canary + "</analysis>"] } });
  t.exec(`UPDATE orchestration_v2_projection_turn_items SET updated_at='2026-12-03' WHERE ordinal>1;
    INSERT INTO orchestration_v2_projection_messages VALUES ('z','fed','assistant','2026-12-02T03:00:00Z','2026-12-06','run','{"text":"first gap"}'),('a','fed','user','2026-12-02T04:00:00Z','2026-12-02','run','{"text":"second gap"}'),('late','fed','assistant','2026-12-04','2026-12-04','run','{"text":"last gap"}');`);
  const longId = "provider:" + "x".repeat(512);
  t.prepare("UPDATE orchestration_v2_projection_turn_items SET turn_item_id=? WHERE ordinal=241").run(longId);

  const hash = () => createHash("sha256").update(fs.readFileSync(file)).digest("hex"), before = hash();
  // Missing markers fail visibly before any Routine lookup.
  await assert.rejects(exec("./dist/devbox", ["archive", "sync", "--if-enabled"], { env }), /marker missing/);
  assert.equal(fs.existsSync(temp + "/op.calls"), false);
  // An unregistered source can only emit a single thread's sanitized message projection.
  const dump = await cli("export-text", "fixture-env", "fed");
  assert.equal(fs.existsSync(temp + "/op.calls"), false);
  assert.equal(dump.messages.length, 4);
  assert(![canary, "plot.png", probe, "report"].some(s => JSON.stringify(dump).includes(s)));
  await assert.rejects(cli("export-text", "wrong", "fed"), /Wrong source/);
  const relay = (data, thread = "fed") => {
    const p = exec("./dist/devbox", ["archive", "import-text", "fixture-env", thread], { env });
    p.child.stdin.end(data);
    return p.then(r => JSON.parse(r.stdout));
  };
  await assert.rejects(relay(JSON.stringify(dump), "other"), /Unexpected relay source/);
  await assert.rejects(relay(JSON.stringify(dump).slice(0, -1)), /Archive stopped/);
  const relayed = await relay(JSON.stringify(dump));
  assert.equal(relayed.env, "fixture-env:text:" + createHash("sha256").update("fed").digest("hex"));
  assert.equal(relayed.messages, 4);
  assert.equal((await cli("show", relayed.env, "fed")).pending, 0);
  assert.equal((await cli("page", relayed.env, "fed", "--latest")).items[0].text, "last gap");
  await assert.rejects(relay(JSON.stringify({ ...dump, seq: 0 })), /stale/);
  fs.writeFileSync(temp + "/.config/devbox/archive-enabled", "");
  await assert.rejects(cli("sync", "--only-thread", "missing"), /Unknown local thread/);
  const scoped = await cli("sync", "--only-thread", "fed", "--text-only");
  const scopedRows = (await db.prepare("SELECT body FROM items WHERE env=?").bind(scoped.env).all()).results;
  assert.ok(scopedRows.length > 0 && scopedRows.every(r => ["assistant_message", "user_message"].includes(JSON.parse(r.body).kind)));
  assert.equal(scoped.env, "fixture-env:thread:" + createHash("sha256").update("fed").digest("hex"));
  assert.equal(scoped.threads, 1);
  assert.equal(await db.prepare("SELECT seq FROM sources WHERE env='fixture-env'").first(), null);
  assert.equal((await cli("show", scoped.env, "fed")).pending, 0);
  const t0 = Date.now(), first = await cli("sync", "--if-enabled");
  assert.ok(Date.now() - t0 < 15000, "sync too slow on 20KB token");
  const checkRedaction = async () => {
    const rows = (await db.prepare("SELECT id,body FROM items WHERE env='fixture-env'").all()).results;
    assert.ok(rows.every(r => !r.body.includes(canary)));
    assert.deepEqual((await cli("page", "fixture-env", "fed", "--contains", canary)).items, []);
    const joined = id => rows.filter(r => r.id === id).map(r => JSON.parse(r.body).text).join("");
    for (const [id] of multi) assert.match(joined("i" + id), /visible: ok/);
    for (let id = 60; id <= 75; id++) assert.match(joined("i" + id), /visible: ok/);
    assert.match(joined("i80"), /command output omitted/);
    assert.equal(joined("i34"), ordinary);
    assert.equal(joined("i58"), "[sensitive tool call and result withheld]");
    assert.equal(joined("i59"), "[sensitive tool call and result withheld]");
    assert.match(joined("i242"), /https:\/\/example\.invalid\/path\?\[redacted\]#L9/);
    assert.match(JSON.parse(joined("i30")).output.logs[0], /visible: kept/);
    assert.ok(!rows.some(r => ["i246", "i247"].includes(r.id)));
  };
  await checkRedaction();
  assert.deepEqual((await cli("page", "fixture-env", "fed", "--contains", probe)).items.map(i => i.id), ["i23"]);
  assert.equal(hash(), before);
  assert.equal((await cli("sync")).chunks, 0);
  assert.equal((await cli("sync", "--reconcile")).chunks, first.chunks);
  await checkRedaction();

  const key = ["fixture-env", "fed"];
  assert.equal((await cli("verify", ...key)).pins["example/fixture"].head, head);
  assert.equal((await cli("page", ...key, "--latest", "--limit", "1")).items[0].text, "last gap");
  assert.equal((await cli("page", ...key, "--contains", "NEVER_REPLAY")).items[0].id, "sha256:" + createHash("sha256").update(longId).digest("hex"));
  // Pushing a 2nd commit to the same PR updates the pin cleanly (no gitWarning poisoning).
  await git("-C", repo, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "second");
  await git("-C", repo, "push", "-q", "origin", "benchmark");
  head = await git("-C", repo, "rev-parse", "HEAD");
  env.FIXTURE_PR = JSON.stringify(["example/fixture", "example/fixture", "benchmark", head]);
  await cli("sync", "--reconcile");
  assert.equal((await cli("verify", ...key)).pins["example/fixture"].head, head);
  const orig = env.FIXTURE_PR;
  for (const bad of [["fork/fixture", "benchmark", head], ["example/fixture", "benchmark", "a".repeat(40)], ["example/fixture", "moved", head]]) {
    env.FIXTURE_PR = JSON.stringify(["example/fixture", ...bad]);
    await assert.rejects(cli("verify", ...key), /HEAD changed/);
    await cli("sync", "--reconcile");
    await assert.rejects(cli("verify", ...key), /forked, moved or unverified/);
    env.FIXTURE_PR = orig;
    await cli("sync", "--reconcile");
  }
  const setLinks = l => t.prepare("UPDATE orchestration_v2_projection_threads SET payload_json=? WHERE thread_id='fed'").run(JSON.stringify({ pullRequests: l }));
  const linked = { url: link, repository: "example/fixture", number: 42, host: "github.com", source: "agent" }, another = { url: link + "1", source: "agent" };
  setLinks([linked, another]); await cli("sync", "--reconcile"); await assert.rejects(cli("verify", ...key), /Multiple linked PRs/);
  setLinks([{ ...linked, watch: { headSha: "b".repeat(40) } }]); await cli("sync", "--reconcile"); await assert.rejects(cli("verify", ...key), /forked, moved or unverified/);
  setLinks([linked, { ...another, source: "stack-dismissed" }]); await cli("sync", "--reconcile"); assert.equal((await cli("verify", ...key)).pins["example/fixture"].head, head);
  setLinks([]); await cli("sync", "--reconcile"); await assert.rejects(cli("verify", ...key), /Source branch or PR changed/);
  t.prepare("UPDATE projection_projects SET workspace_root=?").run(repo);
  t.exec(`UPDATE orchestration_v2_projection_threads SET payload_json='{"branch":"benchmark","pullRequests":[]}' WHERE thread_id='fed'`);
  await cli("sync", "--reconcile"); assert.equal((await cli("verify", ...key)).pins["example/fixture"].head, head);
  for (const [branch, worktreePath] of [["benchmark", temp + "/missing"], ["other", "/outside-code"], ["benchmark", temp]]) {
    t.prepare("UPDATE orchestration_v2_projection_threads SET payload_json=? WHERE thread_id='fed'").run(JSON.stringify({ branch, worktreePath, pullRequests: [] }));
    await cli("sync", "--reconcile"); await assert.rejects(cli("verify", ...key), /Source checkout unavailable/);
  }
  const longBr = "feature/" + "a".repeat(82);
  await git("-C", repo, "checkout", "-q", "-b", longBr);
  await git("-C", repo, "remote", "set-url", "origin", "ssh://git@github.com/example/fixture.git");
  await git("-C", repo, "push", "-q", "origin", longBr);
  await cli("sync", "--pin", "fed", repo);
  assert.equal((await cli("verify", ...key)).pins["example/fixture"].branch, longBr);
  await git("-C", repo, "checkout", "-q", "benchmark");
  await git("-C", repo, "remote", "set-url", "origin", "https://github.com/example/fixture.git");
  t.prepare("UPDATE projection_projects SET workspace_root=?").run(temp);
  setLinks([linked]); await cli("sync", "--pin", "fed", repo);
  const pin = (await cli("verify", ...key)).pins["example/fixture"];
  await assert.rejects(cli("sync", "--pin", "absent", repo), /Unknown local thread/);
  await assert.rejects(cli("page", ...key, "--limit", "9"), /invalid choice/);

  t.exec(`UPDATE orchestration_v2_projection_metadata SET last_sequence=2; UPDATE orchestration_v2_projection_turn_items SET payload_json='{"text":"updated"}' WHERE ordinal=240; INSERT INTO orchestration_events VALUES ('fed',2,2,'thread','turn-item.updated','{"id":"i240"}');`);
  await db.prepare("CREATE TRIGGER lost_ack BEFORE UPDATE ON sources BEGIN SELECT RAISE(IGNORE); END").run();
  await assert.rejects(cli("sync"), /HTTP 409/);
  assert.equal((await cli("show", ...key)).pending, 1);
  await db.prepare("DROP TRIGGER lost_ack").run();
  assert.equal((await cli("sync")).chunks, 1);
  assert.equal((await cli("show", ...key)).pending, 0);
  t.exec(`UPDATE orchestration_v2_projection_metadata SET last_sequence=3; UPDATE orchestration_v2_projection_provider_turns SET payload_json='{"model":"actual-late"}'; INSERT INTO orchestration_events VALUES ('fed',3,2,'thread','provider-turn.updated','{"id":"t1","runAttemptId":"attempt","model":"actual-late"}');`);
  assert.equal((await cli("sync")).chunks, first.chunks);
  t.exec(`DELETE FROM orchestration_events; UPDATE orchestration_v2_projection_metadata SET last_sequence=4; INSERT INTO orchestration_v2_projection_metadata VALUES ('event-log-pruned-through',4,2);`);
  add(245, "user_message", { text: "Calculate that median using the earlier instructions." });
  t.exec("UPDATE orchestration_v2_projection_turn_items SET updated_at='2026-12-05' WHERE ordinal=245");
  const reconciled = await cli("sync");
  assert.equal(reconciled.pruned, true);
  t.exec("UPDATE orchestration_v2_projection_metadata SET schema_version=99");
  await assert.rejects(cli("sync"), /Unsupported T3 projection version/);
  t.close();

  fs.rmSync(source, { recursive: true }); fs.rmSync(repo, { recursive: true });
  const box = require("node:os").hostname();
  assert.equal((await cli("find", box, "Fed benchmark")).resolution, "ambiguous");
  assert.equal((await cli("find", box, "benchmark retry")).resolution, "unique");
  assert.equal((await cli("find", box, "not present")).resolution, "missing");
  await assert.rejects(cli("verify", "fixture-env", "other"), /No verified pushed branch/);
  assert.match((await cli("page", ...key, "--latest", "--limit", "1")).items[0].text, /Calculate that median/);
  assert.match((await cli("page", ...key, "--contains", "Compute the median")).items[0].text, /reference only.*plot\.png/);
  let cursor = "", all = [], pages = 0;
  do { const p = await cli("page", ...key, "--limit", "8", "--cursor", cursor); all.push(...p.items); cursor = p.next; pages++; } while (cursor && pages < 100);
  assert.equal(all.length, reconciled.chunks);
  assert.deepEqual(all.slice(0, 4).map(i => i.id), ["message/m", "message/z", "message/a", "i2"]);
  assert.equal(all.filter(i => i.id === "i2").map(i => i.text).join(""), transcript);
  assert.equal(all.find(i => i.id === "i240").text, "updated");
  assert.ok(all.find(i => i.id === "i4").truncated && all.find(i => i.id === "i243").truncated);
  for (const id of ["i21", "i22", "i24", "i25", "i26", "i27", "i28"]) assert.equal(all.find(i => i.id === id).text, "[sensitive tool call and result withheld]");
  assert.ok(all.every(i => i.model === "actual-late"));
  for (const tbl of ["sources", "threads", "items"]) {
    const raw = JSON.stringify((await db.prepare("SELECT * FROM " + tbl).all()).results);
    assert.ok(!raw.includes(canary) && !raw.includes(token) && !raw.includes("ab".repeat(32)));
  }
  await cli("verify", ...key);
  const dest = temp + "/destination";
  await git("clone", "-q", "--branch", pin.branch, "https://github.com/" + pin.repo + ".git", dest);
  assert.equal(await git("-C", dest, "rev-parse", "HEAD"), head);
  const vals = fs.readFileSync(dest + "/samples", "utf8").trim().split("\n").map(Number).sort((a, b) => a - b);
  assert.equal(vals[1], 23);
  assert.ok(!fs.existsSync(temp + "/NEVER_REPLAY"));
  await git("-C", dest, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-q", "--allow-empty", "-m", "moved");
  await git("-C", dest, "push", "-q", "origin", "benchmark");
  await assert.rejects(cli("verify", ...key), /HEAD changed/);
  await git("--git-dir=" + remote, "update-ref", "-d", "refs/heads/benchmark");
  await assert.rejects(cli("verify", ...key), /branch missing/);
  assert.ok((await cli("page", ...key)).items.length);
  console.log({ ok: true, pages, chunks: all.length, median: vals[1] });
}
drill().finally(async () => { await mf.dispose(); fs.rmSync(temp, { recursive: true, force: true }); });
