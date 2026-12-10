import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { Config } from "./config";
import { die } from "./errors";

/**
 * Change T3's settings file, keeping every other setting. T3 reads it when
 * it starts, so change it before starting or restarting T3.
 */
export function editT3Settings(cfg: Config, change: (settings: Record<string, unknown>) => void): void {
  const dir = `${cfg.t3Home}/userdata`;
  const path = `${dir}/settings.json`;
  const settings: unknown = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) die("T3 settings must be a JSON object");
  const before = JSON.stringify(settings);
  change(settings as Record<string, unknown>);
  if (JSON.stringify(settings) === before) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}
