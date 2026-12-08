import { die } from "./core/errors";
import { complain, log } from "./core/out";
import { now, pause, run } from "./core/proc";

// Everything devbox asks of the boat CLI. boat's JSON has changed shape
// between releases (a field sits under `.sandbox` or at the top level), so
// each reader accepts both.

type Json = Record<string, unknown>;

interface BoatReply {
  ok: boolean;
  code: number;
  /** Parsed stdout, or undefined when boat printed something else. */
  data: Json | undefined;
  /** Everything boat printed, for an error message. */
  text: string;
}

export interface Sandbox {
  id: string;
  name: string;
  state: string;
  type: string;
}

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

/** A reader for box fields: each one from `.sandbox` when it is there, else from the top level. */
function sandboxOf(data: Json | undefined): Json {
  if (data === undefined) return {};
  if (!isObject(data.sandbox)) return data;
  const nested = data.sandbox;
  return new Proxy(nested, { get: (_, key: string) => nested[key] ?? data[key] });
}

/** `boat --json --no-update <args>`. */
export async function boat(args: string[], options: { stdin?: string } = {}): Promise<BoatReply> {
  const result = await run(["boat", "--json", "--no-update", ...args], {
    stdout: "pipe",
    stderr: "pipe",
    stdin: options.stdin ?? "inherit",
  });
  let data: Json | undefined;
  try {
    const parsed: unknown = JSON.parse(result.stdout);
    if (isObject(parsed)) data = parsed;
  } catch {
    // not JSON; `text` carries it
  }
  return { ok: result.ok, code: result.code, data, text: [result.stdout, result.stderr].filter(Boolean).join("\n") };
}

/** Boat limits a child key to the remaining lifetime of the signing key. */
export async function createBoatKey(args: string[]): Promise<BoatReply> {
  const result = await boat(args);
  const error = result.data?.error;
  if (result.ok || typeof error !== "string") return result;
  const suggested = error.match(/Pass --ttl ([1-9][0-9]*[dhms]) or less/);
  const ttl = args.indexOf("--ttl");
  if (!suggested || ttl === -1) return result;
  const retry = [...args];
  retry[ttl + 1] = suggested[1]!;
  return boat(retry);
}

/** What went wrong, in boat's words. */
export function boatError(reply: BoatReply): string {
  return text(reply.data?.error) ?? reply.text;
}

/** Every box, stopped ones included. Undefined when boat cannot list. */
export async function listBoxes(): Promise<Sandbox[] | undefined> {
  const reply = await boat(["list", "--all"]);
  const boxes = reply.data?.sandboxes;
  if (!Array.isArray(boxes)) return undefined;
  return boxes.filter(isObject).map((box) => ({
    id: text(box.id) ?? "",
    name: text(box.name) ?? "",
    state: text(box.state) ?? "",
    type: text(box.type) ?? "",
  }));
}

export async function boxIdByName(name: string): Promise<string | undefined> {
  return (await listBoxes())?.find((box) => box.name === name)?.id || undefined;
}

interface BoxInfo {
  reply: BoatReply;
  state: string;
  hydrated: boolean;
  /** "phase (percent%)" while the disk is still loading. */
  hydration: string;
  setupStatus: string;
  setupError: string | undefined;
}

export async function boxInfo(id: string): Promise<BoxInfo> {
  const reply = await boat(["info", id]);
  const box = sandboxOf(reply.data);
  const hydration = isObject(box.hydration) ? box.hydration : {};
  return {
    reply,
    state: text(box.state) ?? "unknown",
    hydrated: box.hydrated === true,
    hydration: `${text(hydration.phase) ?? "pending"} (${typeof hydration.percent === "number" ? hydration.percent : 0}%)`,
    setupStatus: text(box.setupStatus) ?? "pending",
    setupError: text(box.setupError),
  };
}

/** The id boat gave a box it just created. */
export function createdId(reply: BoatReply): string | undefined {
  const box = sandboxOf(reply.data);
  return text(box.id) ?? text(reply.data?.sandboxId) ?? /bx_[a-z0-9]+/.exec(reply.text)?.[0];
}

/**
 * Boat can report a cloned box ready while its disk is still hydrating.
 * Expensive work is gated from the controller; the credential-free child
 * cannot inspect the fleet API itself.
 */
export async function waitHydrated(id: string, budget = 1800): Promise<void> {
  const start = now();
  let previous = "";
  for (;;) {
    const info = await boxInfo(id);
    if (!info.reply.ok) die(`cannot inspect hydration on ${id}`);
    if (["failed", "error", "stopped", "stopping", "deleted"].includes(info.state)) {
      die(`hydration on ${id} stopped in state ${info.state}`);
    }
    if (info.hydrated) return;
    if (/^(failed|error)/.test(info.hydration)) die(`hydration failed on ${id}: ${info.hydration}`);
    if (info.hydration !== previous) {
      log(`${id} hydration: ${info.hydration}`);
      previous = info.hydration;
    }
    if (now() - start >= budget) die(`hydration on ${id} did not finish within ${budget}s`);
    await pause(10);
  }
}

export async function waitStopped(id: string, budget = 900): Promise<void> {
  const start = now();
  for (;;) {
    const info = await boxInfo(id);
    if (!info.reply.ok) die(`cannot inspect stop state on ${id}`);
    if (info.state === "stopped") return;
    if (["failed", "error", "deleted"].includes(info.state)) die(`stop on ${id} ended in state ${info.state}`);
    if (now() - start >= budget) die(`${id} still ${info.state} after ${budget}s waiting for stop`);
    await pause(10);
  }
}

/** boat runs --setup-file in the background. False when the setup failed. */
export async function waitSetup(id: string, budget = 3600): Promise<boolean> {
  const start = now();
  for (;;) {
    const info = await boxInfo(id);
    if (["completed", "succeeded", "done", "ok"].includes(info.setupStatus)) return true;
    if (["failed", "error"].includes(info.setupStatus)) {
      if (info.setupError !== undefined) complain(info.setupError);
      return false;
    }
    if (now() - start >= budget) die(`setup on ${id} still ${info.setupStatus} after ${budget}s`);
    await pause(15);
  }
}
