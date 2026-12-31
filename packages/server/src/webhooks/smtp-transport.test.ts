import { type AddressInfo, createServer, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { sendPinnedSmtpEmail } from "./smtp-transport.js";

interface MockSmtpServerOptions {
  advertiseStarttls?: boolean;
  authModes?: readonly ("PLAIN" | "LOGIN")[];
  expectedUser?: string;
  expectedPass?: string;
  rejectAuth?: boolean;
  hangAfterGreeting?: boolean;
}

interface MockSmtpSessionRecord {
  commands: string[];
  mailFrom: string;
  rcptTo: string[];
  rawData: string;
  authPlainDecoded?: string;
  authLoginUser?: string;
  authLoginPass?: string;
}

async function startMockSmtpServer(options: MockSmtpServerOptions = {}): Promise<{
  port: number;
  sessions: MockSmtpSessionRecord[];
  close(): Promise<void>;
}> {
  const sessions: MockSmtpSessionRecord[] = [];
  const sockets = new Set<Socket>();

  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));

    const record: MockSmtpSessionRecord = {
      commands: [],
      mailFrom: "",
      rcptTo: [],
      rawData: "",
    };
    sessions.push(record);

    let buffer = "";
    let inData = false;
    let authLoginStep: 0 | 1 | 2 = 0;

    socket.write("220 mock.smtp.local ESMTP ready\r\n");

    socket.on("data", (chunk) => {
      if (options.hangAfterGreeting) return;
      buffer += chunk.toString("utf8");

      while (true) {
        if (inData) {
          const endIdx = buffer.indexOf("\r\n.\r\n");
          if (endIdx === -1) break;
          record.rawData = buffer.slice(0, endIdx);
          buffer = buffer.slice(endIdx + 5);
          inData = false;
          socket.write("250 2.0.0 OK queued\r\n");
          continue;
        }

        const lineEnd = buffer.indexOf("\r\n");
        if (lineEnd === -1) break;
        const line = buffer.slice(0, lineEnd);
        buffer = buffer.slice(lineEnd + 2);
        record.commands.push(line);

        if (authLoginStep === 1) {
          record.authLoginUser = Buffer.from(line, "base64").toString("utf8");
          authLoginStep = 2;
          socket.write("334 UGFzc3dvcmQ6\r\n");
          continue;
        }
        if (authLoginStep === 2) {
          record.authLoginPass = Buffer.from(line, "base64").toString("utf8");
          authLoginStep = 0;
          const ok =
            !options.rejectAuth &&
            (options.expectedUser === undefined || record.authLoginUser === options.expectedUser) &&
            (options.expectedPass === undefined || record.authLoginPass === options.expectedPass);
          socket.write(ok ? "235 2.7.0 Auth OK\r\n" : "535 5.7.8 Auth failed\r\n");
          continue;
        }

        const upper = line.toUpperCase();
        if (upper.startsWith("EHLO ") || upper.startsWith("HELO ")) {
          const caps: string[] = ["250-mock.smtp.local"];
          if (options.advertiseStarttls) caps.push("250-STARTTLS");
          if (options.authModes && options.authModes.length > 0) {
            caps.push(`250-AUTH ${options.authModes.join(" ")}`);
          }
          caps.push("250 SIZE 10485760");
          socket.write(`${caps.join("\r\n")}\r\n`);
        } else if (upper.startsWith("AUTH PLAIN ")) {
          const b64 = line.slice("AUTH PLAIN ".length).trim();
          const decoded = Buffer.from(b64, "base64").toString("utf8");
          record.authPlainDecoded = decoded;
          const parts = decoded.split("\0");
          const ok =
            !options.rejectAuth &&
            (options.expectedUser === undefined || parts[1] === options.expectedUser) &&
            (options.expectedPass === undefined || parts[2] === options.expectedPass);
          socket.write(ok ? "235 2.7.0 Auth OK\r\n" : "535 5.7.8 Auth failed\r\n");
        } else if (upper === "AUTH LOGIN") {
          authLoginStep = 1;
          socket.write("334 VXNlcm5hbWU6\r\n");
        } else if (upper.startsWith("MAIL FROM:")) {
          record.mailFrom = line.slice("MAIL FROM:".length).trim();
          socket.write("250 2.1.0 OK\r\n");
        } else if (upper.startsWith("RCPT TO:")) {
          record.rcptTo.push(line.slice("RCPT TO:".length).trim());
          socket.write("250 2.1.5 OK\r\n");
        } else if (upper === "DATA") {
          inData = true;
          socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
        } else if (upper === "QUIT") {
          socket.write("221 2.0.0 Bye\r\n");
          socket.end();
        } else {
          socket.write("502 Command not implemented\r\n");
        }
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  return {
    port: addr.port,
    sessions,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

describe("sendPinnedSmtpEmail", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("delivers plain SMTP mail with RFC-5322 headers and SMTP dot-stuffing", async () => {
    const mock = await startMockSmtpServer();
    cleanups.push(() => mock.close());

    const url = new URL(
      `smtp://127.0.0.1:${mock.port}?from=bot@example.com&to=alice@example.com,bob@example.com`,
    );
    const res = await sendPinnedSmtpEmail({
      url,
      pinnedAddress: { address: "127.0.0.1", family: 4 },
      allowPrivate: true,
      from: "bot@example.com",
      to: ["alice@example.com", "bob@example.com"],
      replyTo: "reply+t-abc123@example.com",
      subject: "[Loredesk] [tasks/t-abc123] Confirm deploy",
      text: "Hello!\n.This line starts with a dot\n..And two dots\nDone.",
      messageId: "<loredesk.whd_1@example.com>",
      date: "2026-12-20T12:00:00.000Z",
      taskId: "tasks/t-abc123",
      signal: AbortSignal.timeout(5_000),
    });

    expect(res).toEqual({ status: 250, messageId: "<loredesk.whd_1@example.com>" });
    expect(mock.sessions).toHaveLength(1);
    const sess = mock.sessions[0];
    expect(sess?.mailFrom).toBe("<bot@example.com>");
    expect(sess?.rcptTo).toEqual(["<alice@example.com>", "<bob@example.com>"]);
    expect(sess?.rawData).toContain("From: bot@example.com\r\n");
    expect(sess?.rawData).toContain("To: alice@example.com, bob@example.com\r\n");
    expect(sess?.rawData).toContain("Reply-To: reply+t-abc123@example.com\r\n");
    expect(sess?.rawData).toContain("Message-ID: <loredesk.whd_1@example.com>\r\n");
    expect(sess?.rawData).toContain("X-Loredesk-Task-Id: tasks/t-abc123\r\n");
    expect(sess?.rawData).toContain("\r\n..This line starts with a dot\r\n...And two dots\r\n");
  });

  it("supports AUTH PLAIN and AUTH LOGIN without ever leaking credentials in errors", async () => {
    const plainMock = await startMockSmtpServer({
      authModes: ["PLAIN", "LOGIN"],
      expectedUser: "mailer",
      expectedPass: "topSecretSmtpPass99",
    });
    cleanups.push(() => plainMock.close());

    const plainUrl = new URL(
      `smtp://mailer:topSecretSmtpPass99@127.0.0.1:${plainMock.port}?from=bot@example.com&to=alice@example.com`,
    );
    const plainRes = await sendPinnedSmtpEmail({
      url: plainUrl,
      pinnedAddress: { address: "127.0.0.1", family: 4 },
      allowPrivate: true,
      from: "bot@example.com",
      to: ["alice@example.com"],
      subject: "Auth Plain Test",
      text: "Hello",
      messageId: "<loredesk.whd_plain@example.com>",
      date: "2026-12-20T12:00:00.000Z",
      signal: AbortSignal.timeout(5_000),
    });
    expect(plainRes.status).toBe(250);
    expect(plainMock.sessions[0]?.authPlainDecoded).toBe("\0mailer\0topSecretSmtpPass99");

    // Failed AUTH PLAIN must NOT leak password in thrown error
    const badPlainUrl = new URL(
      `smtp://mailer:wrongSuperSecretPwd@127.0.0.1:${plainMock.port}?from=bot@example.com&to=alice@example.com`,
    );
    let caughtErr: unknown;
    try {
      await sendPinnedSmtpEmail({
        url: badPlainUrl,
        pinnedAddress: { address: "127.0.0.1", family: 4 },
        allowPrivate: true,
        from: "bot@example.com",
        to: ["alice@example.com"],
        subject: "Auth Fail",
        text: "Hello",
        messageId: "<loredesk.whd_fail@example.com>",
        date: "2026-12-20T12:00:00.000Z",
        signal: AbortSignal.timeout(5_000),
      });
    } catch (err) {
      caughtErr = err;
    }
    expect(caughtErr).toBeInstanceOf(Error);
    expect((caughtErr as Error).message).toContain("535");
    expect((caughtErr as Error).message).not.toContain("wrongSuperSecretPwd");

    // AUTH LOGIN when server advertises LOGIN only
    const loginMock = await startMockSmtpServer({
      authModes: ["LOGIN"],
      expectedUser: "loginuser",
      expectedPass: "loginPass88",
    });
    cleanups.push(() => loginMock.close());

    const loginUrl = new URL(
      `smtp://loginuser:loginPass88@127.0.0.1:${loginMock.port}?from=bot@example.com&to=alice@example.com`,
    );
    const loginRes = await sendPinnedSmtpEmail({
      url: loginUrl,
      pinnedAddress: { address: "127.0.0.1", family: 4 },
      allowPrivate: true,
      from: "bot@example.com",
      to: ["alice@example.com"],
      subject: "Auth Login Test",
      text: "Hello",
      messageId: "<loredesk.whd_login@example.com>",
      date: "2026-12-20T12:00:00.000Z",
      signal: AbortSignal.timeout(5_000),
    });
    expect(loginRes.status).toBe(250);
    expect(loginMock.sessions[0]?.authLoginUser).toBe("loginuser");
    expect(loginMock.sessions[0]?.authLoginPass).toBe("loginPass88");
  });

  it("enforces starttls=1, respects starttls=0, rejects CR/LF header injection, handles abort, and blocks link-local IPs", async () => {
    const noTlsMock = await startMockSmtpServer({ advertiseStarttls: false });
    cleanups.push(() => noTlsMock.close());

    // starttls=1 fails when server does not advertise STARTTLS
    await expect(
      sendPinnedSmtpEmail({
        url: new URL(
          `smtp://127.0.0.1:${noTlsMock.port}?from=bot@example.com&to=alice@example.com&starttls=1`,
        ),
        pinnedAddress: { address: "127.0.0.1", family: 4 },
        allowPrivate: true,
        from: "bot@example.com",
        to: ["alice@example.com"],
        subject: "Require STARTTLS",
        text: "Hi",
        messageId: "<loredesk.whd_tls1@example.com>",
        date: "2026-12-20T12:00:00.000Z",
        signal: AbortSignal.timeout(5_000),
      }),
    ).rejects.toThrow(/STARTTLS/i);

    // starttls=0 skips STARTTLS even when advertised
    const advTlsMock = await startMockSmtpServer({ advertiseStarttls: true });
    cleanups.push(() => advTlsMock.close());
    const skipRes = await sendPinnedSmtpEmail({
      url: new URL(
        `smtp://127.0.0.1:${advTlsMock.port}?from=bot@example.com&to=alice@example.com&starttls=0`,
      ),
      pinnedAddress: { address: "127.0.0.1", family: 4 },
      allowPrivate: true,
      from: "bot@example.com",
      to: ["alice@example.com"],
      subject: "Skip STARTTLS",
      text: "Hi",
      messageId: "<loredesk.whd_tls0@example.com>",
      date: "2026-12-20T12:00:00.000Z",
      signal: AbortSignal.timeout(5_000),
    });
    expect(skipRes.status).toBe(250);
    expect(advTlsMock.sessions[0]?.commands).not.toContain("STARTTLS");

    // Header injection rejected before connecting
    await expect(
      sendPinnedSmtpEmail({
        url: new URL(
          `smtp://127.0.0.1:${noTlsMock.port}?from=bot@example.com&to=alice@example.com`,
        ),
        pinnedAddress: { address: "127.0.0.1", family: 4 },
        allowPrivate: true,
        from: "bot@example.com",
        to: ["alice@example.com"],
        subject: "Legit\r\nBcc: attacker@evil.com",
        text: "Hi",
        messageId: "<loredesk.whd_inj@example.com>",
        date: "2026-12-20T12:00:00.000Z",
        signal: AbortSignal.timeout(5_000),
      }),
    ).rejects.toThrow(/CR\/LF/i);

    // AbortSignal timeout destroys hanging socket cleanly
    const hangingMock = await startMockSmtpServer({ hangAfterGreeting: true });
    cleanups.push(() => hangingMock.close());
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("SMTP timed out")), 80);
    await expect(
      sendPinnedSmtpEmail({
        url: new URL(
          `smtp://127.0.0.1:${hangingMock.port}?from=bot@example.com&to=alice@example.com`,
        ),
        pinnedAddress: { address: "127.0.0.1", family: 4 },
        allowPrivate: true,
        from: "bot@example.com",
        to: ["alice@example.com"],
        subject: "Hanging",
        text: "Hi",
        messageId: "<loredesk.whd_hang@example.com>",
        date: "2026-12-20T12:00:00.000Z",
        signal: controller.signal,
      }),
    ).rejects.toThrow(/timed out/i);

    // Connect-time SSRF guard blocks link-local metadata even with allowPrivate: true
    await expect(
      sendPinnedSmtpEmail({
        url: new URL("smtp://169.254.169.254:25?from=bot@example.com&to=alice@example.com"),
        pinnedAddress: { address: "169.254.169.254", family: 4 },
        allowPrivate: true,
        from: "bot@example.com",
        to: ["alice@example.com"],
        subject: "Blocked",
        text: "Hi",
        messageId: "<loredesk.whd_ssrf@example.com>",
        date: "2026-12-20T12:00:00.000Z",
        signal: AbortSignal.timeout(5_000),
      }),
    ).rejects.toThrow(/blocked/i);
  });
});
