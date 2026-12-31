import { createConnection, isIP, type Socket } from "node:net";
import { type TLSSocket, connect as tlsConnect } from "node:tls";
import { classifyIpAddress, isBlockedWebhookIp, type PinnedAddress } from "@loredesk/core";
import { markWebhookErrorAfterConnect } from "./transport.js";

export interface SmtpTlsOptions {
  /** Additional trusted CA certificate(s) for TLS verification. */
  ca?: string | Buffer | readonly (string | Buffer)[];
  /** Verify TLS server certificate (default true). */
  rejectUnauthorized?: boolean;
}

export interface SmtpEmailRequest {
  url: URL;
  pinnedAddress: PinnedAddress;
  /** Opt-in to allow loopback/private targets (defaults to false). */
  allowPrivate?: boolean;
  from: string;
  to: readonly string[];
  replyTo?: string;
  subject: string;
  text: string;
  messageId: string;
  date: string;
  taskId?: string;
  signal: AbortSignal;
  tlsOptions?: SmtpTlsOptions;
}

export interface SmtpEmailResponse {
  status: number;
  messageId: string;
}

export type SmtpTransport = (request: SmtpEmailRequest) => Promise<SmtpEmailResponse>;

const HEADER_CONTROL_RE = /[\r\n\0]/;
const ENVELOPE_ADDR_FORBIDDEN_RE = /[\r\n\0<>\s]/;
const MAX_SMTP_LINE_BUFFER_BYTES = 64 * 1024;

function abortReasonToError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  if (typeof reason === "string" && reason.trim() !== "") return new Error(reason);
  return new Error("SMTP request aborted");
}

function assertSafeHeaderValue(value: string, name: string): void {
  if (HEADER_CONTROL_RE.test(value)) {
    throw new Error(`Invalid SMTP ${name} header: CR/LF control characters are forbidden`);
  }
}

function assertSafeEnvelopeAddress(addr: string, name: string): void {
  if (addr === "" || ENVELOPE_ADDR_FORBIDDEN_RE.test(addr) || !addr.includes("@")) {
    throw new Error(`Invalid SMTP ${name} envelope address`);
  }
}

