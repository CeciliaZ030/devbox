import { createHmac } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import * as net from "node:net";
import * as tls from "node:tls";
import type { Config } from "../core/config";
import { readEnvFile } from "../core/envfile";
import { die, Fail } from "../core/errors";
import { interactive, shortHostName } from "../core/host";
import { log, say } from "../core/out";
import { have } from "../core/proc";
import { opWithToken } from "./op";

export const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_RESEND_URL = "https://api.resend.com";
const DEFAULT_OP_ITEM = "Devbox Notify";
export const DEFAULT_SIGNATURE_HEADER = "X-T3Link-Signature";

const USAGE = `usage: devbox notify [--subject <text>] [--body <text> | stdin] [--to <addr>] [--dry-run]
       devbox notify "<subject>" ["<body>"]
       devbox notify --from <id> --summary <text> [--next <text>] [--needs-cecilia] [--commit <sha>]

Options:
  -s, --subject <text>      Notification subject
  -b, --body <text>         Notification body (reads stdin when omitted and piped)
      --to <addr>           Override recipient email address (DEVBOX_NOTIFY_TO)
      --from <text>         Structured sender identifier (webhook)
      --summary <text>      Structured summary (webhook)
      --next <text>         Structured next step (webhook)
      --needs-cecilia       Flag that Cecilia's attention is needed (webhook)
      --commit <sha>        Associated git commit SHA (webhook)
  -n, --dry-run             Print resolved transport and payload without sending
  -h, --help                Show this help message`;

export interface NotifyDeps {
  host?: string;
  now?: () => Date;
  readStdin?: () => Promise<string>;
  timeoutMs?: number;
}

interface ParsedArgs {
  subject?: string;
  body?: string;
  to?: string;
  from?: string;
  summary?: string;
  next?: string;
  needsCecilia?: boolean;
  commit?: string;
  dryRun: boolean;
  help: boolean;
}

interface NotifyPayload {
  subject: string;
  body: string;
  fromHost: string;
  sentAt: string;
  sentAtUnix: number;
  to?: string;
  from?: string;
  summary?: string;
  next?: string;
  needsCecilia?: boolean;
  commit?: string;
}

type Transport =
  | {
      kind: "webhook";
      url: string;
      token?: string;
      hmacSecret?: string;
      signatureHeader: string;
    }
  | { kind: "resend"; apiKey: string; baseUrl: string; from: string; to: string }
  | { kind: "smtp"; host: string; port: number; user?: string; pass?: string; from: string; to: string };

const OP_FIELD_MAP: Record<string, string> = {
  devbox_notify_webhook_url: "DEVBOX_NOTIFY_WEBHOOK_URL",
  webhook_url: "DEVBOX_NOTIFY_WEBHOOK_URL",
  devbox_notify_webhook_token: "DEVBOX_NOTIFY_WEBHOOK_TOKEN",
  webhook_token: "DEVBOX_NOTIFY_WEBHOOK_TOKEN",
  devbox_notify_webhook_secret: "DEVBOX_NOTIFY_WEBHOOK_SECRET",
  webhook_secret: "DEVBOX_NOTIFY_WEBHOOK_SECRET",
  devbox_notify_webhook_secret_file: "DEVBOX_NOTIFY_WEBHOOK_SECRET_FILE",
  webhook_secret_file: "DEVBOX_NOTIFY_WEBHOOK_SECRET_FILE",
  devbox_notify_webhook_signature_header: "DEVBOX_NOTIFY_WEBHOOK_SIGNATURE_HEADER",
  webhook_signature_header: "DEVBOX_NOTIFY_WEBHOOK_SIGNATURE_HEADER",
  devbox_notify_resend_key: "DEVBOX_NOTIFY_RESEND_KEY",
  resend_key: "DEVBOX_NOTIFY_RESEND_KEY",
  resend_api_key: "DEVBOX_NOTIFY_RESEND_KEY",
  devbox_notify_resend_url: "DEVBOX_NOTIFY_RESEND_URL",
  resend_url: "DEVBOX_NOTIFY_RESEND_URL",
  devbox_notify_smtp_host: "DEVBOX_NOTIFY_SMTP_HOST",
  smtp_host: "DEVBOX_NOTIFY_SMTP_HOST",
  devbox_notify_smtp_port: "DEVBOX_NOTIFY_SMTP_PORT",
  smtp_port: "DEVBOX_NOTIFY_SMTP_PORT",
  devbox_notify_smtp_user: "DEVBOX_NOTIFY_SMTP_USER",
  smtp_user: "DEVBOX_NOTIFY_SMTP_USER",
  devbox_notify_smtp_pass: "DEVBOX_NOTIFY_SMTP_PASS",
  smtp_pass: "DEVBOX_NOTIFY_SMTP_PASS",
  smtp_password: "DEVBOX_NOTIFY_SMTP_PASS",
  devbox_notify_from: "DEVBOX_NOTIFY_FROM",
  from: "DEVBOX_NOTIFY_FROM",
  devbox_notify_to: "DEVBOX_NOTIFY_TO",
  to: "DEVBOX_NOTIFY_TO",
  devbox_notify_transport: "DEVBOX_NOTIFY_TRANSPORT",
  transport: "DEVBOX_NOTIFY_TRANSPORT",
};

