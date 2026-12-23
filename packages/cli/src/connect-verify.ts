import { type ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { openDesk } from "@loredesk/core";
import { createMcpServer } from "@loredesk/server";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

export const DEFAULT_LOCAL_VERIFY_TIMEOUT_MS = 8000;
export const DEFAULT_REMOTE_VERIFY_TIMEOUT_MS = 5000;
export const MCP_VERIFY_PROTOCOL_VERSION = "2024-11-05";

export interface ConnectVerificationResult {
  status: "ok" | "skipped" | "failed";
  transport: "stdio" | "http" | null;
  protocolVersion: string | null;
  serverName: string | null;
  serverVersion: string | null;
  reason: string | null;
}

export interface VerifyLocalMcpOptions {
  actor: string;
  dbPath: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  clientVersion?: string;
  /** Optional override for resolved CLI binary path (primarily for tests). */
  binPath?: string | null | undefined;
}

export interface VerifyRemoteMcpOptions {
  mcpUrl: string;
  token?: string | null | undefined;
  timeoutMs?: number;
  clientVersion?: string;
  fetchFn?: typeof globalThis.fetch;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function failedVerification(
  transport: "stdio" | "http" | null,
  reason: string,
): ConnectVerificationResult {
  return {
    status: "failed",
    transport,
    protocolVersion: null,
    serverName: null,
    serverVersion: null,
    reason,
  };
}

function buildInitializeRequest(clientVersion: string): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: MCP_VERIFY_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: {
        name: "loredesk-connect",
        version: clientVersion,
      },
    },
  };
}

const INITIALIZED_NOTIFICATION = {
  jsonrpc: "2.0",
  method: "notifications/initialized",
};

function validateInitializeResponse(
  msg: Record<string, unknown>,
  transport: "stdio" | "http",
): ConnectVerificationResult {
  if (isPlainObject(msg.error)) {
    const errMessage =
      typeof msg.error.message === "string" ? msg.error.message : JSON.stringify(msg.error);
    return failedVerification(transport, `JSON-RPC error: ${errMessage}`);
  }
  if (!isPlainObject(msg.result)) {
    return failedVerification(transport, "Missing 'result' in MCP initialize response");
  }
  const protocolVersion = msg.result.protocolVersion;
  if (typeof protocolVersion !== "string" || protocolVersion.trim() === "") {
    return failedVerification(
      transport,
      "Missing or invalid 'result.protocolVersion' in MCP initialize response",
    );
  }
  const serverInfo = msg.result.serverInfo;
  if (
    !isPlainObject(serverInfo) ||
    typeof serverInfo.name !== "string" ||
    serverInfo.name.trim() === ""
  ) {
    return failedVerification(
      transport,
      "Missing or invalid 'result.serverInfo.name' in MCP initialize response",
    );
  }
  const serverVersion =
    typeof serverInfo.version === "string" && serverInfo.version.trim() !== ""
      ? serverInfo.version
      : null;

  return {
    status: "ok",
    transport,
    protocolVersion,
    serverName: serverInfo.name,
    serverVersion,
    reason: null,
  };
}

export function resolveCliBinPath(): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  const adjacent = join(here, "bin.js");
  if (existsSync(adjacent)) {
    return adjacent;
  }
  const builtFromSrc = resolve(here, "..", "dist", "bin.js");
  if (existsSync(builtFromSrc)) {
    return builtFromSrc;
  }
  return null;
}

async function terminateChildCleanly(
  child: ChildProcess,
  options: { alreadyClosed: () => boolean; gracefulWaitMs?: number },
): Promise<void> {
  if (options.alreadyClosed() || child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  await new Promise<void>((resolveWait) => {
    let settled = false;
    let sigtermTimer: ReturnType<typeof setTimeout> | undefined;
    let sigkillTimer: ReturnType<typeof setTimeout> | undefined;

    const done = () => {
      if (settled) return;
      settled = true;
      if (sigtermTimer !== undefined) clearTimeout(sigtermTimer);
      if (sigkillTimer !== undefined) clearTimeout(sigkillTimer);
      child.off("close", done);
      child.off("exit", done);
      resolveWait();
    };

    child.once("close", done);
    child.once("exit", done);

    const sendSigterm = () => {
      if (settled) return;
      try {
        child.kill("SIGTERM");
      } catch {
        done();
        return;
      }
      sigkillTimer = setTimeout(() => {
        if (settled) return;
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore ESRCH if already exited.
        }
        // Final safety net in case 'close' never fires.
        setTimeout(done, 250).unref?.();
      }, 1500);
      sigkillTimer.unref?.();
    };

    const gracefulWaitMs = options.gracefulWaitMs ?? 0;
    if (gracefulWaitMs > 0) {
      sigtermTimer = setTimeout(sendSigterm, gracefulWaitMs);
      sigtermTimer.unref?.();
    } else {
      sendSigterm();
    }
  });
}

