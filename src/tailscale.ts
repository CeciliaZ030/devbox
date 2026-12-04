import { readFileSync } from "node:fs";
import type { Config } from "./core/config";
import { die } from "./core/errors";
import { capture } from "./core/proc";

interface Device { id: string; name: string }

export function devicesFor(devices: Device[], fqdn: string): Device[] {
  return devices.filter((device) => device.name.replace(/\.$/, "") === fqdn);
}

/** A join key cannot delete devices. Keep this management token on the controller. */
export async function tailnet(cfg: Config): Promise<{
  devices(): Promise<Device[]>;
  remove(id: string): Promise<void>;
}> {
  const file = cfg.get("DEVBOX_TS_API_TOKEN_FILE");
  const ref = cfg.get("DEVBOX_TS_API_TOKEN_REF") ?? "op://Employee/Tailscale API/credential";
  let token = file ? readFileSync(file, "utf8").trim() : "";
  if (!token) {
    const result = await capture(["op", "read", ref], { stderr: "pipe", env: { OP_SERVICE_ACCOUNT_TOKEN: undefined } });
    if (!result.ok || !result.stdout) die(`Tailscale cleanup could not read ${ref} (${result.stderr.trim() || "empty"}); sign in to op or set DEVBOX_TS_API_TOKEN_REF or DEVBOX_TS_API_TOKEN_FILE`);
    token = result.stdout;
  }
  const request = async (path: string, method = "GET"): Promise<string> => {
    // curl config on stdin keeps the token off argv and process listings.
    if (/[\r\n"\\]/.test(token)) die("invalid Tailscale API token");
    const response = await capture(["curl", "--silent", "--show-error", "--max-time", "15", "--config", "-",
      "--request", method, "--write-out", "\n%{http_code}", `https://api.tailscale.com/api/v2/${path}`], {
      stdin: `header = "Authorization: Bearer ${token}"\n`, stderr: "ignore",
    });
    const split = response.stdout.lastIndexOf("\n");
    const status = Number(response.stdout.slice(split + 1));
    if (!response.ok || !(status >= 200 && status < 300 || method === "DELETE" && status === 404)) {
      die(`Tailscale ${method} failed (${status || "network error"}); retry devbox down after fixing API access`);
    }
    return response.stdout.slice(0, split);
  };
  return {
    async devices() {
      const data = JSON.parse(await request("tailnet/-/devices?fields=default")) as { devices?: Device[] };
      if (!Array.isArray(data.devices) || data.devices.some((d) => typeof d.id !== "string" || typeof d.name !== "string")) die("unexpected Tailscale device response");
      return data.devices;
    },
    async remove(id) { await request(`device/${encodeURIComponent(id)}`, "DELETE"); },
  };
}

export async function removeTailnetDevice(cfg: Config, name: string): Promise<void> {
  const api = await tailnet(cfg);
  const fqdn = `${name}.${cfg.tsDomain}`;
  for (const device of devicesFor(await api.devices(), fqdn)) await api.remove(device.id);
  if (devicesFor(await api.devices(), fqdn).length) die(`Tailscale still lists ${fqdn}; retry devbox down ${name}`);
}
