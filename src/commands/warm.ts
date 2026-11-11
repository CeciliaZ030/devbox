import type { Config } from "../core/config";
import { die } from "../core/errors";
import { log, say } from "../core/out";
import { have, now, pause, probe } from "../core/proc";

// Vite bundles the Portal on the first browser request. On boat's lazily
// hydrated disk that takes minutes after every create or resume, and
// aomi-dev's health check only waits for the dev server to answer. warm
// loads the page in headless Chrome, which pulls the whole module graph,
// and repeats until one load finishes quickly.

const BROWSERS = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"];

function seconds(name: string, value: string): number {
  if (!/^\d+$/.test(value)) die(`${name} must be a whole number of seconds, not '${value}'`);
  return Number(value);
}

export async function warm(cfg: Config, args: string[]): Promise<void> {
  const budgetText = cfg.get("DEVBOX_WARM_BUDGET") ?? "900";
  const fastText = cfg.get("DEVBOX_WARM_FAST") ?? "5";
  let url = "";
  for (const arg of args) {
    if (arg === "-h" || arg === "--help") {
      say("usage: devbox warm [url]");
      say("default url: https://<tailscale name>:${DEVBOX_PORTAL_PORT:-3443}");
      say(`settings: DEVBOX_WARM_BUDGET (${budgetText}s total), DEVBOX_WARM_FAST (done under ${fastText}s), DEVBOX_WARM_BROWSER`);
      return;
    }
    if (arg.startsWith("-")) die(`unknown warm option: ${arg}`);
    url = arg;
  }
  const budget = seconds("DEVBOX_WARM_BUDGET", budgetText);
  const fast = seconds("DEVBOX_WARM_FAST", fastText);
  if (url === "") {
    const name = await tailscaleName();
    if (name === "") die("pass the Portal URL; tailscale reports no name for this host");
    url = `https://${name}:${cfg.portalPort}`;
  }
  const browser = cfg.get("DEVBOX_WARM_BROWSER") ?? BROWSERS.find(have);
  if (browser === undefined) die("no Chrome or Chromium on PATH; set DEVBOX_WARM_BROWSER");

  log(`warming ${url} with ${browser} (done under ${fast}s, budget ${budget}s)`);
  const start = now();
  for (let pass = 1; ; pass++) {
    const began = now();
    const left = budget - (began - start);
    if (left <= 0) die(`Portal still slow after ${budget}s; check the frontend log`);
    // Chrome dumps a DOM for an error page too, and the Portal's dev server
    // answers 503 while its SSR environment reloads. A pass needs a 2xx
    // status and a page that carries a script, which an error page lacks.
    const head = await probe(["curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", String(left), url]);
    const status = head.ok && head.stdout !== "" ? head.stdout : "000";
    let took: number;
    if (/^2..$/.test(status)) {
      const page = await probe([browser, "--headless=new", "--disable-gpu", "--no-first-run", "--dump-dom", url], {
        timeoutMs: left * 1000,
      });
      took = now() - began;
      if (page.ok && page.stdout.includes("<script")) {
        say(`  pass ${pass}: loaded in ${took}s`);
        if (took <= fast) {
          log(`warm: ${url} loads in ${took}s`);
          return;
        }
        continue;
      }
      say(`  pass ${pass}: no app page after ${took}s`);
    } else {
      took = now() - began;
      say(`  pass ${pass}: status ${status} after ${took}s`);
    }
    if (took < 5) await pause(5);
  }
}

/** This host's tailnet DNS name, or empty. */
export async function tailscaleName(): Promise<string> {
  const status = await probe(["tailscale", "status", "--json"]);
  try {
    const name = (JSON.parse(status.stdout) as { Self?: { DNSName?: unknown } }).Self?.DNSName;
    return typeof name === "string" ? name.replace(/\.$/, "") : "";
  } catch {
    return "";
  }
}
