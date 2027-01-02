import { createHmac } from "node:crypto";
import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_SIGNATURE_HEADER, notify } from "../../src/commands/notify";
import { loadConfig } from "../../src/core/config";
import { Fail } from "../../src/core/errors";
import { withTempDir } from "../../src/core/files";
import * as out from "../../src/core/out";

const FIXED_NOW = () => new Date("2026-12-31T19:00:00.000Z");

afterEach(() => mock.restore());

async function withServer(
  handler: (req: Request) => Response | Promise<Response>,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: handler });
  try {
    await fn(`http://127.0.0.1:${server.port}`);
  } finally {
    server.stop(true);
  }
}

test("webhook POST sends JSON payload, host/timestamp metadata, and Bearer token", () =>
  withTempDir(async (home) => {
    let seenMethod = "";
    let seenAuth: string | null = null;
    let seenContentType: string | null = null;
    let seenBody: Record<string, unknown> | null = null;

    await withServer(async (req) => {
      seenMethod = req.method;
      seenAuth = req.headers.get("authorization");
      seenContentType = req.headers.get("content-type");
      seenBody = (await req.json()) as Record<string, unknown>;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }, async (baseUrl) => {
      spyOn(out, "log").mockImplementation(() => {});
      const cfg = loadConfig({
        HOME: home,
        DEVBOX_NOTIFY_WEBHOOK_URL: `${baseUrl}/hook`,
        DEVBOX_NOTIFY_WEBHOOK_TOKEN: "wh_secret_fixture_123",
      });

      await notify(cfg, ["--subject", "Build done", "--body", "All checks passed."], {
        host: "mgr-box-1",
        now: FIXED_NOW,
      });

      expect(seenMethod).toBe("POST");
      expect(seenAuth).toBe("Bearer wh_secret_fixture_123");
      expect(seenContentType).toBe("application/json");
      expect(seenBody).toEqual({
        subject: "Build done",
        body: "[host: mgr-box-1 | time: 2026-12-31T19:00:00.000Z]\n\nAll checks passed.",
        fromHost: "mgr-box-1",
        sentAt: "2026-12-31T19:00:00.000Z",
      });
    });
  }));

test("positional subject/body and stdin body work with webhook", () =>
  withTempDir(async (home) => {
    const received: Array<Record<string, unknown>> = [];

    await withServer(async (req) => {
      received.push((await req.json()) as Record<string, unknown>);
      return new Response("ok", { status: 202 });
    }, async (baseUrl) => {
      spyOn(out, "log").mockImplementation(() => {});
      const cfg = loadConfig({
        HOME: home,
        DEVBOX_NOTIFY_WEBHOOK_URL: `${baseUrl}/hook`,
      });

      await notify(cfg, ["Positional Subject", "Positional Body"], {
        host: "mgr-box-2",
        now: FIXED_NOW,
      });
      await notify(cfg, ["--subject", "From Stdin"], {
        host: "mgr-box-2",
        now: FIXED_NOW,
        readStdin: async () => "Line 1\nLine 2\n",
      });

      expect(received).toHaveLength(2);
      expect(received[0]).toEqual({
        subject: "Positional Subject",
        body: "[host: mgr-box-2 | time: 2026-12-31T19:00:00.000Z]\n\nPositional Body",
        fromHost: "mgr-box-2",
        sentAt: "2026-12-31T19:00:00.000Z",
      });
      expect(received[1]).toEqual({
        subject: "From Stdin",
        body: "[host: mgr-box-2 | time: 2026-12-31T19:00:00.000Z]\n\nLine 1\nLine 2",
        fromHost: "mgr-box-2",
        sentAt: "2026-12-31T19:00:00.000Z",
      });
    });
  }));

