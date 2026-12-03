import { boat, listBoxes } from "../boat";
import { die } from "../core/errors";
import { say } from "../core/out";

const row = (name: string, id: string, state: string, type: string, hours: string, cost: string): string =>
  `${name.padEnd(24)} ${id.padEnd(13)} ${state.padEnd(9)} ${type.padEnd(8)} ${hours.padStart(7)} ${cost.padStart(7)}`;

/** Every box: state, size, hours and cost. */
export async function list(): Promise<void> {
  const boxes = (await listBoxes()) ?? die("boat list failed; run boat login");
  say(row("NAME", "ID", "STATE", "TYPE", "HOURS", "COST"));
  for (const box of boxes) {
    if (box.id === "") continue;
    const usage = (await boat(["usage", box.id])).data ?? {};
    const seconds = Number(usage.seconds ?? 0) || 0;
    const dollars = Number(usage.dollars ?? 0) || 0;
    say(row(box.name, box.id, box.state, box.type, (seconds / 3600).toFixed(1), dollars.toFixed(2)));
  }
}
