// Runs only inside browser.sh's disposable network and mount namespaces.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const { execFileSync, spawn } = require("node:child_process");
const { createHash, randomUUID } = require("node:crypto");
const { setTimeout: sleep } = require("node:timers/promises");
const { chromium } = require(process.env.PLAYWRIGHT);
assert.equal(process.ppid, 1, "run inside browser.sh PID namespace");
assert.equal(process.env.BROWSER_LISTEN, "127.0.0.1:19443");
const root = "https://" + process.env.BROWSER_DOMAIN;
const route = { name: "work", box: "bx_old", node: "node1", environment: randomUUID(), ip: "100.64.1.1" };
const replacement = { ...route, box: "bx_new", node: "node2", environment: randomUUID() };
function origin(r) {
  const digest = createHash("sha256").update([r.box, r.node, r.environment].join(".")).digest("hex");
  return "https://vm-" + digest.slice(0, 32) + "." + process.env.BROWSER_DOMAIN;
}
const old = origin(route), fresh = origin(replacement);
const origins = [root, old, fresh];
fs.writeFileSync("hosts", "127.0.0.1 localhost " + origins.map(o => new URL(o).hostname).join(" ") + "\n");
// Exercise TLS pass-through via an HTTP CONNECT proxy like Clash's mixed port.
const destinations = new Set();
const proxy = http.createServer();
proxy.on("connect", (req, downstream, head) => {
  if (!origins.some(o => o === "https://" + req.url)) return downstream.destroy();
  destinations.add(req.url);
  const upstream = require("node:net").connect(19443, "127.0.0.1", () => {
    downstream.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    upstream.write(head);
    downstream.pipe(upstream).pipe(downstream);
  });
  upstream.on("error", () => downstream.destroy());
  downstream.on("error", () => upstream.destroy());
});
proxy.listen(19444, "127.0.0.1");
let peer = route.node;
http.createServer((req, res) => {
  if (req.url !== "/localapi/v0/whois?addr=100.64.1.1:3773") return res.writeHead(404).end();
  res.end(JSON.stringify({ Node: { StableID: peer } }));
}).listen("/run/tailscale/tailscaled.sock");

async function publish(rows) {
  fs.writeFileSync("next", JSON.stringify(rows));
  fs.renameSync("next", "routes");
  await sleep(1300);
}
async function start(base, identity) {
  fs.mkdirSync(base + "/userdata", { recursive: true });
  fs.writeFileSync(base + "/userdata/environment-id", identity + "\n");
  const child = spawn(process.env.T3, ["serve", "--host", route.ip, "--port", "3773",
    "--base-dir", base, "--no-browser"], { stdio: "ignore", detached: true, env: { ...process.env, HOME: base } });
  for (let n = 0; n < 100; n++) {
    await sleep(250);
    assert.equal(child.exitCode, null);
    const res = await fetch("http://100.64.1.1:3773/api/auth/session").catch(() => null);
    if (res?.ok && !(await res.json()).authenticated) {
      const info = await fetch("http://100.64.1.1:3773/.well-known/t3/environment");
      assert.equal((await info.json()).environmentId, identity);
      return child;
    }
  }
  throw Error("T3 did not start");
}

async function run() {
  const first = await start(process.cwd() + "/one", route.environment);
  setInterval(() => { if (fs.existsSync("routes")) fs.utimesSync("routes", new Date(), new Date()); }, 20000);
  await publish([route]);
  const refusal = await new Promise(resolve => {
    https.get(root, res => resolve(res.statusCode)).on("error", err => resolve(err.code));
  });
  assert.match(String(refusal), /CERTIFICATE_REQUIRED|ECONNRESET/);
  const browser = await chromium.launch({ executablePath: process.env.CHROME, args: ["--no-sandbox"] });
  const ctx = await browser.newContext({
    proxy: { server: "http://127.0.0.1:19444" },
    clientCertificates: origins.map(origin => ({ origin, certPath: "client.pem", keyPath: "client.key" })),
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(30000);
  let sent = 0, received = 0, open = 0;
  page.on("websocket", ws => {
    assert.equal(new URL(ws.url()).searchParams.has("wsTicket"), false);
    open++;
    ws.on("framesent", () => sent++);
    ws.on("framereceived", () => received++);
    ws.on("close", () => open--);
  });
  // The first T3 environment matches. Only the tailnet identity is wrong.
  peer = replacement.node;
  assert.equal((await page.goto(old)).status(), 502);
  peer = route.node;
  await page.goto(root);
  assert.equal(await page.locator("a").getAttribute("href"), old + "/");
  await page.locator("a").click();
  await page.getByText("Pair with this environment", { exact: true }).waitFor();
  const authenticated = () => page.evaluate(async () => (await (await fetch("/api/auth/session")).json()).authenticated);
  assert.equal(await authenticated(), false);
  console.log("mTLS denial and unpaired T3 verified");
  const code = JSON.parse(execFileSync(process.env.T3, ["auth", "pairing", "create",
    "--base-dir", process.cwd() + "/one", "--json", "--ttl", "1m"], { stdio: ["ignore", "pipe", "ignore"] })).credential;
  await page.locator("input").first().fill(code);
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  for (let n = 0; n < 120 && !(sent && received && open); n++) await sleep(250);
  assert.ok(sent && received && open);
  assert.equal(await authenticated(), true);
  assert.ok((await ctx.cookies(old)).some(c => c.name.startsWith("__Host-t3_session_") && c.secure && c.httpOnly));
  console.log("paired T3 with bidirectional WebSocket verified");
  await publish([]);
  assert.equal(open, 0);
  assert.equal((await page.goto(old)).status(), 404);
  process.kill(-first.pid, "SIGKILL");
  await new Promise(resolve => first.once("exit", resolve));
  const listeners = execFileSync("ss", ["-Hltnp", "sport = :3773"], {encoding:"utf8"});
  for (const [,pid] of listeners.matchAll(/pid=(\d+)/g)) process.kill(Number(pid), "SIGKILL");
  await sleep(500);
  peer = replacement.node;
  await start(process.cwd() + "/two", replacement.environment);
  await publish([route]);
  assert.equal((await page.goto(old)).status(), 502);
  peer = route.node;
  assert.equal((await page.goto(old)).status(), 502);
  peer = replacement.node;
  await publish([replacement]);
  assert.equal((await page.goto(old)).status(), 404);
  await page.goto(root);
  assert.equal(await page.locator("a").getAttribute("href"), fresh + "/");
  await page.locator("a").click();
  await page.getByText("Pair with this environment", { exact: true }).waitFor();
  assert.equal(await authenticated(), false);
  assert.equal((await ctx.cookies(fresh)).length, 0);
  console.log("withdrawal, stale peer denial and clean replacement verified");
  assert.equal(destinations.size, 3);
  console.log("CONNECT verified for picker and both VM origins");
  await browser.close();
}
// Never print browser exceptions, request URLs, pairing codes or T3 stdout.
run().then(() => process.exit(0), e => {
  console.error("Browser test failed", e.name, e.stack?.match(/check.cjs:\d+/)?.[0]);
  process.exit(1);
});