function decodeCredential(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function encodeSubjectHeader(subject: string): string {
  if (!/[^\x20-\x7e]/.test(subject)) {
    return subject;
  }
  return `=?UTF-8?B?${Buffer.from(subject, "utf8").toString("base64")}?=`;
}

function formatRfc5322Date(isoDate: string): string {
  const parsed = Date.parse(isoDate);
  if (Number.isNaN(parsed)) {
    return new Date().toUTCString();
  }
  return new Date(parsed).toUTCString();
}

function dotStuffBody(text: string): string {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return normalized
    .split("\n")
    .map((line) => (line.startsWith(".") ? `.${line}` : line))
    .join("\r\n");
}

function buildRfc5322Payload(request: SmtpEmailRequest): string {
  const headers: string[] = [
    `From: ${request.from}`,
    `To: ${request.to.join(", ")}`,
    ...(request.replyTo !== undefined ? [`Reply-To: ${request.replyTo}`] : []),
    `Date: ${formatRfc5322Date(request.date)}`,
    `Message-ID: ${request.messageId}`,
    `Subject: ${encodeSubjectHeader(request.subject)}`,
    ...(request.taskId !== undefined ? [`X-Loredesk-Task-Id: ${request.taskId}`] : []),
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: 8bit",
  ];
  const stuffedBody = dotStuffBody(request.text);
  return `${headers.join("\r\n")}\r\n\r\n${stuffedBody}\r\n.\r\n`;
}

interface SmtpResponse {
  code: number;
  lines: string[];
}

class SmtpConnection {
  #socket: Socket | TLSSocket;
  #buffer = "";
  #lineQueue: string[] = [];
  #lineWaiter: { resolve: (line: string) => void; reject: (err: Error) => void } | null = null;
  #fatalError: Error | null = null;
  #closed = false;
  #connected = false;
  readonly #signal: AbortSignal;
  readonly #onAbort: () => void;

  #onDataBound: (chunk: Buffer | string) => void;
  #onErrorBound: (err: Error) => void;
  #onCloseBound: () => void;

  constructor(socket: Socket | TLSSocket, signal: AbortSignal) {
    this.#socket = socket;
    this.#signal = signal;

    this.#onDataBound = (chunk) => this.#handleData(chunk);
    this.#onErrorBound = (err) => this.#handleError(err);
    this.#onCloseBound = () => this.#handleClose();

    this.#attachSocketListeners(socket);

    this.#onAbort = () => {
      const err = abortReasonToError(this.#signal.reason);
      this.#fail(err);
      this.#socket.destroy(err);
    };
    this.#signal.addEventListener("abort", this.#onAbort, { once: true });
  }

  markConnected(): void {
    this.#connected = true;
  }

  get socket(): Socket | TLSSocket {
    return this.#socket;
  }

  #attachSocketListeners(sock: Socket | TLSSocket): void {
    sock.on("data", this.#onDataBound);
    sock.on("error", this.#onErrorBound);
    sock.on("close", this.#onCloseBound);
  }

  #detachSocketListeners(sock: Socket | TLSSocket): void {
    sock.off("data", this.#onDataBound);
    sock.off("error", this.#onErrorBound);
    sock.off("close", this.#onCloseBound);
  }

  #handleData(chunk: Buffer | string): void {
    const str = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk;
    this.#buffer += str;
    if (this.#buffer.length > MAX_SMTP_LINE_BUFFER_BYTES) {
      const err = new Error("SMTP server response line exceeded maximum buffer size");
      this.#fail(err);
      this.#socket.destroy(err);
      return;
    }

    while (true) {
      const nlIdx = this.#buffer.indexOf("\n");
      if (nlIdx === -1) break;
      const line = this.#buffer.slice(0, nlIdx).replace(/\r$/, "");
      this.#buffer = this.#buffer.slice(nlIdx + 1);
      if (this.#lineWaiter !== null) {
        const waiter = this.#lineWaiter;
        this.#lineWaiter = null;
        waiter.resolve(line);
      } else {
        this.#lineQueue.push(line);
      }
    }
  }

  #handleError(err: Error): void {
    if (this.#connected) {
      markWebhookErrorAfterConnect(err);
    }
    this.#fail(err);
  }

  #handleClose(): void {
    this.#closed = true;
    this.#fail(new Error("SMTP connection closed unexpectedly"));
  }

  #fail(err: Error): void {
    if (this.#fatalError === null) {
      this.#fatalError = err;
    }
    if (this.#lineWaiter !== null) {
      const waiter = this.#lineWaiter;
      this.#lineWaiter = null;
      waiter.reject(this.#fatalError);
    }
  }

  async #readLine(): Promise<string> {
    if (this.#lineQueue.length > 0) {
      return this.#lineQueue.shift() as string;
    }
    if (this.#fatalError !== null) {
      throw this.#fatalError;
    }
    if (this.#closed) {
      throw new Error("SMTP connection closed");
    }
    if (this.#signal.aborted) {
      throw abortReasonToError(this.#signal.reason);
    }
    return new Promise<string>((resolve, reject) => {
      this.#lineWaiter = { resolve, reject };
    });
  }

  async readResponse(): Promise<SmtpResponse> {
    const lines: string[] = [];
    while (true) {
      const line = await this.#readLine();
      lines.push(line);
      const match = /^(\d{3})([ -]|$)/.exec(line);
      if (!match) {
        throw new Error(`Malformed SMTP response: ${line.slice(0, 120)}`);
      }
      const code = Number.parseInt(match[1] ?? "0", 10);
      const sep = match[2] ?? "";
      if (sep !== "-") {
        return { code, lines };
      }
    }
  }

  async writeRaw(data: string): Promise<void> {
    if (this.#fatalError !== null) throw this.#fatalError;
    if (this.#signal.aborted) throw abortReasonToError(this.#signal.reason);
    await new Promise<void>((resolve, reject) => {
      this.#socket.write(data, "utf8", (err) => {
        if (err) {
          if (this.#connected) markWebhookErrorAfterConnect(err);
          reject(err);
        } else {
          resolve();
        }
      });
    });
  }

  async command(cmd: string): Promise<SmtpResponse> {
    await this.writeRaw(`${cmd}\r\n`);
    return this.readResponse();
  }

  async upgradeToTls(options: { servername?: string; tlsOptions?: SmtpTlsOptions }): Promise<void> {
    const plainSocket = this.#socket;
    this.#detachSocketListeners(plainSocket);
    this.#buffer = "";
    this.#lineQueue = [];

    const tlsSocket = tlsConnect({
      socket: plainSocket,
      ...(options.servername !== undefined && options.servername !== ""
        ? { servername: options.servername }
        : {}),
      rejectUnauthorized: options.tlsOptions?.rejectUnauthorized ?? true,
      ...(options.tlsOptions?.ca !== undefined
        ? { ca: options.tlsOptions.ca as string | Buffer | (string | Buffer)[] }
        : {}),
    });

    this.#socket = tlsSocket;
    this.#attachSocketListeners(tlsSocket);

    await new Promise<void>((resolve, reject) => {
      if (this.#signal.aborted) {
        const err = abortReasonToError(this.#signal.reason);
        tlsSocket.destroy(err);
        reject(err);
        return;
      }
      const onSecure = () => {
        cleanup();
        resolve();
      };
      const onErr = (err: Error) => {
        cleanup();
        markWebhookErrorAfterConnect(err);
        reject(err);
      };
      const onClose = () => {
        cleanup();
        reject(new Error("SMTP TLS handshake failed: connection closed"));
      };
      const onAbort = () => {
        cleanup();
        const err = abortReasonToError(this.#signal.reason);
        tlsSocket.destroy(err);
        reject(err);
      };
      const cleanup = () => {
        tlsSocket.off("secureConnect", onSecure);
        tlsSocket.off("error", onErr);
        tlsSocket.off("close", onClose);
        this.#signal.removeEventListener("abort", onAbort);
      };

      tlsSocket.once("secureConnect", onSecure);
      tlsSocket.once("error", onErr);
      tlsSocket.once("close", onClose);
      this.#signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  destroy(): void {
    this.#signal.removeEventListener("abort", this.#onAbort);
    this.#detachSocketListeners(this.#socket);
    this.#socket.destroy();
  }
}

function expectCode(res: SmtpResponse, expected: readonly number[], step: string): void {
  if (!expected.includes(res.code)) {
    const detail = res.lines[res.lines.length - 1] ?? `code ${res.code}`;
    const err = new Error(`SMTP ${step} rejected (${res.code}): ${detail.slice(0, 200)}`);
    markWebhookErrorAfterConnect(err);
    throw err;
  }
}

function parseEhloCapabilities(lines: readonly string[]): {
  starttls: boolean;
  authPlain: boolean;
  authLogin: boolean;
  hasAuthLine: boolean;
} {
  let starttls = false;
  let authPlain = false;
  let authLogin = false;
  let hasAuthLine = false;
  for (const line of lines) {
    const body = line.replace(/^\d{3}[ -]?/, "").trim();
    const upper = body.toUpperCase();
    if (upper === "STARTTLS" || upper.startsWith("STARTTLS ")) {
      starttls = true;
    }
    if (upper.startsWith("AUTH ") || upper.startsWith("AUTH=")) {
      hasAuthLine = true;
      const tokens = upper.slice(5).split(/[\s=]+/);
      if (tokens.includes("PLAIN")) authPlain = true;
      if (tokens.includes("LOGIN")) authLogin = true;
    }
  }
  return { starttls, authPlain, authLogin, hasAuthLine };
}

/**
 * Zero-dependency IP-pinned SMTP(S) client built directly on `node:net` + `node:tls`.
 *
 * Security properties:
 * - Connects directly to the SSRF-vetted `pinnedAddress` (re-checked at connect time).
 * - Sets TLS SNI `servername` to the original hostname (omitted for IP literals per RFC 6066)
 *   with certificate verification enabled by default (`rejectUnauthorized: true`).
 * - Supports implicit TLS (`smtps://`, default port 465) and opportunistic/mandatory STARTTLS
 *   (`smtp://`, default port 587; `starttls=0` disables upgrade, `starttls=1` requires it).
 * - Supports `AUTH PLAIN` and `AUTH LOGIN` without ever leaking credentials in error messages.
 * - Prevents CR/LF header injection and performs RFC-5321 SMTP dot-stuffing.
 */
export async function sendPinnedSmtpEmail(request: SmtpEmailRequest): Promise<SmtpEmailResponse> {
  const protocol = request.url.protocol;
  if (protocol !== "smtp:" && protocol !== "smtps:") {
    throw new Error(`Unsupported SMTP protocol: ${protocol}`);
  }

  if (request.signal.aborted) {
    throw abortReasonToError(request.signal.reason);
  }

  const allowPrivate = request.allowPrivate ?? false;
  const pinnedIp = request.pinnedAddress.address.trim().replace(/^\[|\]$/g, "");
  const pinnedFamily = isIP(pinnedIp);
  if (pinnedFamily !== 4 && pinnedFamily !== 6) {
    throw new Error("Invalid pinned IP address for SMTP delivery");
  }
  if (isBlockedWebhookIp(pinnedIp, allowPrivate)) {
    const kind = classifyIpAddress(pinnedIp) ?? "disallowed";
    throw new Error(`SMTP connect blocked: ${kind} IP address is disallowed`);
  }

  // Strict header & envelope injection validation BEFORE touching the network.
  assertSafeEnvelopeAddress(request.from, "from");
  if (request.to.length === 0) {
    throw new Error("SMTP delivery requires at least one recipient");
  }
  for (const rcpt of request.to) {
    assertSafeEnvelopeAddress(rcpt, "to");
  }
  assertSafeHeaderValue(request.from, "From");
  for (const rcpt of request.to) {
    assertSafeHeaderValue(rcpt, "To");
  }
  if (request.replyTo !== undefined) {
    assertSafeHeaderValue(request.replyTo, "Reply-To");
  }
  assertSafeHeaderValue(request.subject, "Subject");
  assertSafeHeaderValue(request.messageId, "Message-ID");
  assertSafeHeaderValue(request.date, "Date");
  if (request.taskId !== undefined) {
    assertSafeHeaderValue(request.taskId, "X-Loredesk-Task-Id");
  }

  const isSmtps = protocol === "smtps:";
  const port =
    request.url.port !== "" ? Number.parseInt(request.url.port, 10) : isSmtps ? 465 : 587;
  const bareHost = request.url.hostname.replace(/^\[|\]$/g, "");
  const sniHost = isIP(bareHost) === 0 ? bareHost.replace(/\.+$/, "") : "";

  const socket: Socket | TLSSocket = isSmtps
    ? tlsConnect({
        host: pinnedIp,
        port,
        ...(sniHost !== "" ? { servername: sniHost } : {}),
        rejectUnauthorized: request.tlsOptions?.rejectUnauthorized ?? true,
        ...(request.tlsOptions?.ca !== undefined
          ? { ca: request.tlsOptions.ca as string | Buffer | (string | Buffer)[] }
          : {}),
      })
    : createConnection({
        host: pinnedIp,
        port,
        family: pinnedFamily,
      });

  const conn = new SmtpConnection(socket, request.signal);

  try {
    // Wait for TCP (or implicit TLS) connection to establish before reading greeting.
    await new Promise<void>((resolve, reject) => {
      if (request.signal.aborted) {
        reject(abortReasonToError(request.signal.reason));
        return;
      }
      const connectEvent = isSmtps ? "secureConnect" : "connect";
      const onConnect = () => {
        cleanup();
        conn.markConnected();
        resolve();
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };
      const onAbort = () => {
        cleanup();
        reject(abortReasonToError(request.signal.reason));
      };
      const cleanup = () => {
        socket.off(connectEvent, onConnect);
        socket.off("error", onError);
        request.signal.removeEventListener("abort", onAbort);
      };
      socket.once(connectEvent, onConnect);
      socket.once("error", onError);
      request.signal.addEventListener("abort", onAbort, { once: true });
    });

    const greeting = await conn.readResponse();
    expectCode(greeting, [220], "greeting");

    let ehlo = await conn.command("EHLO loredesk.local");
    expectCode(ehlo, [250], "EHLO");
    let caps = parseEhloCapabilities(ehlo.lines);

    if (!isSmtps) {
      const starttlsParam = request.url.searchParams.get("starttls");
      if (starttlsParam === "1" && !caps.starttls) {
        const err = new Error(
          "SMTP server does not advertise STARTTLS (required because starttls=1)",
        );
        markWebhookErrorAfterConnect(err);
        throw err;
      }
      if (caps.starttls && starttlsParam !== "0") {
        const startTlsRes = await conn.command("STARTTLS");
        expectCode(startTlsRes, [220], "STARTTLS");
        await conn.upgradeToTls({
          ...(sniHost !== "" ? { servername: sniHost } : {}),
          ...(request.tlsOptions !== undefined ? { tlsOptions: request.tlsOptions } : {}),
        });
        ehlo = await conn.command("EHLO loredesk.local");
        expectCode(ehlo, [250], "EHLO after STARTTLS");
        caps = parseEhloCapabilities(ehlo.lines);
      }
    }

    if (request.url.username !== "" || request.url.password !== "") {
      const username = decodeCredential(request.url.username);
      const password = decodeCredential(request.url.password);
      if (caps.authPlain || !caps.hasAuthLine || !caps.authLogin) {
        const token = Buffer.from(`\0${username}\0${password}`, "utf8").toString("base64");
        const authRes = await conn.command(`AUTH PLAIN ${token}`);
        if (authRes.code !== 235) {
          const err = new Error(`SMTP AUTH PLAIN failed (${authRes.code})`);
          markWebhookErrorAfterConnect(err);
          throw err;
        }
      } else {
        const authInit = await conn.command("AUTH LOGIN");
        if (authInit.code !== 334) {
          const err = new Error(`SMTP AUTH LOGIN failed (${authInit.code})`);
          markWebhookErrorAfterConnect(err);
          throw err;
        }
        const userRes = await conn.command(Buffer.from(username, "utf8").toString("base64"));
        if (userRes.code !== 334) {
          const err = new Error(`SMTP AUTH LOGIN username rejected (${userRes.code})`);
          markWebhookErrorAfterConnect(err);
          throw err;
        }
        const passRes = await conn.command(Buffer.from(password, "utf8").toString("base64"));
        if (passRes.code !== 235) {
          const err = new Error(`SMTP AUTH LOGIN failed (${passRes.code})`);
          markWebhookErrorAfterConnect(err);
          throw err;
        }
      }
    }

    const mailFromRes = await conn.command(`MAIL FROM:<${request.from}>`);
    expectCode(mailFromRes, [250], "MAIL FROM");

    for (const rcpt of request.to) {
      const rcptRes = await conn.command(`RCPT TO:<${rcpt}>`);
      expectCode(rcptRes, [250, 251], "RCPT TO");
    }

    const dataInit = await conn.command("DATA");
    expectCode(dataInit, [354], "DATA");

    const rfcPayload = buildRfc5322Payload(request);
    await conn.writeRaw(rfcPayload);
    const dataDone = await conn.readResponse();
    expectCode(dataDone, [250], "DATA commit");

    // Best-effort QUIT; do not fail an already-accepted message if the peer closes early.
    try {
      await conn.command("QUIT");
    } catch {
      // Ignore post-commit QUIT errors.
    }

    return { status: dataDone.code, messageId: request.messageId };
  } finally {
    conn.destroy();
  }
}
