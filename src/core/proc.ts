import { constants as osConstants } from "node:os";
import { Exit } from "./errors";
import { complain } from "./out";

export type Sink = "inherit" | "pipe" | "ignore";

export interface RunOptions {
  /** Text or bytes to feed the command, a file to read from, or where stdin comes from. */
  stdin?: "inherit" | "ignore" | string | Uint8Array | { file: string };
  stdout?: Sink;
  stderr?: Sink;
  /** Merged over the current environment. `undefined` removes a variable. */
  env?: Record<string, string | undefined>;
  cwd?: string;
  /** Stop the command after this long. The result then has `timedOut`. */
  timeoutMs?: number;
}

export interface Result {
  code: number;
  ok: boolean;
  /** Captured output with trailing newlines removed, like `$(...)`. */
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

const live = new Set<{ kill(signal?: number | NodeJS.Signals): void }>();

/** Stop every command still running. Called when devbox itself is told to stop. */
export function killLive(signal: NodeJS.Signals): void {
  for (const child of live) {
    try {
      child.kill(signal);
    } catch {
      // already gone
    }
  }
}

export function childEnv(extra: Record<string, string | undefined> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries({ ...process.env, ...extra })) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/** The path of a command on PATH, or null. */
export function which(command: string): string | null {
  return Bun.which(command, { PATH: process.env.PATH ?? "" });
}

export const have = (command: string): boolean => which(command) !== null;

const chomp = (text: string): string => text.replace(/\n+$/, "");

/**
 * Run a command and report how it ended. Output goes to the terminal unless
 * a sink says otherwise. A failing command is a result, not an exception.
 */
export async function run(argv: string[], options: RunOptions = {}): Promise<Result> {
  const [command, ...args] = argv;
  if (command === undefined) throw new Error("run: empty command");
  const { stdin = "inherit", stdout = "inherit", stderr = "inherit" } = options;
  const resolved = command.includes("/") ? command : which(command);
  if (resolved === null) {
    if (stderr === "inherit") complain(`devbox: ${command}: command not found`);
    return { code: 127, ok: false, stdout: "", stderr: "", timedOut: false };
  }

  let input: "inherit" | "ignore" | Uint8Array | ReturnType<typeof Bun.file>;
  if (stdin === "inherit" || stdin === "ignore") input = stdin;
  else if (typeof stdin === "string") input = Buffer.from(stdin);
  else if (stdin instanceof Uint8Array) input = stdin;
  else input = Bun.file(stdin.file);

  let child: ReturnType<typeof Bun.spawn>;
  try {
    child = Bun.spawn([resolved, ...args], {
      stdin: input,
      stdout,
      stderr,
      env: childEnv(options.env),
      cwd: options.cwd,
      argv0: command,
    });
  } catch (error) {
    if (stderr === "inherit") complain(`devbox: ${command}: ${(error as Error).message}`);
    return { code: 126, ok: false, stdout: "", stderr: "", timedOut: false };
  }
  live.add(child);
  let timedOut = false;
  let killer: ReturnType<typeof setTimeout> | undefined;
  const timer =
    options.timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          child.kill("SIGTERM");
          killer = setTimeout(() => child.kill("SIGKILL"), 2000);
        }, options.timeoutMs);
  try {
    const read = (stream: unknown): Promise<string> =>
      stream instanceof ReadableStream ? new Response(stream).text() : Promise.resolve("");
    const output = Promise.all([read(child.stdout), read(child.stderr)]);
    const exited = await child.exited;
    // A helper the command left behind can hold its pipes open; after a
    // timeout the output no longer matters, so do not wait for them.
    const [out, err] = timedOut ? ["", ""] : await output;
    let code = exited;
    if (timedOut) code = 124;
    else if (child.signalCode) code = 128 + (osConstants.signals[child.signalCode as NodeJS.Signals] ?? 0);
    return { code, ok: code === 0, stdout: chomp(out), stderr: chomp(err), timedOut };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (killer !== undefined) clearTimeout(killer);
    live.delete(child);
  }
}

/** Run a command whose failure ends devbox with the same status. */
export async function must(argv: string[], options: RunOptions = {}): Promise<Result> {
  const result = await run(argv, options);
  if (!result.ok) throw new Exit(result.code);
  return result;
}

/** Run a command for its stdout. Its stderr still reaches the terminal. */
export function capture(argv: string[], options: RunOptions = {}): Promise<Result> {
  return run(argv, { stdout: "pipe", ...options });
}

/** Run a command for its stdout and say nothing about errors. */
export function probe(argv: string[], options: RunOptions = {}): Promise<Result> {
  return run(argv, { stdout: "pipe", stderr: "ignore", ...options });
}

/** Run a command only to learn whether it succeeds. */
export async function succeeds(argv: string[], options: RunOptions = {}): Promise<boolean> {
  return (await run(argv, { stdout: "ignore", stderr: "ignore", ...options })).ok;
}

/** A bash snippet, for the few steps that are a pipeline between other tools. */
export function bash(script: string, options: RunOptions = {}): Promise<Result> {
  return run(["bash", "-euo", "pipefail", "-c", script], options);
}

/** Quote one word for a POSIX shell. */
export function shq(word: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(word)) return word;
  return `'${word.replaceAll("'", `'\\''`)}'`;
}

/**
 * Wait between polls. DEVBOX_POLL_SCALE multiplies every wait; the test
 * suite sets it to 0 so polling loops run without delay.
 */
export async function pause(seconds: number): Promise<void> {
  const scale = Number(process.env.DEVBOX_POLL_SCALE ?? "1");
  const ms = seconds * 1000 * (Number.isFinite(scale) && scale >= 0 ? scale : 1);
  if (ms > 0) await Bun.sleep(ms);
}

/** Whole seconds, as `date +%s` counts them. */
export const now = (): number => Math.floor(Date.now() / 1000);