async function verifyLocalViaSubprocess(
  binPath: string,
  options: VerifyLocalMcpOptions,
  timeoutMs: number,
  clientVersion: string,
): Promise<ConnectVerificationResult> {
  const childEnv: NodeJS.ProcessEnv = { ...(options.env ?? process.env) };
  delete childEnv.LOREDESK_URL;
  delete childEnv.LOREDESK_TOKEN;
  delete childEnv.LOREDESK_REQUIRE_TOKEN;
  delete childEnv.LOREDESK_PUBLIC_READ;

  const child = spawn(
    process.execPath,
    [binPath, "mcp", "--as", options.actor, "--db", options.dbPath],
    {
      stdio: ["pipe", "pipe", "pipe"],
      env: childEnv,
    },
  );

  let closed = false;
  let stderrText = "";
  let stdoutBuffer = "";

  const result = await new Promise<ConnectVerificationResult>((resolveResult) => {
    let settled = false;

    const finish = (outcome: ConnectVerificationResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.off("data", onStdout);
      child.stderr?.off("data", onStderr);
      child.off("error", onError);
      child.off("close", onClose);
      resolveResult(outcome);
    };

    const timer = setTimeout(() => {
      const stderrDetail = stderrText.trim() !== "" ? `: ${stderrText.trim()}` : "";
      finish(
        failedVerification(
          "stdio",
          `MCP initialize handshake timed out after ${timeoutMs}ms${stderrDetail}`,
        ),
      );
    }, timeoutMs);
    timer.unref?.();

    const onStderr = (chunk: Buffer | string) => {
      if (stderrText.length < 2000) {
        stderrText += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      }
    };

    const onStdout = (chunk: Buffer | string) => {
      stdoutBuffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      let newlineIdx = stdoutBuffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = stdoutBuffer.slice(0, newlineIdx).trim();
        stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
        if (line !== "") {
          let parsed: unknown;
          try {
            parsed = JSON.parse(line);
          } catch {
            parsed = undefined;
          }
          if (isPlainObject(parsed) && parsed.id === 1) {
            const validated = validateInitializeResponse(parsed, "stdio");
            try {
              child.stdin?.write(`${JSON.stringify(INITIALIZED_NOTIFICATION)}\n`);
              child.stdin?.end();
            } catch {
              // Ignore write errors if child already closed stdin.
            }
            finish(validated);
            return;
          }
        }
        newlineIdx = stdoutBuffer.indexOf("\n");
      }
    };

    const onError = (error: Error) => {
      finish(failedVerification("stdio", `Failed to spawn MCP process: ${error.message}`));
    };

    const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      closed = true;
      const detail = stderrText.trim();
      const suffix = detail !== "" ? `: ${detail}` : "";
      const exitDesc =
        signal !== null ? `signal ${signal}` : `exit code ${code !== null ? String(code) : "null"}`;
      finish(
        failedVerification(
          "stdio",
          `MCP server closed before completing initialize (${exitDesc})${suffix}`,
        ),
      );
    };

    child.stdout?.on("data", onStdout);
    child.stderr?.on("data", onStderr);
    child.once("error", onError);
    child.once("close", onClose);

    try {
      child.stdin?.write(`${JSON.stringify(buildInitializeRequest(clientVersion))}\n`);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      finish(failedVerification("stdio", `Failed to write initialize request: ${reason}`));
    }
  });

  // Always close stdin and wait for the child to exit cleanly so no orphan process remains.
  try {
    child.stdin?.end();
  } catch {
    // Ignore already-ended stdin.
  }
  await terminateChildCleanly(child, {
    alreadyClosed: () => closed,
    gracefulWaitMs: result.status === "ok" ? 500 : 0,
  });

  return result;
}

