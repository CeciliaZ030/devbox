import { readFileSync } from "node:fs";
import type { Config } from "./core/config";
import { die } from "./core/errors";
import { capture } from "./core/proc";

export interface Device {
  id: string;
  name: string;
  /** Present with `fields=all`. */
  keyExpiryDisabled?: boolean;
  expires?: string;
  advertisedRoutes?: string[];
  enabledRoutes?: string[];
}

export interface Routes { advertisedRoutes: string[]; enabledRoutes: string[] }

export function devicesFor(devices: Device[], fqdn: string): Device[] {
  return devices.filter((device) => device.name.replace(/\.$/, "") === fqdn);
}

/** Quote a value for a curl config file. */
const curlString = (value: string): string => `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

/**
 * The tailnet's management API. A join key cannot delete devices or approve
 * routes; this token stays on the controller and never goes onto a box.
 * `hint` ends the message of a failed call.
 */
export async function tailnet(cfg: Config, hint = "retry devbox down after fixing API access"): Promise<{
  devices(fields?: "default" | "all"): Promise<Device[]>;
  remove(id: string): Promise<void>;
  routes(id: string): Promise<Routes>;
  setRoutes(id: string, routes: string[]): Promise<void>;
  disableKeyExpiry(id: string): Promise<void>;
}> {
  const file = cfg.get("DEVBOX_TS_API_TOKEN_FILE");
  const ref = cfg.get("DEVBOX_TS_API_TOKEN_REF") ?? "op://Employee/Tailscale API/credential";
  let token = file ? readFileSync(file, "utf8").trim() : "";
  if (!token) {
    const result = await capture(["op", "read", ref], { stderr: "ignore", env: { OP_SERVICE_ACCOUNT_TOKEN: undefined } });
    if (!result.ok || !result.stdout) die("this needs the Tailscale device-management API token: set DEVBOX_TS_API_TOKEN_REF or DEVBOX_TS_API_TOKEN_FILE on the controller");
    token = result.stdout;
  }
  const request = async (path: string, method = "GET", body?: unknown): Promise<string> => {
    // curl config on stdin keeps the token off argv and process listings.
    if (/[\r\n"\\]/.test(token)) die("invalid Tailscale API token");
    let config = `header = "Authorization: Bearer ${token}"\n`;
    if (body !== undefined) config += `header = "Content-Type: application/json"\ndata-binary = ${curlString(JSON.stringify(body))}\n`;
    const response = await capture(["curl", "--silent", "--show-error", "--max-time", "15", "--config", "-",
      "--request", method, "--write-out", "\n%{http_code}", `https://api.tailscale.com/api/v2/${path}`], {
      stdin: config, stderr: "ignore",
    });
    const split = response.stdout.lastIndexOf("\n");
    const status = Number(response.stdout.slice(split + 1));
    if (!response.ok || !(status >= 200 && status < 300 || method === "DELETE" && status === 404)) {
      die(`Tailscale ${method} failed (${status || "network error"}); ${hint}`);
    }
    return response.stdout.slice(0, split);
  };
  const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  return {
    async devices(fields = "default") {
      const data = JSON.parse(await request(`tailnet/-/devices?fields=${fields}`)) as { devices?: Device[] };
      if (!Array.isArray(data.devices) || data.devices.some((d) => typeof d.id !== "string" || typeof d.name !== "string")) die("unexpected Tailscale device response");
      return data.devices;
    },
    async remove(id) { await request(`device/${encodeURIComponent(id)}`, "DELETE"); },
    async routes(id) {
      const data = JSON.parse(await request(`device/${encodeURIComponent(id)}/routes`)) as Record<string, unknown>;
      return { advertisedRoutes: strings(data.advertisedRoutes), enabledRoutes: strings(data.enabledRoutes) };
    },
    async setRoutes(id, routes) { await request(`device/${encodeURIComponent(id)}/routes`, "POST", { routes }); },
    async disableKeyExpiry(id) { await request(`device/${encodeURIComponent(id)}/key`, "POST", { keyExpiryDisabled: true }); },
  };
}

export async function removeTailnetDevice(cfg: Config, name: string): Promise<void> {
  const api = await tailnet(cfg);
  const fqdn = `${name}.${cfg.tsDomain}`;
  for (const device of devicesFor(await api.devices(), fqdn)) await api.remove(device.id);
  if (devicesFor(await api.devices(), fqdn).length) die(`Tailscale still lists ${fqdn}; retry devbox down ${name}`);
}
