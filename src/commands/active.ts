import check from "../assets/check-active.py" with { type: "text" };
import type { Config } from "../core/config";
import { must } from "../core/proc";

export async function checkActive(cfg: Config): Promise<void> {
  await must(["python3", "-", cfg.t3Home], { stdin: check });
}