async function verifyLocalInProcess(
  options: VerifyLocalMcpOptions,
  timeoutMs: number,
  clientVersion: string,
): Promise<ConnectVerificationResult> {
  const clientToServer = new PassThrough();
  const serverToClient = new PassThrough();

  let desk: Awaited<ReturnType<typeof openDesk>> | undefined;
  let server: ReturnType<typeof createMcpServer> | undefined;

  try {
    desk = await openDesk({ path: options.dbPath });
    server = createMcpServer({ desk, actor: options.actor });
    const transport = new StdioServerTransport(clientToServer, serverToClient);
    await server.connect(transport);

    return await new Promise<ConnectVerificationResult>((resolveResult) => {
      let settled = false;
      let buffer = "";

      const finish = (outcome: ConnectVerificationResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        serverToClient.off("data", onData);
        serverToClient.off("error", onError);
        serverToClient.off("close", onClose);
        resolveResult(outcome);
      };

      const timer = setTimeout(() => {
        finish(
          failedVerification("stdio", `MCP initialize handshake timed out after ${timeoutMs}ms`),
        );
      }, timeoutMs);
      timer.unref?.();

      const onData = (chunk: Buffer | string) => {
        buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        let newlineIdx = buffer.indexOf("\n");
        while (newlineIdx !== -1) {
          const line = buffer.slice(0, newlineIdx).trim();
          buffer = buffer.slice(newlineIdx + 1);
          if (line !== "") {
            let parsed: unknown;
            try {
              parsed = JSON.parse(line);
            } catch {
              parsed = undefined;
            }
            if (isPlainObject(parsed) && parsed.id === 1) {
              const validated = validateInitializeResponse(parsed, "stdio");
              clientToServer.write(`${JSON.stringify(INITIALIZED_NOTIFICATION)}\n`);
              clientToServer.end();
              finish(validated);
              return;
            }
          }
          newlineIdx = buffer.indexOf("\n");
        }
      };

      const onError = (error: Error) => {
        finish(failedVerification("stdio", `In-process MCP stream error: ${error.message}`));
      };

      const onClose = () => {
        finish(failedVerification("stdio", "In-process MCP stream closed before initialize"));
      };

      serverToClient.on("data", onData);
      serverToClient.once("error", onError);
      serverToClient.once("close", onClose);

      clientToServer.write(`${JSON.stringify(buildInitializeRequest(clientVersion))}\n`);
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return failedVerification("stdio", `In-process MCP verification failed: ${reason}`);
  } finally {
    await server?.close().catch(() => {});
    clientToServer.destroy();
    serverToClient.destroy();
    await desk?.close().catch(() => {});
  }
}

export async function verifyLocalMcpHandshake(
  options: VerifyLocalMcpOptions,
): Promise<ConnectVerificationResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCAL_VERIFY_TIMEOUT_MS;
  const clientVersion = options.clientVersion ?? "0.7.4";
  const binPath = options.binPath !== undefined ? options.binPath : resolveCliBinPath();

  if (binPath !== null && existsSync(binPath)) {
    return await verifyLocalViaSubprocess(binPath, options, timeoutMs, clientVersion);
  }
  return await verifyLocalInProcess(options, timeoutMs, clientVersion);
}

function parseRemoteJsonRpcInitialize(
  rawBody: string,
  contentType: string,
): Record<string, unknown> | undefined {
  const trimmed = rawBody.trim();
  if (trimmed === "") return undefined;

  const tryParse = (candidate: string): Record<string, unknown> | undefined => {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      return isPlainObject(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  };

  if (contentType.toLowerCase().includes("text/event-stream") || !trimmed.startsWith("{")) {
    const blocks = trimmed.split(/\r?\n\r?\n/);
    for (const block of blocks) {
      const dataLines: string[] = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).replace(/^ /, ""));
        }
      }
      if (dataLines.length === 0) continue;
      const parsed = tryParse(dataLines.join("\n").trim());
      if (parsed !== undefined && parsed.id === 1) {
        return parsed;
      }
    }
  }

  const parsed = tryParse(trimmed);
  if (parsed !== undefined && parsed.id === 1) {
    return parsed;
  }
  return undefined;
}

export async function verifyRemoteMcpHandshake(
  options: VerifyRemoteMcpOptions,
): Promise<ConnectVerificationResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_REMOTE_VERIFY_TIMEOUT_MS;
  const clientVersion = options.clientVersion ?? "0.7.4";
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const trimmedToken = options.token?.trim();
  const hasToken = trimmedToken !== undefined && trimmedToken !== "";

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (hasToken) {
    headers.Authorization = `Bearer ${trimmedToken}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    const res = await fetchFn(options.mcpUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(buildInitializeRequest(clientVersion)),
      redirect: "manual",
      signal: controller.signal,
    });

    if (res.status === 401 && !hasToken) {
      await res.body?.cancel().catch(() => {});
      return {
        status: "skipped",
        transport: "http",
        protocolVersion: null,
        serverName: null,
        serverVersion: null,
        reason: "no bearer token available to verify authenticated /mcp endpoint",
      };
    }

    const contentType = res.headers.get("content-type") ?? "";
    const text = await res.text();

    if (res.status < 200 || res.status >= 300) {
      return failedVerification("http", `HTTP ${res.status} from ${options.mcpUrl}`);
    }

    const parsed = parseRemoteJsonRpcInitialize(text, contentType);
    if (parsed === undefined) {
      return failedVerification(
        "http",
        `Invalid JSON-RPC/SSE initialize response from ${options.mcpUrl}`,
      );
    }

    return validateInitializeResponse(parsed, "http");
  } catch (error) {
    const reason =
      error instanceof Error && error.name === "AbortError"
        ? `MCP initialize handshake timed out after ${timeoutMs}ms`
        : error instanceof Error
          ? error.message
          : String(error);
    return failedVerification("http", reason);
  } finally {
    clearTimeout(timer);
  }
}
