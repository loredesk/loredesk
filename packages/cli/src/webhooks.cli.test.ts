import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createClient } from "@loredesk/client";
import {
  openDesk,
  SLACK_SIGNATURE_HEADER,
  SLACK_TIMESTAMP_HEADER,
  signSlackWebhookPayload,
  verifyWebhookSignature,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
  WebhookCreateOutputSchema,
  WebhookDeleteOutputSchema,
  WebhookDeliveryListOutputSchema,
  WebhookListOutputSchema,
  WebhookReplyOutputSchema,
  WebhookSummarySchema,
} from "@loredesk/core";
import { startNodeServer } from "@loredesk/server";
import { afterEach, describe, expect, it } from "vitest";
import { collectDiagnosticSecrets, redactDiagnosticSecrets } from "./diagnostics.js";
import { formatHelp, runCli } from "./index.js";

function captureCli(argv: string[], env: Record<string, string | undefined> = {}) {
  let stdout = "";
  let stderr = "";
  return runCli(argv, {
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
    env,
  }).then((code) => ({ code, stdout, stderr }));
}

async function waitFor<T>(
  check: () => Promise<T | undefined> | T | undefined,
  timeoutMs = 5_000,
  intervalMs = 25,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val !== undefined) return val;
    await sleep(intervalMs);
  }
  const finalVal = await check();
  if (finalVal !== undefined) return finalVal;
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

interface RecordedRequest {
  rawBody: string;
  headers: Record<string, string | undefined>;
}