test("webhook handles non-2xx error and timeout without leaking secrets", () =>
  withTempDir(async (home) => {
    const secret = "wh_top_secret_999";

    await withServer(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/slow") {
        await Bun.sleep(400);
        return new Response("late", { status: 200 });
      }
      return new Response("bad gateway", { status: 502 });
    }, async (baseUrl) => {
      const cfgFail = loadConfig({
        HOME: home,
        DEVBOX_NOTIFY_WEBHOOK_URL: `${baseUrl}/fail?api_key=${secret}`,
        DEVBOX_NOTIFY_WEBHOOK_TOKEN: secret,
      });
      let err1: unknown;
      try {
        await notify(cfgFail, ["Status", "Body"], { host: "mgr-box-1", now: FIXED_NOW });
      } catch (e) {
        err1 = e;
      }
      expect(err1).toBeInstanceOf(Fail);
      expect((err1 as Error).message).toContain("HTTP 502");
      expect((err1 as Error).message).not.toContain(secret);

      const cfgSlow = loadConfig({
        HOME: home,
        DEVBOX_NOTIFY_WEBHOOK_URL: `${baseUrl}/slow?token=${secret}`,
        DEVBOX_NOTIFY_WEBHOOK_TOKEN: secret,
      });
      let err2: unknown;
      try {
        await notify(cfgSlow, ["Slow", "Body"], { host: "mgr-box-1", now: FIXED_NOW, timeoutMs: 80 });
      } catch (e) {
        err2 = e;
      }
      expect(err2).toBeInstanceOf(Fail);
      expect((err2 as Error).message).toContain("timed out");
      expect((err2 as Error).message).not.toContain(secret);
    });
  }));

test("Resend email POST sends expected payload and honors --to override", () =>
  withTempDir(async (home) => {
    let seenPath = "";
    let seenAuth: string | null = null;
    let seenBody: Record<string, unknown> | null = null;

    await withServer(async (req) => {
      seenPath = new URL(req.url).pathname;
      seenAuth = req.headers.get("authorization");
      seenBody = (await req.json()) as Record<string, unknown>;
      return new Response(JSON.stringify({ id: "email_123" }), { status: 200 });
    }, async (baseUrl) => {
      spyOn(out, "log").mockImplementation(() => {});
      const cfg = loadConfig({
        HOME: home,
        DEVBOX_NOTIFY_RESEND_KEY: "re_test_fixture_key",
        DEVBOX_NOTIFY_RESEND_URL: baseUrl,
        DEVBOX_NOTIFY_FROM: "devbox@example.com",
        DEVBOX_NOTIFY_TO: "default@example.com",
      });

      await notify(
        cfg,
        ["--subject", "Sandbox ready", "--body", "Preview URL is up.", "--to", "override@mail.grokbot.com"],
        { host: "daytona-mgr", now: FIXED_NOW },
      );

      expect(seenPath).toBe("/emails");
      expect(seenAuth).toBe("Bearer re_test_fixture_key");
      expect(seenBody).toEqual({
        from: "devbox@example.com",
        to: ["override@mail.grokbot.com"],
        subject: "Sandbox ready",
        text: "[host: daytona-mgr | time: 2026-12-31T19:00:00.000Z]\n\nPreview URL is up.",
      });
    });
  }));