function parseArgs(args: string[]): ParsedArgs {
  const result: ParsedArgs = { dryRun: false, help: false };
  const positional: string[] = [];
  let stopOptions = false;

  const takeValue = (flag: string, inline: string | undefined, index: number): [string, number] => {
    if (inline !== undefined) return [inline, index];
    const next = args[index + 1];
    if (next === undefined) die(`missing value for ${flag}`);
    return [next, index + 1];
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!stopOptions && arg === "--") {
      stopOptions = true;
      continue;
    }
    if (!stopOptions && arg.startsWith("-") && arg !== "-") {
      if (arg === "-h" || arg === "--help") {
        result.help = true;
        return result;
      }
      if (arg === "-n" || arg === "--dry-run") {
        result.dryRun = true;
        continue;
      }
      const eq = arg.indexOf("=");
      const flag = eq >= 0 ? arg.slice(0, eq) : arg;
      const inline = eq >= 0 ? arg.slice(eq + 1) : undefined;
      if (flag === "-s" || flag === "--subject") {
        [result.subject, i] = takeValue(flag, inline, i);
      } else if (flag === "-b" || flag === "--body") {
        [result.body, i] = takeValue(flag, inline, i);
      } else if (flag === "--to") {
        [result.to, i] = takeValue(flag, inline, i);
      } else if (flag === "--from") {
        [result.from, i] = takeValue(flag, inline, i);
      } else if (flag === "--summary") {
        [result.summary, i] = takeValue(flag, inline, i);
      } else if (flag === "--next") {
        [result.next, i] = takeValue(flag, inline, i);
      } else if (flag === "--commit") {
        [result.commit, i] = takeValue(flag, inline, i);
      } else if (flag === "--needs-cecilia") {
        if (inline === undefined) result.needsCecilia = true;
        else if (inline === "true" || inline === "1") result.needsCecilia = true;
        else if (inline === "false" || inline === "0") result.needsCecilia = false;
        else die(`invalid boolean value for --needs-cecilia: ${inline}`);
      } else {
        die(`unknown notify option: ${arg}`);
      }
      continue;
    }
    positional.push(arg);
  }

  let pos = 0;
  if (result.subject === undefined && pos < positional.length) {
    result.subject = positional[pos++];
  }
  if (result.body === undefined && pos < positional.length) {
    result.body = positional[pos++];
  }
  if (pos < positional.length) {
    die(`unexpected extra argument: ${positional[pos]}`);
  }
  return result;
}

export function redactUrl(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.username || url.password) {
      url.username = "***";
      url.password = "***";
    }
    const base = `${url.protocol}//${url.username ? "***:***@" : ""}${url.host}${url.pathname}`;
    return url.search ? `${base}?[redacted]` : base;
  } catch {
    return "<invalid-url>";
  }
}

export function signWebhookPayload(secret: string, timestampSeconds: number, rawBody: string): string {
  const digest = createHmac("sha256", secret).update(`${timestampSeconds}.${rawBody}`).digest("hex");
  return `t=${timestampSeconds},v1=${digest}`;
}

function sanitizeMessage(message: string, secrets: string[]): string {
  let clean = message;
  for (const secret of secrets) {
    if (secret) clean = clean.split(secret).join("[REDACTED]");
  }
  return clean;
}