async function startMockReceiver(): Promise<{
  url: string;
  received: RecordedRequest[];
  close(): Promise<void>;
}> {
  const received: RecordedRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string, "utf8"));
      }
      received.push({
        rawBody: Buffer.concat(chunks).toString("utf8"),
        headers: {
          [WEBHOOK_SIGNATURE_HEADER.toLowerCase()]:
            typeof req.headers[WEBHOOK_SIGNATURE_HEADER.toLowerCase()] === "string"
              ? (req.headers[WEBHOOK_SIGNATURE_HEADER.toLowerCase()] as string)
              : undefined,
          [WEBHOOK_TIMESTAMP_HEADER.toLowerCase()]:
            typeof req.headers[WEBHOOK_TIMESTAMP_HEADER.toLowerCase()] === "string"
              ? (req.headers[WEBHOOK_TIMESTAMP_HEADER.toLowerCase()] as string)
              : undefined,
        },
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    })();
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.once("listening", () => {
      server.off("error", rejectListen);
      resolveListen();
    });
    server.listen(0, "127.0.0.1");
  });
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}/notify`,
    received,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => {
          if (err) rejectClose(err);
          else resolveClose();
        });
      }),
  };
}

describe("loredesk webhooks CLI and end-to-end blocking task reply flow", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-cli-webhooks-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    return dir;
  }

  it("documents webhooks subcommands and LOREDESK_NOTIFY_* env vars in help and redacts them in diagnostics", () => {
    const help = formatHelp();
    expect(help).toContain("loredesk webhooks list");
    expect(help).toContain("loredesk webhooks add <url>");
    expect(help).toContain("loredesk webhooks enable <id>");
    expect(help).toContain("loredesk webhooks remove <id>");
    expect(help).toContain("loredesk webhooks deliveries <id>");
    expect(help).toContain("LOREDESK_NOTIFY_SLACK_URL");
    expect(help).toContain("LOREDESK_NOTIFY_DISCORD_URL");
    expect(help).toContain("LOREDESK_NOTIFY_TELEGRAM_URL");
    expect(help).toContain("LOREDESK_NOTIFY_NTFY_URL");
    expect(help).toContain("LOREDESK_NOTIFY_EMAIL_URL");
    expect(help).toContain("LOREDESK_NOTIFY_WEBHOOK_URL");
    expect(help).toContain("LOREDESK_NOTIFY_SECRET");

    const env = {
      LOREDESK_NOTIFY_SLACK_URL: "https://hooks.slack.com/services/T1/B2/diagSlackSecret888",
      LOREDESK_NOTIFY_DISCORD_URL: "https://discord.com/api/webhooks/12345/diagDiscordSecret777",
      LOREDESK_NOTIFY_TELEGRAM_URL:
        "https://api.telegram.org/bot4242:diagTelegramBotSecret555/sendMessage?chat_id=-1001",
      LOREDESK_NOTIFY_NTFY_URL: "https://:tk_diagNtfySecret444@ntfy.sh/alerts",
      LOREDESK_NOTIFY_EMAIL_URL:
        "smtps://mailer:diagSmtpPassword333@smtp.example.com:465?from=a@b.com&to=c@d.com",
      LOREDESK_NOTIFY_WEBHOOK_URL: "https://hooks.example.com/notify?token=diagQueryToken666",
      LOREDESK_NOTIFY_SECRET: "diag_shared_notify_secret_999",
    };
    const secrets = collectDiagnosticSecrets(undefined, env);
    const scrubbed = redactDiagnosticSecrets(
      `slack=${env.LOREDESK_NOTIFY_SLACK_URL} discord=${env.LOREDESK_NOTIFY_DISCORD_URL} tg=bot4242:diagTelegramBotSecret555 ntfy=tk_diagNtfySecret444 smtp=diagSmtpPassword333 query=diagQueryToken666 secret=${env.LOREDESK_NOTIFY_SECRET}`,
      secrets,
    );
    expect(scrubbed).not.toContain("diagSlackSecret888");
    expect(scrubbed).not.toContain("diagDiscordSecret777");
    expect(scrubbed).not.toContain("diagTelegramBotSecret555");
    expect(scrubbed).not.toContain("tk_diagNtfySecret444");
    expect(scrubbed).not.toContain("diagSmtpPassword333");
    expect(scrubbed).not.toContain("diagQueryToken666");
    expect(scrubbed).not.toContain("diag_shared_notify_secret_999");
  });

  it("manages webhooks via CLI add/list/deliveries/enable/remove with --json redaction", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "lore.db");
    const desk = await openDesk({ path: dbPath });
    await desk.close();

    const env = { LOREDESK_WEBHOOK_ALLOW_PRIVATE: "1" };

    // Add a Slack-channel webhook with sensitive query param & custom secret
    const addRes = await captureCli(
      [
        "webhooks",
        "add",
        "http://127.0.0.1:49999/services/T111/B222/secretCliSlackToken?token=qsecret123",
        "--db",
        dbPath,
        "--channel",
        "slack",
        "--secret",
        "cli_webhook_secret_123456",
        "--json",
      ],
      env,
    );
    expect(addRes.code).toBe(0);
    expect(addRes.stdout).not.toContain("secretCliSlackToken");
    expect(addRes.stdout).not.toContain("qsecret123");
    const created = WebhookCreateOutputSchema.parse(JSON.parse(addRes.stdout));
    expect(created.channel).toBe("slack");
    expect(created.filter_mode).toBe("blocking_human");
    expect(created.kinds).toEqual(["task.created", "task.assigned"]);
    expect(created.url).toBe("http://127.0.0.1:49999/services/[REDACTED]?token=[REDACTED]");
    expect(created.secret).toBe("cli_webhook_secret_123456");

    // List webhooks (--json): never includes secret or raw URL token
    const listRes = await captureCli(["webhooks", "list", "--db", dbPath, "--json"], env);
    expect(listRes.code).toBe(0);
    expect(listRes.stdout).not.toContain("cli_webhook_secret_123456");
    expect(listRes.stdout).not.toContain("secretCliSlackToken");
    expect(listRes.stdout).not.toContain("qsecret123");
    const listed = WebhookListOutputSchema.parse(JSON.parse(listRes.stdout));
    expect(listed.webhooks).toHaveLength(1);
    expect(listed.webhooks[0]).toMatchObject({
      id: created.id,
      channel: "slack",
      filter_mode: "blocking_human",
      has_secret: true,
    });

    // Deliveries (--json)
    const delivRes = await captureCli(
      ["webhooks", "deliveries", created.id, "--db", dbPath, "--limit", "10", "--json"],
      env,
    );
    expect(delivRes.code).toBe(0);
    expect(WebhookDeliveryListOutputSchema.parse(JSON.parse(delivRes.stdout))).toEqual({
      deliveries: [],
    });

    // Enable (--json)
    const enableRes = await captureCli(
      ["webhooks", "enable", created.id, "--db", dbPath, "--json"],
      env,
    );
    expect(enableRes.code).toBe(0);
    expect(enableRes.stdout).not.toContain("cli_webhook_secret_123456");
    expect(WebhookSummarySchema.parse(JSON.parse(enableRes.stdout)).disabled).toBe(false);

    // Remove (--json)
    const removeRes = await captureCli(
      ["webhooks", "remove", created.id, "--db", dbPath, "--json"],
      env,
    );
    expect(removeRes.code).toBe(0);
    expect(WebhookDeleteOutputSchema.parse(JSON.parse(removeRes.stdout))).toEqual({
      id: created.id,
      deleted: true,
    });

    const emptyList = await captureCli(["webhooks", "list", "--db", dbPath, "--json"], env);
    expect(emptyList.code).toBe(0);
    expect(WebhookListOutputSchema.parse(JSON.parse(emptyList.stdout)).webhooks).toEqual([]);

    // Add Telegram, ntfy, and Email webhooks via CLI with auto-detection and redaction
    const tgAdd = await captureCli(
      [
        "webhooks",
        "add",
        "http://127.0.0.1:49999/bot111222:cliTgBotSecret/sendMessage?chat_id=-1001",
        "--db",
        dbPath,
        "--json",
      ],
      env,
    );
    expect(tgAdd.code).toBe(0);
    expect(tgAdd.stdout).not.toContain("cliTgBotSecret");
    const tgCreated = WebhookCreateOutputSchema.parse(JSON.parse(tgAdd.stdout));
    expect(tgCreated.channel).toBe("telegram");
    expect(tgCreated.filter_mode).toBe("blocking_human");
    expect(tgCreated.url).toBe("http://127.0.0.1:49999/bot<redacted>/sendMessage");

    const ntfyAdd = await captureCli(
      [
        "webhooks",
        "add",
        "http://:tk_cliNtfySecret@127.0.0.1:49999/loredesk-topic",
        "--channel",
        "ntfy",
        "--db",
        dbPath,
        "--json",
      ],
      env,
    );
    expect(ntfyAdd.code).toBe(0);
    expect(ntfyAdd.stdout).not.toContain("tk_cliNtfySecret");
    const ntfyCreated = WebhookCreateOutputSchema.parse(JSON.parse(ntfyAdd.stdout));
    expect(ntfyCreated.channel).toBe("ntfy");
    expect(ntfyCreated.filter_mode).toBe("blocking_human");
    expect(ntfyCreated.url).toBe("http://127.0.0.1:49999/loredesk-topic");

    const emailAdd = await captureCli(
      [
        "webhooks",
        "add",
        "smtp://mailer:cliSmtpSecret@127.0.0.1:1025?from=bot@example.com&to=you@example.com",
        "--db",
        dbPath,
        "--json",
      ],
      env,
    );
    expect(emailAdd.code).toBe(0);
    expect(emailAdd.stdout).not.toContain("cliSmtpSecret");
    const emailCreated = WebhookCreateOutputSchema.parse(JSON.parse(emailAdd.stdout));
    expect(emailCreated.channel).toBe("email");
    expect(emailCreated.filter_mode).toBe("blocking_human");
    expect(emailCreated.url).toBe("smtp://127.0.0.1:1025");
  });

  it("delivers blocking human task to mock receiver, accepts signed reply, and unblocks waiting agent inbox", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, "lore.db");
    const receiver = await startMockReceiver();
    cleanups.push(() => receiver.close());

    const server = await startNodeServer({
      dbPath,
      host: "127.0.0.1",
      port: 0,
      uiDir: false,
      writeDiscovery: false,
      webhooks: { allowPrivate: true, tickIntervalMs: 30 },
    });
    cleanups.push(() => server.close());

    const humanClient = createClient({ baseUrl: server.url, actor: "human:local" });
    const agentClient = createClient({ baseUrl: server.url, actor: "agent:builder" });

    // Register a blocking_human Slack-formatted webhook via CLI against --url
    const secret = "e2e_cli_webhook_secret_0123456789";
    const addRes = await captureCli([
      "webhooks",
      "add",
      receiver.url,
      "--url",
      server.url,
      "--channel",
      "slack",
      "--filter",
      "blocking_human",
      "--secret",
      secret,
      "--json",
    ]);
    expect(addRes.code).toBe(0);
    const wh = WebhookCreateOutputSchema.parse(JSON.parse(addRes.stdout));
    expect(wh.channel).toBe("slack");
    expect(wh.filter_mode).toBe("blocking_human");

    // Verify client testWebhook succeeds against mock receiver
    const testResult = await humanClient.testWebhook(wh.id);
    expect(testResult).toEqual({ ok: true, status: 200 });
    expect(receiver.received).toHaveLength(1);
    receiver.received.length = 0;

    // Agent records orient cursor, creates & claims its own task, then creates a blocking task for human:local
    const orientBefore = await agentClient.orient();
    const ownTask = await agentClient.taskCreate({
      title: "Publish release v1.0",
      body: "Waiting for human release sign-off.",
      assignee: "agent:builder",
    });
    await agentClient.taskClaim({ id: ownTask.id });

    const blockingAsk = await agentClient.taskCreate({
      title: "Approve v1.0 release notes?",
      body: "Please confirm final release notes before tagging.",
      assignee: "human:local",
      blocks: ownTask.id,
    });

    // Wait for mock receiver to get the signed Slack notification
    const delivered = await waitFor(() =>
      receiver.received.length === 1 ? receiver.received[0] : undefined,
    );
    const sig = delivered.headers[WEBHOOK_SIGNATURE_HEADER.toLowerCase()];
    const ts = delivered.headers[WEBHOOK_TIMESTAMP_HEADER.toLowerCase()];
    expect(sig).toBeDefined();
    expect(ts).toBeDefined();
    expect(verifyWebhookSignature(secret, ts ?? "", delivered.rawBody, sig ?? "")).toBe(true);

    const parsedSlack = JSON.parse(delivered.rawBody) as { text: string; blocks: unknown[] };
    expect(parsedSlack.text).toContain(blockingAsk.id);
    expect(parsedSlack.text).toContain(ownTask.id);
    expect(Array.isArray(parsedSlack.blocks)).toBe(true);

    // Send signed inbound Slack reply to POST /api/v1/webhooks/:id/reply
    const replyBody = JSON.stringify({
      task_id: blockingAsk.id,
      reply: "Approved — tag v1.0 and ship!",
    });
    const replyTs = String(Math.floor(Date.now() / 1000));
    const replySig = signSlackWebhookPayload(secret, replyTs, replyBody);
    const replyRes = await fetch(`${server.url}/api/v1/webhooks/${wh.id}/reply`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        [SLACK_TIMESTAMP_HEADER]: replyTs,
        [SLACK_SIGNATURE_HEADER]: replySig,
      },
      body: replyBody,
    });
    expect(replyRes.status).toBe(200);
    expect(WebhookReplyOutputSchema.parse(await replyRes.json())).toEqual({
      ok: true,
      task_id: blockingAsk.id,
      state: "done",
      actor: "human:local",
      unblocked_parent: ownTask.id,
    });

    // Verify waiting agent's inbox received task.unblocked for ownTask!
    const inbox = await agentClient.inbox({ since: orientBefore.inbox_cursor });
    expect(
      inbox.events.some((ev) => ev.kind === "task.unblocked" && ev.concept_id === ownTask.id),
    ).toBe(true);

    // Verify deliveries log via @loredesk/client
    const delivs = await humanClient.listWebhookDeliveries(wh.id, { limit: 10 });
    expect(delivs.deliveries).toHaveLength(1);
    expect(delivs.deliveries[0]?.status).toBe("delivered");
  });
});