test("--dry-run prints resolved transport without sending or leaking secrets", () =>
  withTempDir(async (home) => {
    let hitServer = false;

    await withServer(() => {
      hitServer = true;
      return new Response("ok");
    }, async (baseUrl) => {
      const lines: string[] = [];
      spyOn(out, "say").mockImplementation((text = "") => {
        lines.push(text);
      });

      const webhookToken = "wh_secret_do_not_print";
      const querySecret = "qs_secret_do_not_print";
      const cfgWebhook = loadConfig({
        HOME: home,
        DEVBOX_NOTIFY_WEBHOOK_URL: `${baseUrl}/hook?key=${querySecret}`,
        DEVBOX_NOTIFY_WEBHOOK_TOKEN: webhookToken,
      });
      await notify(cfgWebhook, ["--dry-run", "Dry Subject", "Dry Body"], { host: "mgr-dry", now: FIXED_NOW });

      const resendKey = "re_secret_do_not_print";
      const cfgResend = loadConfig({
        HOME: home,
        DEVBOX_NOTIFY_RESEND_KEY: resendKey,
        DEVBOX_NOTIFY_RESEND_URL: baseUrl,
        DEVBOX_NOTIFY_FROM: "mgr@example.com",
        DEVBOX_NOTIFY_TO: "assistant@mail.grokbot.com",
      });
      await notify(cfgResend, ["--dry-run", "--subject", "Email Dry", "--body", "Hello"], {
        host: "mgr-dry",
        now: FIXED_NOW,
      });

      const smtpPass = "smtp_secret_do_not_print";
      const cfgSmtp = loadConfig({
        HOME: home,
        DEVBOX_NOTIFY_SMTP_HOST: "smtp.example.com",
        DEVBOX_NOTIFY_SMTP_PORT: "465",
        DEVBOX_NOTIFY_SMTP_USER: "bot@example.com",
        DEVBOX_NOTIFY_SMTP_PASS: smtpPass,
        DEVBOX_NOTIFY_FROM: "bot@example.com",
        DEVBOX_NOTIFY_TO: "assistant@mail.grokbot.com",
      });
      await notify(cfgSmtp, ["--dry-run", "SMTP Dry", "Body"], { host: "mgr-dry", now: FIXED_NOW });

      expect(hitServer).toBe(false);
      const output = lines.join("\n");
      expect(output).toContain("dry-run: notification not sent");
      expect(output).toContain("transport: webhook");
      expect(output).toContain("transport: resend");
      expect(output).toContain("transport: smtp");
      expect(output).toContain("[configured]");
      expect(output).not.toContain(webhookToken);
      expect(output).not.toContain(querySecret);
      expect(output).not.toContain(resendKey);
      expect(output).not.toContain(smtpPass);
    });
  }));

test("unconfigured notify fails with actionable configuration instructions", () =>
  withTempDir(async (home) => {
    const cfg = loadConfig({ HOME: home });
    let caught: unknown;
    try {
      await notify(cfg, ["Alert", "Something happened"], { host: "mgr-box", now: FIXED_NOW });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Fail);
    const msg = (caught as Error).message;
    expect(msg).toContain("notification transport is not configured");
    expect(msg).toContain(`${home}/.config/devbox/notify.env`);
    expect(msg).toContain("DEVBOX_NOTIFY_WEBHOOK_URL");
    expect(msg).toContain("DEVBOX_NOTIFY_RESEND_KEY");
    expect(msg).toContain("DEVBOX_NOTIFY_SMTP_HOST");
    expect(msg).toContain("op://Routine/Devbox Notify");
  }));

test("reads settings from ~/.config/devbox/notify.env", () =>
  withTempDir(async (home) => {
    let seenAuth: string | null = null;
    let seenBody: Record<string, unknown> | null = null;

    await withServer(async (req) => {
      seenAuth = req.headers.get("authorization");
      seenBody = (await req.json()) as Record<string, unknown>;
      return new Response("ok", { status: 200 });
    }, async (baseUrl) => {
      const configDir = join(home, ".config", "devbox");
      mkdirSync(configDir, { recursive: true });
      writeFileSync(
        join(configDir, "notify.env"),
        [
          "# notify channel settings",
          `DEVBOX_NOTIFY_WEBHOOK_URL="${baseUrl}/from-file"`,
          "DEVBOX_NOTIFY_WEBHOOK_TOKEN='file_token_fixture'",
        ].join("\n"),
      );

      spyOn(out, "log").mockImplementation(() => {});
      const cfg = loadConfig({ HOME: home });
      await notify(cfg, ["--subject", "From notify.env", "--body", "Loaded cleanly"], {
        host: "mgr-env",
        now: FIXED_NOW,
      });

      expect(seenAuth).toBe("Bearer file_token_fixture");
      expect(seenBody).toEqual({
        subject: "From notify.env",
        body: "[host: mgr-env | time: 2026-12-31T19:00:00.000Z]\n\nLoaded cleanly",
        fromHost: "mgr-env",
        sentAt: "2026-12-31T19:00:00.000Z",
      });
    });
  }));