function collectSecrets(transport: Transport): string[] {
  if (transport.kind === "webhook") {
    const out: string[] = [];
    if (transport.token) out.push(transport.token);
    if (transport.hmacSecret) out.push(transport.hmacSecret);
    return out;
  }
  if (transport.kind === "resend") return [transport.apiKey];
  return transport.pass ? [transport.pass] : [];
}

function formatError(error: unknown, secrets: string[], timeoutMs: number): string {
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
    return `request timed out after ${timeoutMs}ms`;
  }
  const raw = error instanceof Error ? error.message : String(error);
  return sanitizeMessage(raw, secrets);
}

function normalizeOpLabel(label: string): string {
  return label.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

function expandHome(path: string, home: string): string {
  if (path === "~") return home;
  if (path.startsWith("~/")) return `${home}${path.slice(1)}`;
  return path;
}

function loadWebhookHmacSecret(
  get: (name: string) => string | undefined,
  home: string,
): { secret?: string; error?: string } {
  const secretFile = get("DEVBOX_NOTIFY_WEBHOOK_SECRET_FILE");
  if (secretFile) {
    const resolvedPath = expandHome(secretFile, home);
    if (!existsSync(resolvedPath)) {
      return { error: `webhook secret file not found: ${resolvedPath}` };
    }
    const secret = readFileSync(resolvedPath, "utf8").replace(/[\r\n]+$/, "");
    if (!secret) {
      return { error: `webhook secret file is empty: ${resolvedPath}` };
    }
    return { secret };
  }
  const inline = get("DEVBOX_NOTIFY_WEBHOOK_SECRET")?.replace(/[\r\n]+$/, "");
  return inline ? { secret: inline } : {};
}

async function readOpNotifySettings(cfg: Config, itemName: string, timeoutMs: number): Promise<Record<string, string>> {
  if (!existsSync(cfg.opTokenFile) || !have("op")) return {};
  const res = await opWithToken(
    cfg,
    ["item", "get", itemName, "--vault", cfg.opVault, "--format", "json"],
    { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeoutMs },
  );
  if (!res.ok || !res.stdout) return {};
  try {
    const parsed = JSON.parse(res.stdout) as { fields?: Array<{ label?: string; id?: string; value?: string }> };
    const values: Record<string, string> = {};
    for (const field of parsed.fields ?? []) {
      if (!field.value) continue;
      const key = OP_FIELD_MAP[normalizeOpLabel(field.label ?? "")] ?? OP_FIELD_MAP[normalizeOpLabel(field.id ?? "")];
      if (key && !(key in values)) values[key] = field.value;
    }
    return values;
  } catch {
    return {};
  }
}

function resolveTransport(
  get: (name: string) => string | undefined,
  home: string,
  toOverride: string | undefined,
): { transport?: Transport; partialError?: string } {
  const preferred = get("DEVBOX_NOTIFY_TRANSPORT")?.toLowerCase();

  const tryWebhook = (): { transport?: Transport; partialError?: string } => {
    const url = get("DEVBOX_NOTIFY_WEBHOOK_URL");
    if (!url) return {};
    const { secret: hmacSecret, error: secretError } = loadWebhookHmacSecret(get, home);
    if (secretError) return { partialError: secretError };
    const signatureHeader = get("DEVBOX_NOTIFY_WEBHOOK_SIGNATURE_HEADER") ?? DEFAULT_SIGNATURE_HEADER;
    return {
      transport: {
        kind: "webhook",
        url,
        token: get("DEVBOX_NOTIFY_WEBHOOK_TOKEN"),
        hmacSecret,
        signatureHeader,
      },
    };
  };

  const tryResend = (): { transport?: Transport; partialError?: string } => {
    const apiKey = get("DEVBOX_NOTIFY_RESEND_KEY");
    if (!apiKey) return {};
    const from = get("DEVBOX_NOTIFY_FROM");
    const to = toOverride ?? get("DEVBOX_NOTIFY_TO");
    const missing: string[] = [];
    if (!from) missing.push("DEVBOX_NOTIFY_FROM");
    if (!to) missing.push("DEVBOX_NOTIFY_TO (or --to)");
    if (missing.length > 0) {
      return { partialError: `Resend transport is missing: ${missing.join(", ")}` };
    }
    const baseUrl = (get("DEVBOX_NOTIFY_RESEND_URL") ?? DEFAULT_RESEND_URL).replace(/\/+$/, "");
    return { transport: { kind: "resend", apiKey, baseUrl, from: from!, to: to! } };
  };

  const trySmtp = (): { transport?: Transport; partialError?: string } => {
    const host = get("DEVBOX_NOTIFY_SMTP_HOST");
    if (!host) return {};
    const from = get("DEVBOX_NOTIFY_FROM");
    const to = toOverride ?? get("DEVBOX_NOTIFY_TO");
    const missing: string[] = [];
    if (!from) missing.push("DEVBOX_NOTIFY_FROM");
    if (!to) missing.push("DEVBOX_NOTIFY_TO (or --to)");
    if (missing.length > 0) {
      return { partialError: `SMTP transport is missing: ${missing.join(", ")}` };
    }
    const rawPort = get("DEVBOX_NOTIFY_SMTP_PORT") ?? "465";
    const port = Number.parseInt(rawPort, 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { partialError: `invalid DEVBOX_NOTIFY_SMTP_PORT: ${rawPort}` };
    }
    return {
      transport: {
        kind: "smtp",
        host,
        port,
        user: get("DEVBOX_NOTIFY_SMTP_USER"),
        pass: get("DEVBOX_NOTIFY_SMTP_PASS"),
        from: from!,
        to: to!,
      },
    };
  };

  if (preferred) {
    if (preferred === "webhook") {
      const w = tryWebhook();
      return w.transport || w.partialError ? w : { partialError: "DEVBOX_NOTIFY_TRANSPORT=webhook requires DEVBOX_NOTIFY_WEBHOOK_URL" };
    }
    if (preferred === "resend") {
      const r = tryResend();
      return r.transport || r.partialError ? r : { partialError: "DEVBOX_NOTIFY_TRANSPORT=resend requires DEVBOX_NOTIFY_RESEND_KEY, DEVBOX_NOTIFY_FROM, and DEVBOX_NOTIFY_TO" };
    }
    if (preferred === "smtp") {
      const s = trySmtp();
      return s.transport || s.partialError ? s : { partialError: "DEVBOX_NOTIFY_TRANSPORT=smtp requires DEVBOX_NOTIFY_SMTP_HOST, DEVBOX_NOTIFY_FROM, and DEVBOX_NOTIFY_TO" };
    }
    return { partialError: `unknown DEVBOX_NOTIFY_TRANSPORT: ${preferred} (expected webhook, resend, or smtp)` };
  }

  const webhook = tryWebhook();
  if (webhook.transport || webhook.partialError) return webhook;
  const resend = tryResend();
  if (resend.transport || resend.partialError) return resend;
  const smtp = trySmtp();
  if (smtp.transport || smtp.partialError) return smtp;
  return {};
}

function unconfiguredMessage(cfg: Config, notifyEnvFile: string, opItem: string): string {
  return [
    "notification transport is not configured.",
    `Set environment variables, add them to ${notifyEnvFile}, or store them in 1Password at op://${cfg.opVault}/${opItem}:`,
    "  Webhook: DEVBOX_NOTIFY_WEBHOOK_URL [DEVBOX_NOTIFY_WEBHOOK_TOKEN] [DEVBOX_NOTIFY_WEBHOOK_SECRET_FILE] [DEVBOX_NOTIFY_WEBHOOK_SIGNATURE_HEADER]",
    "  Resend:  DEVBOX_NOTIFY_RESEND_KEY, DEVBOX_NOTIFY_FROM, DEVBOX_NOTIFY_TO",
    "  SMTP:    DEVBOX_NOTIFY_SMTP_HOST, [DEVBOX_NOTIFY_SMTP_PORT], [DEVBOX_NOTIFY_SMTP_USER], [DEVBOX_NOTIFY_SMTP_PASS], DEVBOX_NOTIFY_FROM, DEVBOX_NOTIFY_TO",
  ].join("\n");
}

function formatBodyWithMetadata(rawBody: string, fromHost: string, sentAt: string): string {
  const header = `[host: ${fromHost} | time: ${sentAt}]`;
  const trimmed = rawBody.trimEnd();
  return trimmed ? `${header}\n\n${trimmed}` : header;
}

function buildWebhookBody(payload: NotifyPayload): Record<string, unknown> {
  return {
    subject: payload.subject,
    body: payload.body,
    fromHost: payload.fromHost,
    sentAt: payload.sentAt,
    ...(payload.to !== undefined ? { to: payload.to } : {}),
    ...(payload.from !== undefined ? { from: payload.from } : {}),
    ...(payload.summary !== undefined ? { summary: payload.summary } : {}),
    ...(payload.next !== undefined ? { next: payload.next } : {}),
    ...(payload.needsCecilia !== undefined ? { needs_cecilia: payload.needsCecilia } : {}),
    ...(payload.commit !== undefined ? { commit: payload.commit } : {}),
  };
}

async function sendWebhook(transport: Extract<Transport, { kind: "webhook" }>, payload: NotifyPayload, timeoutMs: number): Promise<void> {
  const rawBody = JSON.stringify(buildWebhookBody(payload));
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (transport.token) headers.Authorization = `Bearer ${transport.token}`;
  if (transport.hmacSecret) {
    headers[transport.signatureHeader] = signWebhookPayload(transport.hmacSecret, payload.sentAtUnix, rawBody);
  }
  const secrets = collectSecrets(transport);
  let res: Response;
  try {
    res = await fetch(transport.url, {
      method: "POST",
      headers,
      body: rawBody,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new Fail(`webhook request failed (${redactUrl(transport.url)}): ${formatError(error, secrets, timeoutMs)}`);
  }
  if (!res.ok) {
    throw new Fail(`webhook returned HTTP ${res.status} (${redactUrl(transport.url)})`);
  }
}

async function sendResend(transport: Extract<Transport, { kind: "resend" }>, payload: NotifyPayload, timeoutMs: number): Promise<void> {
  const endpoint = `${transport.baseUrl}/emails`;
  const secrets = collectSecrets(transport);
  let res: Response;
  try {
    res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${transport.apiKey}`,
      },
      body: JSON.stringify({
        from: transport.from,
        to: [transport.to],
        subject: payload.subject,
        text: payload.body,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new Fail(`Resend request failed (${redactUrl(endpoint)}): ${formatError(error, secrets, timeoutMs)}`);
  }
  if (!res.ok) {
    throw new Fail(`Resend API returned HTTP ${res.status} (${redactUrl(endpoint)})`);
  }
}

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

async function sendSmtp(transport: Extract<Transport, { kind: "smtp" }>, payload: NotifyPayload, timeoutMs: number): Promise<void> {
  const secrets = collectSecrets(transport);
  const useStartTls = transport.port === 587;

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let socket: net.Socket | tls.TLSSocket;
    const deadline = setTimeout(() => {
      finish(new Fail(`SMTP request timed out after ${timeoutMs}ms (${transport.host}:${transport.port})`));
    }, timeoutMs);

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      try { socket?.destroy(); } catch {}
      if (err) reject(err);
      else resolve();
    };

    let buffer = "";
    let waitResolve: ((reply: { code: number; lines: string[] }) => void) | null = null;
    let waitReject: ((err: Error) => void) | null = null;

    const attachSocket = (sock: net.Socket | tls.TLSSocket) => {
      socket = sock;
      socket.setTimeout(timeoutMs, () => {
        const err = new Fail(`SMTP socket timed out after ${timeoutMs}ms`);
        waitReject?.(err);
        finish(err);
      });
      socket.on("error", (err) => {
        const wrapped = new Fail(`SMTP error (${transport.host}:${transport.port}): ${formatError(err, secrets, timeoutMs)}`);
        waitReject?.(wrapped);
        finish(wrapped);
      });
      socket.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        drainBuffer();
      });
    };

    const drainBuffer = () => {
      if (!waitResolve) return;
      const lines = buffer.split("\r\n");
      const complete: string[] = [];
      for (let i = 0; i < lines.length - 1; i++) {
        const line = lines[i]!;
        complete.push(line);
        if (/^\d{3} /.test(line)) {
          buffer = lines.slice(i + 1).join("\r\n");
          const code = Number.parseInt(line.slice(0, 3), 10);
          const fn = waitResolve;
          waitResolve = null;
          waitReject = null;
          fn({ code, lines: complete });
          return;
        }
      }
    };

    const readReply = (): Promise<{ code: number; lines: string[] }> =>
      new Promise((res, rej) => {
        waitResolve = res;
        waitReject = rej;
        drainBuffer();
      });

    const command = async (line: string, expectedCodes: number[], label: string): Promise<void> => {
      socket.write(`${line}\r\n`);
      const reply = await readReply();
      if (!expectedCodes.includes(reply.code)) {
        throw new Fail(`SMTP ${label} rejected with status ${reply.code}`);
      }
    };

    const runSession = async () => {
      const greeting = await readReply();
      if (greeting.code !== 220) throw new Fail(`SMTP greeting rejected with status ${greeting.code}`);

      const ehloHost = sanitizeHeaderValue(payload.fromHost) || "localhost";
      await command(`EHLO ${ehloHost}`, [250], "EHLO");

      if (useStartTls) {
        await command("STARTTLS", [220], "STARTTLS");
        socket.removeAllListeners("data");
        socket.removeAllListeners("error");
        socket.removeAllListeners("timeout");
        const tlsSocket = await new Promise<tls.TLSSocket>((res, rej) => {
          const upgraded = tls.connect({ socket, servername: transport.host }, () => res(upgraded));
          upgraded.once("error", rej);
        });
        buffer = "";
        attachSocket(tlsSocket);
        await command(`EHLO ${ehloHost}`, [250], "EHLO after STARTTLS");
      }

      if (transport.user && transport.pass) {
        const authToken = Buffer.from(`\0${transport.user}\0${transport.pass}`, "utf8").toString("base64");
        await command(`AUTH PLAIN ${authToken}`, [235], "AUTH PLAIN");
      }

      await command(`MAIL FROM:<${sanitizeHeaderValue(transport.from)}>`, [250], "MAIL FROM");
      await command(`RCPT TO:<${sanitizeHeaderValue(transport.to)}>`, [250, 251], "RCPT TO");
      await command("DATA", [354], "DATA");

      const dateHeader = new Date(payload.sentAt).toUTCString();
      const stuffedBody = payload.body
        .replace(/\r?\n/g, "\r\n")
        .split("\r\n")
        .map((line) => (line.startsWith(".") ? `.${line}` : line))
        .join("\r\n");

      const message = [
        `From: ${sanitizeHeaderValue(transport.from)}`,
        `To: ${sanitizeHeaderValue(transport.to)}`,
        `Subject: ${sanitizeHeaderValue(payload.subject)}`,
        `Date: ${dateHeader}`,
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=utf-8",
        "",
        stuffedBody,
        ".",
      ].join("\r\n");

      await command(message, [250], "DATA body");
      try {
        await command("QUIT", [221, 250], "QUIT");
      } catch {
        // Ignore QUIT failures after message acceptance.
      }
      finish();
    };

    const initial = useStartTls
      ? net.connect({ host: transport.host, port: transport.port })
      : tls.connect({ host: transport.host, port: transport.port, servername: transport.host });
    attachSocket(initial);

    runSession().catch((err) => {
      finish(err instanceof Fail ? err : new Fail(`SMTP failed: ${formatError(err, secrets, timeoutMs)}`));
    });
  });
}

function printDryRun(transport: Transport, payload: NotifyPayload): void {
  say("dry-run: notification not sent");
  say(`transport: ${transport.kind}`);
  if (transport.kind === "webhook") {
    say(`endpoint: ${redactUrl(transport.url)}`);
    say(`auth: ${transport.token ? "Bearer [configured]" : "[not set]"}`);
    say(`signature: ${transport.hmacSecret ? `${transport.signatureHeader} [configured]` : "[not set]"}`);
  } else if (transport.kind === "resend") {
    say(`endpoint: ${redactUrl(`${transport.baseUrl}/emails`)}`);
    say("auth: Bearer [configured]");
    say(`from: ${transport.from}`);
    say(`to: ${transport.to}`);
  } else {
    say(`endpoint: ${transport.host}:${transport.port} (${transport.port === 587 ? "STARTTLS" : "TLS"})`);
    say(`auth: ${transport.user && transport.pass ? `${transport.user} [configured]` : "[not set]"}`);
    say(`from: ${transport.from}`);
    say(`to: ${transport.to}`);
  }
  say(`fromHost: ${payload.fromHost}`);
  say(`sentAt: ${payload.sentAt}`);
  say(`subject: ${payload.subject}`);
  if (payload.from !== undefined) say(`from: ${payload.from}`);
  if (payload.summary !== undefined) say(`summary: ${payload.summary}`);
  if (payload.next !== undefined) say(`next: ${payload.next}`);
  if (payload.needsCecilia !== undefined) say(`needs_cecilia: ${payload.needsCecilia}`);
  if (payload.commit !== undefined) say(`commit: ${payload.commit}`);
  say("body:");
  say(payload.body);
}

async function readPipedStdin(): Promise<string> {
  if (interactive()) return "";
  return await new Response(Bun.stdin.stream()).text();
}

export async function notify(cfg: Config, args: string[], deps: NotifyDeps = {}): Promise<void> {
  const parsed = parseArgs(args);
  if (parsed.help) {
    say(USAGE);
    return;
  }

  let rawBody = parsed.body;
  const hasStructured =
    parsed.summary !== undefined ||
    parsed.next !== undefined ||
    parsed.commit !== undefined ||
    parsed.from !== undefined ||
    parsed.needsCecilia !== undefined;
  if (rawBody === undefined) {
    if (deps.readStdin) rawBody = await deps.readStdin();
    else if (!hasStructured) rawBody = await readPipedStdin();
    else rawBody = "";
  }
  const hasSubject = parsed.subject !== undefined && parsed.subject.trim() !== "";
  const hasBody = rawBody.trim() !== "";
  if (!hasSubject && !hasBody && !hasStructured) {
    die("provide --subject, --body, --summary, positional text, or pipe a message on stdin");
  }

  const fromHost = deps.host ?? await shortHostName();
  const nowDate = deps.now ? deps.now() : new Date();
  const sentAt = nowDate.toISOString();
  const sentAtUnix = Math.floor(nowDate.getTime() / 1000);
  const subject = hasSubject
    ? parsed.subject!.trim()
    : parsed.summary?.trim() || `devbox notification from ${fromHost}`;
  const body = formatBodyWithMetadata(rawBody, fromHost, sentAt);
  const payload: NotifyPayload = {
    subject,
    body,
    fromHost,
    sentAt,
    sentAtUnix,
    ...(parsed.to !== undefined ? { to: parsed.to } : {}),
    ...(parsed.from !== undefined ? { from: parsed.from } : {}),
    ...(parsed.summary !== undefined ? { summary: parsed.summary } : {}),
    ...(parsed.next !== undefined ? { next: parsed.next } : {}),
    ...(parsed.needsCecilia !== undefined ? { needsCecilia: parsed.needsCecilia } : {}),
    ...(parsed.commit !== undefined ? { commit: parsed.commit } : {}),
  };

  const notifyEnvFile = cfg.get("DEVBOX_NOTIFY_ENV_FILE") ?? `${cfg.home}/.config/devbox/notify.env`;
  const fileValues = readEnvFile(notifyEnvFile, (name) => cfg.get(name));
  const localGet = (name: string): string | undefined => (cfg.get(name) ?? fileValues[name]) || undefined;

  const rawTimeout = localGet("DEVBOX_NOTIFY_TIMEOUT_MS");
  const timeoutMs = deps.timeoutMs ?? (rawTimeout ? Number.parseInt(rawTimeout, 10) : DEFAULT_TIMEOUT_MS);
  const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;

  const opItem = localGet("DEVBOX_NOTIFY_OP_ITEM") ?? DEFAULT_OP_ITEM;
  let resolved = resolveTransport(localGet, cfg.home, parsed.to);

  if (!resolved.transport && !resolved.partialError) {
    const opValues = await readOpNotifySettings(cfg, opItem, effectiveTimeoutMs);
    if (Object.keys(opValues).length > 0) {
      const mergedGet = (name: string): string | undefined => (localGet(name) ?? opValues[name]) || undefined;
      resolved = resolveTransport(mergedGet, cfg.home, parsed.to);
    }
  }

  if (resolved.partialError) die(resolved.partialError);
  if (!resolved.transport) die(unconfiguredMessage(cfg, notifyEnvFile, opItem));

  const transport = resolved.transport;
  if (parsed.dryRun) {
    printDryRun(transport, payload);
    return;
  }

  if (transport.kind === "webhook") {
    await sendWebhook(transport, payload, effectiveTimeoutMs);
    log(`notified via webhook (${redactUrl(transport.url)})`);
  } else if (transport.kind === "resend") {
    await sendResend(transport, payload, effectiveTimeoutMs);
    log(`notified ${transport.to} via Resend`);
  } else {
    await sendSmtp(transport, payload, effectiveTimeoutMs);
    log(`notified ${transport.to} via SMTP (${transport.host}:${transport.port})`);
  }
}
