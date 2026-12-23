// Run from the devbox root after bun run build. All resources are disposable.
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

async function overlappingWrites(url, db) {
  const post = async (path, data) => (await fetch(url+path, {
    method:"POST", headers:{authorization:"Bearer "+token}, body:JSON.stringify({env:"race",...data}),
  })).status;
  const write = (seq,rows,thread="race") => post("write",{
    thread,seq,rows,meta:{title:"version "+seq,updated:"2026-12-01"},
  });
  const row = (id,text,part=0,parts=1) => ({id,part,ordinal:1,body:{text,parts}});
  const same = row("same","unchanged");
  const pair = id => [row(id,"first",0,2),row(id,"second",1,2)];
  assert.equal(await write(1,[same,...pair("shortened"),...pair("kept")]),200);
  assert.equal(await write(3,[same,row("shortened","new")]),200);
  const snapshot = async () => (await db.prepare(
    "SELECT id,part,seq,json_extract(body,'$.text') AS text FROM items WHERE env='race' ORDER BY id,part"
  ).all()).results.map(r=>[r.id,r.part,r.seq,r.text]);
  const expected = [["kept",0,1,"first"],["kept",1,1,"second"],["same",0,3,"unchanged"],["shortened",0,3,"new"]];
  assert.deepEqual(await snapshot(),expected);
  const old = [row("same","old"),...pair("shortened"),row("kept","old")];
  assert.equal(await write(2,old),409);
  assert.deepEqual(await snapshot(),expected);
  assert.equal(await post("ack",{box:"fixture",previous:0,seq:3}),200);
  assert.equal(await write(2,old),409);
  assert.equal(await write(2,old,"absent"),409);
  assert.deepEqual(await snapshot(),expected);
  assert.deepEqual((await db.prepare("SELECT title FROM threads WHERE env='race'").all()).results,[{title:"version 3"}]);
  console.log("unchanged item sequence advanced, stale inserts, deletes and updates blocked before and after ack");
}

