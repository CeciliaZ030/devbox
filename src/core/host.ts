import { isatty } from "node:tty";
import { capture, probe } from "./proc";

// These ask the same tools a shell would, so a host can be described to
// devbox the same way it is described to every other script on it.

let system: string | undefined;
/** `Linux` or `Darwin`. */
export async function osName(): Promise<string> {
  system ??= (await capture(["uname", "-s"])).stdout;
  return system;
}

let user: string | undefined;
export async function userName(): Promise<string> {
  user ??= (await capture(["id", "-un"])).stdout;
  return user;
}

export async function userId(): Promise<string> {
  return (await capture(["id", "-u"])).stdout;
}

export async function shortHostName(): Promise<string> {
  const short = await probe(["hostname", "-s"]);
  return short.ok ? short.stdout : (await capture(["hostname"])).stdout;
}

/** Whether a person is typing into stdin. */
export const interactive = (): boolean => isatty(0);

/** One line from stdin, without its newline. Empty at end of input. */
export async function readLine(): Promise<string> {
  for await (const line of console) return line;
  return "";
}

/** Put directories at the front of PATH for this process and what it runs. */
export function prependPath(...dirs: string[]): void {
  process.env.PATH = [...dirs, process.env.PATH ?? ""].join(":");
}