test("webhook signs raw body with Stripe-style HMAC-SHA256 and includes structured fields", () =>
  withTempDir(async (home) => {
    const hmacSecret = "t3link_hmac_secret_fixture_xyz";
    let seenRawBody = "";
    let seenSig: string | null = null;
    let seenCustomSig: string | null = null;

    await withServer(async (req) => {
      seenRawBody = await req.text();
      seenSig = req.headers.get(DEFAULT_SIGNATURE_HEADER);
      seenCustomSig = req.headers.get("X-Custom-Sig");
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }, async (baseUrl) => {
      const configDir = join(home, ".config", "devbox");
      mkdirSync(configDir, { recursive: true });
      const secretFile = join(configDir, "t3link-webhook.secret");
      // Include trailing CRLF to verify stripping.
      writeFileSync(secretFile, `${hmacSecret}\r\n`);

      spyOn(out, "log").mockImplementation(() => {});
      const cfg = loadConfig({
        HOME: home,
        DEVBOX_NOTIFY_WEBHOOK_URL: `${baseUrl}/t3link`,
        DEVBOX_NOTIFY_WEBHOOK_SECRET_FILE: "~/.config/devbox/t3link-webhook.secret",
      });

      await notify(
        cfg,
        [
          "--from", "daytona-mgr-1",
          "--summary", "Sandbox build finished",
          "--next", "Verify preview URL",
          "--needs-cecilia",
          "--commit", "abc1234",
        ],
        { host: "mgr-box-9", now: FIXED_NOW },
      );

      const expectedTs = Math.floor(FIXED_NOW().getTime() / 1000);
      const expectedDigest = createHmac("sha256", hmacSecret)
        .update(`${expectedTs}.${seenRawBody}`)
        .digest("hex");
      expect(seenSig).toBe(`t=${expectedTs},v1=${expectedDigest}`);
      expect(seenCustomSig).toBeNull();

      expect(JSON.parse(seenRawBody)).toEqual({
        subject: "Sandbox build finished",
        body: "[host: mgr-box-9 | time: 2026-12-31T19:00:00.000Z]",
        fromHost: "mgr-box-9",
        sentAt: "2026-12-31T19:00:00.000Z",
        from: "daytona-mgr-1",
        summary: "Sandbox build finished",
        next: "Verify preview URL",
        needs_cecilia: true,
        commit: "abc1234",
      });

      // Verify custom signature header name and --dry-run never leaks HMAC secret.
      const lines: string[] = [];
      spyOn(out, "say").mockImplementation((text = "") => {
        lines.push(text);
      });
      const cfgCustom = loadConfig({
        HOME: home,
        DEVBOX_NOTIFY_WEBHOOK_URL: `${baseUrl}/t3link`,
        DEVBOX_NOTIFY_WEBHOOK_SECRET_FILE: secretFile,
        DEVBOX_NOTIFY_WEBHOOK_SIGNATURE_HEADER: "X-Custom-Sig",
      });
      await notify(cfgCustom, ["--dry-run", "--summary", "Check dry-run"], {
        host: "mgr-box-9",
        now: FIXED_NOW,
      });
      const dryOut = lines.join("\n");
      expect(dryOut).toContain("signature: X-Custom-Sig [configured]");
      expect(dryOut).not.toContain(hmacSecret);

      await notify(cfgCustom, ["--summary", "Custom header send"], {
        host: "mgr-box-9",
        now: FIXED_NOW,
      });
      const expectedCustomDigest = createHmac("sha256", hmacSecret)
        .update(`${expectedTs}.${seenRawBody}`)
        .digest("hex");
      expect(seenCustomSig).toBe(`t=${expectedTs},v1=${expectedCustomDigest}`);
    });
  }));