async function drill() {
  const url = String(await mf.ready);
  const db = await mf.getD1Database("DB");
  for (const sql of fs.readFileSync("archive/schema.sql","utf8").split(";")) {
    if (sql.trim()) await db.prepare(sql).run();
  }
  for (const path of ["search","page","write","state","ack"]) {
    for (const credential of ["", "Bearer " + "x".repeat(64)]) {
      const result = await fetch(url+path, { method: "POST", headers: { authorization: credential } });
      assert.equal(result.status, 401);
    }
  }
  const repo = temp+"/fixture", source = temp+"/userdata", remote = temp+"/upstream.git";
  const env = {
    PATH: temp+":"+process.env.PATH, HOME: temp, T3CODE_HOME: temp, DEVBOX_CODE_DIR: temp,
    GIT_ALLOW_PROTOCOL:"file", GIT_CONFIG_NOSYSTEM:"1", GIT_CONFIG_GLOBAL:"/dev/null",
    GIT_CONFIG_COUNT:"1", GIT_CONFIG_KEY_0:"url.file://"+remote+".insteadOf",
    GIT_CONFIG_VALUE_0:"https://github.com/example/fixture.git",
    FIXTURE_URL:url, FIXTURE_AUTH:token,
  };
  fs.mkdirSync(temp+"/.config/devbox",{ recursive:true });
  fs.writeFileSync(temp+"/.config/devbox/op.env","OP_SERVICE_ACCOUNT_TOKEN=fixture\n");
  fs.writeFileSync(temp+"/op",`#!/bin/sh
test "$1" = read || exit 1
case "$2" in
  'op://Routine/devbox thread archive/url') echo "$FIXTURE_URL";;
  'op://Routine/devbox thread archive/credential') echo "$FIXTURE_AUTH";;
  *) exit 1;;
esac
`,{mode:0o700});
  fs.writeFileSync(temp+"/t3",'#!/bin/sh\ntest "$1" = --version || exit 42\necho "t3 v0.1.14"\n',{mode:0o700});
  const git = async (...args) => (await exec("git",args,{env})).stdout.trim();
  const cli = async (...args) => {
    const { stdout } = await exec("./dist/devbox",["archive",...args],{env});
    return JSON.parse(stdout);
  };
  await git("init","-q","--bare",remote);
  await git("init","-q","-b","benchmark",repo);
  await git("-C",repo,"remote","add","origin","https://github.com/example/fixture.git");
  fs.writeFileSync(repo+"/samples","11\n23\n37\n");
  await git("-C",repo,"add","samples");
  await git("-C",repo,"-c","user.name=test","-c","user.email=test@example.invalid","commit","-qm","fixture");
  await git("-C",repo,"push","-q","origin","benchmark");
  const head = await git("-C",repo,"rev-parse","HEAD");
  // Model GitHub's four-field response without a network or credential.
  const link = "https://github.com/example/fixture/pull/42";
  env.FIXTURE_PR = JSON.stringify(["example/fixture","example/fixture","benchmark",head]);
  fs.writeFileSync(temp+"/gh",`#!/bin/sh
test "$1 $2 $3 $4 $5" = "api --hostname github.com repos/example/fixture/pulls/42 --jq" || exit 42
echo "$FIXTURE_PR"
`,{mode:0o700});
  fs.mkdirSync(source);
  fs.writeFileSync(source+"/environment-id","fixture-env\n");
  const file = source+"/statev2.sqlite";
  const t = new DatabaseSync(file);
  t.exec(`CREATE TABLE orchestration_v2_projection_metadata(projection_name,last_sequence,schema_version);
    INSERT INTO orchestration_v2_projection_metadata VALUES ('thread-projections',1,2);
    CREATE TABLE orchestration_v2_projection_threads(thread_id,title,updated_at,project_id,payload_json,deleted_at);
    INSERT INTO orchestration_v2_projection_threads VALUES
      ('fed','Fed benchmark','2026-12-01','p','{"branch":null}',NULL),
      ('other','Fed benchmark retry','2026-12-02','p','{}',NULL);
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
  assert.ok(!fs.existsSync(temp+"/.git"));
  const add = (i,type,data) => t.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?,'fed',?,?,'completed','2026-12-01','run',?)")
    .run("i"+i,i,type,JSON.stringify(data));
  const canary = "CANARY_NO_EXPORT";
  const transcript = "A repeated benchmark observation. ".repeat(1200)+"End of long observation.";
  t.prepare("INSERT INTO orchestration_v2_projection_messages VALUES ('m','fed','user','2026-12-01','2026-12-01','run',?)")
    .run(JSON.stringify({text:"Compute the median of samples.\n"+"API_KEY="+canary,
      attachments:[{id:"s",name:"plot.png",mimeType:"image/png",data:canary}]}));
  add(1,"user_message",{messageId:"m"});
  add(2,"assistant_message",{text:transcript});
  add(3,"reasoning",{text:canary});
  add(4,"dynamic_tool",{toolName:"read", input:{path:"samples",author:"fixture"},output:{text:"[Earlier output truncated]\n11\n23\n37",token:canary}});
  add(5,"command_execution",{input:"op read op://Routine/example/credential", output:canary});
  add(6,"command_execution",{input:"cat samples",output:"11\n23\n37\nAuthorization: Bearer "+canary});
  add(7,"dynamic_tool",{toolName:"request_secret",input:{},output:canary});
  add(8,"assistant_message",{text:"-----BEGIN PRIVATE KEY-----\n"+canary+"\n-----END PRIVATE KEY-----"});
  add(9,"file_change",{fileName:"report",diffStr:canary});
  add(243,"dynamic_tool",{toolName:"read",input:{path:"report"},outputOmitted:true});
  add(244,"dynamic_tool",{toolName:"read",output:{mimeType:"image/jpeg",data:canary}});
  for (let i=10;i<=240;i++) {
    if (i<21 || i>35) add(i,i%2 ? "user_message":"assistant_message",{text:"exchange "+i});
  }
  const probe = "SYNTHETIC_PROBE_ONLY";
  add(21,"command_execution",{input:'echo "$API_KEY"',output:probe});
  add(22,"dynamic_tool",{toolName:"read",input:{credential:probe},output:{text:probe}});
  add(23,"command_execution",{input:"cat samples",output:"[Earlier output truncated]\n"+probe});
  add(24,"dynamic_tool",{toolName:"read",input:{options:[{password:canary}]},output:{text:canary}});
  add(25,"command_execution",{input:'some_command "${API_KEY}"',output:canary});
  add(26,"dynamic_tool",{toolName:"getCredential",input:{},output:{text:canary}});
  add(27,"dynamic_tool",{toolName:"read",input:{name:"API_KEY"},output:{text:canary}});
  add(28,"dynamic_tool",{toolName:"read",input:{path:"op://Routine/fixture/value"},output:{text:canary}});
  add(29,"assistant_message",{text:"password: |\n  "+canary+"\n\n  "+canary+"\nvisible: ok"});
  add(30,"dynamic_tool",{toolName:"read",input:{path:"config"},output:{
    DOCKER_AUTH_CONFIG:JSON.stringify({auths:{example:{auth:canary}}}),DOCKER_CONTEXT:"safe-build",
    logs:["DOCKER_AUTH_CONFIG="+canary,'{"DOCKER_AUTH_CONFIG":"'+canary+'"}',
      "  password: >- # folded\r\n    "+canary+"\r\n    "+canary+"\r\n  visible: kept"]}});
  const ordinary = "author: review\nDOCKER_CONTEXT: safe-build\nvisible: ok";
  add(31,"assistant_message",{text:'PASSWORD="first\n'+canary+'"\nvisible: ok'});
  add(32,"assistant_message",{text:"password: 'first\n  "+canary+"'\nvisible: ok"});
  add(33,"assistant_message",{text:'{\n  "credentials": {\n    "value": "'+canary+'"\n  }\n}\nvisible: ok'});
  add(34,"assistant_message",{text:ordinary});
  add(35,"user_message",{text:"prefix ".repeat(600)+"api_key: [\n  "+canary+"\n]"});
  add(241,"command_execution",{input:"touch "+temp+"/NEVER_REPLAY",output:"historical action only"});
  // Two unpaired messages between the first and second turns, and one after all activity.
  // Creation order differs from both lexical ID and last edit order.
  t.exec(`UPDATE orchestration_v2_projection_turn_items SET updated_at='2026-12-03' WHERE ordinal>1;
    INSERT INTO orchestration_v2_projection_messages VALUES
      ('z','fed','assistant','2026-12-02T03:00:00Z','2026-12-06','run','{"text":"first gap"}'),
      ('a','fed','user','2026-12-02T04:00:00Z','2026-12-02','run','{"text":"second gap"}'),
      ('late','fed','assistant','2026-12-04','2026-12-04','run','{"text":"last gap"}');`);
  add(242,"dynamic_tool",{toolName:"inspect",output:{
    headers:{"X-Auth-Key":canary}, privateKey:canary, session:canary, auth:canary,
    extra:[{name:"API_KEY",value:canary},{label:"password",value:canary}],
    logs:["ssh://user:"+canary+"@example.invalid","api_key:\n"+canary,
      "DATABASE_URL="+canary, "access_key_id="+canary, "0x"+"ab".repeat(32),
      "https://example.invalid/path?sig="+canary,"<analysis>"+canary+"</analysis>"]}});
  const longId = "provider:"+ "x".repeat(512);
  t.prepare("UPDATE orchestration_v2_projection_turn_items SET turn_item_id=? WHERE ordinal=241").run(longId);
  const hash = () => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  const before = hash();
  const first = await cli("sync");
  assert.equal(first.threads,2);
  const checkRedaction = async () => {
    const rows = (await db.prepare("SELECT id,body FROM items WHERE env='fixture-env'").all()).results;
    assert.ok(rows.every(row=>!row.body.includes(canary)));
    assert.deepEqual((await cli("page","fixture-env","fed","--contains",canary)).items,[]);
    const texts = id => rows.filter(row=>row.id===id).map(row=>JSON.parse(row.body).text);
    for (const id of ["i29","i31","i32","i33","i35"]) assert.deepEqual(texts(id),["[redacted]"]);
    assert.deepEqual(texts("i34"),[ordinary]);
    const config = JSON.parse(texts("i30")[0]).output;
    assert.equal(config.DOCKER_CONTEXT,"safe-build");
    assert.deepEqual(config.logs,Array(3).fill("[redacted]"));
  };
  await checkRedaction();
  const hits = await cli("page","fixture-env","fed","--contains",probe);
  assert.deepEqual(hits.items.map(i=>i.id),["i23"]);
  assert.ok(hits.items[0].truncated);
  assert.match(hits.items[0].text,/cat samples/);
  console.log("Only the ordinary truncated cat samples control retained the probe");
  assert.equal(hash(),before);
  assert.equal((await cli("sync")).chunks,0);
  assert.equal((await cli("sync","--reconcile")).chunks,first.chunks);
  await checkRedaction();
  console.log("multiline credential canaries absent from D1 and /page on sync and reconcile, controls preserved");
  assert.equal((await db.prepare("SELECT count(*) n FROM items").first()).n,first.chunks);
  console.log("initial",first,"duplicate, read-only digest and authorization checks passed");
  const key = ["fixture-env","fed"];
  const pin = (await cli("verify",...key)).pins["example/fixture"];
  assert.equal(pin.head,head);
  assert.equal(pin.pr,link);
  assert.equal((await cli("page",...key,"--latest","--limit","1")).items[0].text,"last gap");
  const hashed = "sha256:"+createHash("sha256").update(longId).digest("hex");
  assert.equal((await cli("page",...key,"--contains","NEVER_REPLAY")).items[0].id,hashed);
  const original = env.FIXTURE_PR;
  for (const [source,ref,sha] of [["fork/fixture","benchmark",head],
       ["example/fixture","benchmark","a".repeat(40)],["example/fixture","moved",head]]) {
    env.FIXTURE_PR=JSON.stringify(["example/fixture",source,ref,sha]);
    await assert.rejects(cli("verify",...key),/HEAD changed/);
    await cli("sync","--reconcile");
    await assert.rejects(cli("verify",...key),/forked, moved or unverified/);
    env.FIXTURE_PR=original;
    await cli("sync","--reconcile");
  }
  const setLinks = links => t.prepare("UPDATE orchestration_v2_projection_threads SET payload_json=? WHERE thread_id='fed'")
    .run(JSON.stringify({pullRequests:links}));
  const linked = {url:link,repository:"example/fixture",number:42,host:"github.com",source:"agent"};
  const another = {url:link+"1",source:"agent"};
  setLinks([linked,another]);
  await cli("sync","--reconcile");
  await assert.rejects(cli("verify",...key),/Multiple linked PRs/);
  setLinks([{...linked,watch:{headSha:"b".repeat(40)}}]);
  await cli("sync","--reconcile");
  await assert.rejects(cli("verify",...key),/forked, moved or unverified/);
  setLinks([linked,{...another,source:"stack-dismissed"}]);
  await cli("sync","--reconcile");
  assert.equal((await cli("verify",...key)).pins["example/fixture"].head,head);
  console.log("multi-repo PR pin, fork, ref, SHA, watch, ambiguity and dismissal checks passed");
  setLinks([]);
  await cli("sync","--reconcile");
  await assert.rejects(cli("verify",...key),/Source branch or PR changed/);
  const workspace = root => t.prepare("UPDATE projection_projects SET workspace_root=?").run(root);
  workspace(repo);
  t.exec(`UPDATE orchestration_v2_projection_threads SET payload_json='{"branch":"benchmark","pullRequests":[]}' WHERE thread_id='fed'`);
  await cli("sync","--reconcile");
  assert.equal((await cli("verify",...key)).pins["example/fixture"].head,head);
  for (const [branch,worktreePath] of [["benchmark",temp+"/missing"],["other","/outside-code"],["benchmark",temp]]) {
    t.prepare("UPDATE orchestration_v2_projection_threads SET payload_json=? WHERE thread_id='fed'")
      .run(JSON.stringify({branch,worktreePath,pullRequests:[]}));
    await cli("sync","--reconcile");
    assert.match((await cli("show",...key)).meta.gitWarning,/Source checkout unavailable/);
    await assert.rejects(cli("verify",...key),/Source checkout unavailable/);
  }
  setLinks([]);
  await cli("sync","--reconcile");
  await assert.rejects(cli("verify",...key),/Source branch or PR changed/);
  workspace(temp);
  setLinks([linked]);
  await cli("sync","--pin","fed",repo);
  assert.equal((await cli("verify",...key)).pins["example/fixture"].head,head);
  await assert.rejects(cli("sync","--pin","absent",repo),/Unknown local thread/);
  await assert.rejects(cli("page",...key,"--limit","9"),/invalid choice/);
  t.exec(`UPDATE orchestration_v2_projection_metadata SET last_sequence=2;
    UPDATE orchestration_v2_projection_turn_items SET payload_json='{"text":"updated"}' WHERE ordinal=240;
    INSERT INTO orchestration_events VALUES ('fed',2,2,'thread','turn-item.updated','{"id":"i240"}');`);
  await db.prepare("CREATE TRIGGER lost_ack BEFORE UPDATE ON sources BEGIN SELECT RAISE(IGNORE); END").run();
  await assert.rejects(cli("sync"),/HTTP 409/);
  assert.equal((await db.prepare("SELECT seq FROM sources").first()).seq,1);
  assert.equal((await cli("show",...key)).pending,1);
  await db.prepare("DROP TRIGGER lost_ack").run();
  const update = await cli("sync");
  assert.equal((await cli("show",...key)).pending,0);
  assert.equal(update.chunks,1);
  console.log("incremental",update);
  t.exec(`UPDATE orchestration_v2_projection_metadata SET last_sequence=3;
    UPDATE orchestration_v2_projection_provider_turns SET payload_json='{"model":"actual-late"}';
    INSERT INTO orchestration_events VALUES ('fed',3,2,'thread','provider-turn.updated',
      '{"id":"turn-1","runAttemptId":"attempt","model":"actual-late"}');`);
  const modelUpdate = await cli("sync");
  assert.equal(modelUpdate.chunks,first.chunks);
  assert.equal((await cli("page",...key)).items[0].model,"actual-late");
  console.log("provider-turn only update, 521-character ID and cleared branch/PR checks passed");
  t.exec(`DELETE FROM orchestration_events;
    UPDATE orchestration_v2_projection_metadata SET last_sequence=4;
    INSERT INTO orchestration_v2_projection_metadata VALUES ('event-log-pruned-through',4,2);`);
  add(245,"user_message",{text:"Calculate that median using the earlier instructions."});
  t.exec("UPDATE orchestration_v2_projection_turn_items SET updated_at='2026-12-05' WHERE ordinal=245");
  const reconciled = await cli("sync");
  assert.equal(reconciled.pruned,true);
  t.exec("UPDATE orchestration_v2_projection_metadata SET schema_version=99");
  await assert.rejects(cli("sync"),/Unsupported T3 projection version/);
  t.close();
  fs.rmSync(source,{recursive:true});
  fs.rmSync(repo,{recursive:true});
  assert.equal(fs.existsSync(source),false);
  const box = require("node:os").hostname();
  assert.equal((await cli("find",box,"Fed benchmark")).resolution,"ambiguous");
  const single = await cli("find",box,"benchmark retry");
  assert.equal(single.resolution,"unique");
  await assert.rejects(cli("verify","fixture-env","other"),/No verified pushed branch/);
  assert.equal((await cli("find",box,"not present")).resolution,"missing");
  const match = await cli("show",...key);
  assert.equal(match.meta.prs.length,1);
  const recent = await cli("page",...key,"--latest","--limit","1");
  assert.match(recent.items[0].text,/Calculate that median/);
  const earlier = await cli("page",...key,"--contains","Compute the median");
  assert.equal(earlier.items.length,1);
  assert.match(earlier.items[0].text,/reference only.*plot.png/);
  let cursor="", all=[], pages=0;
  do {
    const page = await cli("page",...key,"--limit","8","--cursor",cursor);
    assert.ok(page.items.length<=8);
    all.push(...page.items);
    cursor=page.next;
    pages++;
  } while (cursor && pages<100);
  assert.equal(all.length,reconciled.chunks);
  assert.deepEqual(all.slice(0,4).map(i=>i.id),["message/m","message/z","message/a","i2"]);
  assert.equal(all.at(-2).text,"last gap");
  assert.equal(new Set(all.map(i=>i.pos)).size,all.length);
  assert.equal(all.filter(i=>i.id==="i2").map(i=>i.text).join(""),transcript);
  assert.equal(all.find(i=>i.id==="i240").text,"updated");
  assert.ok(all.find(i=>i.id==="i4").truncated);
  assert.ok(all.find(i=>i.id==="i243").truncated);
  assert.match(all.find(i=>i.id==="i4").text,/11.*23.*37/);
  assert.match(all.find(i=>i.id==="i6").text,/cat samples/);
  for (const id of ["i21","i22","i24","i25","i26","i27","i28"]) {
    assert.equal(all.find(i=>i.id===id).text,"[sensitive tool call and result withheld]");
  }
  assert.ok(all.every(i=>i.model==="actual-late"));
  for (const table of ["sources","threads","items"]) {
    const contents = JSON.stringify((await db.prepare("SELECT * FROM "+table).all()).results);
    assert.ok(!contents.includes(canary) && !contents.includes(token) && !contents.includes("ab".repeat(32)));
  }
  await cli("verify",...key);
  const dest=temp+"/destination";
  await git("clone","-q","--branch",pin.branch,"https://github.com/"+pin.repo+".git",dest);
  assert.equal(await git("-C",dest,"rev-parse","HEAD"),head);
  const values=fs.readFileSync(dest+"/samples","utf8").trim().split("\n").map(Number).sort((a,b)=>a-b);
  assert.equal(values[1],23);
  assert.ok(!fs.existsSync(temp+"/NEVER_REPLAY"));
  console.log({source:"removed",pages,chunks:all.length,branch:pin.branch,head,median:values[1]});
  await git("-C",dest,"-c","user.name=test","-c","user.email=test@example.invalid","commit","-q","--allow-empty","-m","moved");
  await git("-C",dest,"push","-q","origin","benchmark");
  await assert.rejects(cli("verify",...key),/HEAD changed/);
  await git("--git-dir="+remote,"update-ref","-d","refs/heads/benchmark");
  await assert.rejects(cli("verify",...key),/branch missing/);
  assert.ok((await cli("page",...key)).items.length);
  console.log("failed ack retried, unsupported schema rejected, moved and missing branches blocked, transcript available");
  await overlappingWrites(url,db);
}
drill().finally(async()=>{ await mf.dispose(); fs.rmSync(temp,{recursive:true,force:true}); });
