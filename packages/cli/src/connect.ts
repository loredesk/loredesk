import { realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { Storage } from "@loredesk/core";

export const CONNECT_PROBE_TIMEOUT_MS = 1500;

export type TokenVerificationResult = "ok" | "unauthorized" | "inconclusive";

export interface ConnectSnippets {
  claudeCode: string;
  codex: string;
  cursor: string;
  custom: string;
}

export interface ConnectOutput {
  actor: string;
  mode: "local" | "remote";
  url: string | null;
  mcpUrl: string | null;
  token: string | null;
  tokenIssued: boolean;
  snippets: ConnectSnippets;
}

export function normalizeBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed === "") {
    throw new Error("Invalid --url: URL must not be empty");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid --url '${rawUrl}': expected an http:// or https:// base URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Invalid --url '${rawUrl}': protocol must be http: or https:`);
  }
  return trimmed.replace(/\/+$/, "");
}

function quoteShellArg(arg: string): string {
  if (/^[a-zA-Z0-9_./:@=-]+$/.test(arg)) return arg;
  return JSON.stringify(arg);
}

/**
 * Compares the database path this CLI command would open against the path
 * reported by a running desk's `/api/v1/health`.
 * `:memory:` never matches any database path (two processes never share an in-memory DB).
 * When both paths exist on disk, resolves symlinks via `realpath` and checks `stat`
 * (`dev` + `ino`) so symlinked files/parent directories and case-insensitive filesystems
 * do not trigger false mismatches.
 */
export async function isSameDatabasePath(
  localDbPath: string,
  serverDbPath: string,
): Promise<boolean> {
  if (localDbPath === ":memory:" || serverDbPath === ":memory:") {
    return false;
  }
  const resolvedLocal = resolve(localDbPath);
  const resolvedServer = resolve(serverDbPath);
  if (resolvedLocal === resolvedServer) {
    return true;
  }
  try {
    const [realLocal, realServer] = await Promise.all([
      realpath(resolvedLocal),
      realpath(resolvedServer),
    ]);
    if (realLocal === realServer) {
      return true;
    }
  } catch {
    // Fall through to stat check (or return false if either file does not exist).
  }
  try {
    const [statLocal, statServer] = await Promise.all([
      stat(resolvedLocal, { bigint: true }),
      stat(resolvedServer, { bigint: true }),
    ]);
    return (
      statLocal.ino !== 0n && statLocal.dev === statServer.dev && statLocal.ino === statServer.ino
    );
  } catch {
    return false;
  }
}

/**
 * Verifies a newly issued Bearer token against `<baseUrl>/api/v1/orient` without following redirects
 * (cross-origin redirects strip `Authorization` and would produce a false 401).
 * Returns `"ok"` on HTTP 2xx, `"unauthorized"` on HTTP 401 (token is not in the desk's database),
 * or `"inconclusive"` on 3xx, 403, 404, 5xx, network errors, or timeouts.
 */
export async function verifyConnectToken(
  baseUrl: string,
  token: string,
  timeoutMs: number = CONNECT_PROBE_TIMEOUT_MS,
): Promise<TokenVerificationResult> {
  const base = baseUrl.replace(/\/+$/, "");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetch(`${base}/api/v1/orient`, {
      method: "GET",
      headers: {
        authorization: `Bearer ${token}`,
      },
      redirect: "manual",
      signal: controller.signal,
    });
    await res.body?.cancel().catch(() => {});
    if (res.status >= 200 && res.status < 300) {
      return "ok";
    }
    if (res.status === 401) {
      return "unauthorized";
    }
    return "inconclusive";
  } catch {
    return "inconclusive";
  } finally {
    clearTimeout(timer);
  }
}

export function formatDbMismatchError(options: {
  actor: string;
  baseUrl: string;
  localDbPath: string;
  serverDbPath: string;
  rotate?: boolean;
  role?: string;
}): string {
  if (options.serverDbPath === ":memory:") {
    return `Database mismatch: the desk at ${options.baseUrl} uses ${options.serverDbPath}, but this command would open ${options.localDbPath}. Run the desk with a file-backed database and run 'loredesk connect' on the desk host with --db <path>.`;
  }
  const flags: string[] = [
    "--url",
    quoteShellArg(options.baseUrl),
    "--db",
    quoteShellArg(options.serverDbPath),
  ];
  if (options.rotate) flags.push("--rotate");
  if (options.role !== undefined) flags.push("--role", quoteShellArg(options.role));
  return `Database mismatch: the desk at ${options.baseUrl} uses ${options.serverDbPath}, but this command would open ${options.localDbPath}. Run 'loredesk connect ${quoteShellArg(options.actor)} ${flags.join(" ")}' on the desk host instead.`;
}

/**
 * All schema columns that reference `actors(id)` (FK, including ON DELETE CASCADE)
 * or record an actor id without an FK constraint. Checked before deleting an actor
 * row created by a failed `connect --url` run so rollback never fails with an FK error
 * or cascades away concurrently granted roles.
 */
const ACTOR_REFERENCE_CHECKS: readonly { table: string; column: string }[] = [
  { table: "concepts", column: "author" },
  { table: "concept_revisions", column: "content_author" },
  { table: "changes", column: "actor" },
  { table: "tags", column: "created_by" },
  { table: "projects", column: "owner" },
  { table: "tasks", column: "assignee" },
  { table: "tasks", column: "created_by" },
  { table: "tasks", column: "lease_owner" },
  { table: "events", column: "actor" },
  { table: "events", column: "lease_owner" },
  { table: "scratch", column: "actor" },
  { table: "scratch_promotions", column: "actor" },
  { table: "sleeps", column: "actor" },
  { table: "actor_roles", column: "actor" },
  { table: "webhooks", column: "created_by" },
  { table: "acl", column: "actor" },
];

export type RollbackConnectTokenResult = "rolled_back" | "skipped_concurrent_change";
export type RollbackConnectTokenStatus = RollbackConnectTokenResult | "failed";

/**
 * Conditionally rolls back a token write performed by `connect --url` after HTTP 401
 * verification failure, inside a single `BEGIN IMMEDIATE` transaction.
 *
 * - Compares the actor's current `token_hash` against `issuedTokenHash`; if the actor row
 *   is missing or another process already rotated or replaced it, leaves the row untouched
 *   and returns `"skipped_concurrent_change"`.
 * - If the actor existed before this run, restores only `token_hash` (never touching
 *   `name`, roles, or other columns) and returns `"rolled_back"`.
 * - If this run created the actor row, deletes it only when nothing references it;
 *   otherwise keeps the row and clears `token_hash` to `NULL`, returning `"rolled_back"`.
 */
export async function rollbackConnectToken(
  storage: Storage,
  options: {
    actorId: string;
    issuedTokenHash: string;
    previousActor: { token_hash: string | null } | undefined;
  },
): Promise<RollbackConnectTokenResult> {
  const { actorId, issuedTokenHash, previousActor } = options;

  return await storage.transaction(async (tx): Promise<RollbackConnectTokenResult> => {
    const current = await tx.get<{ token_hash: string | null }>(
      "SELECT token_hash FROM actors WHERE id = ?",
      [actorId],
    );
    if (!current || current.token_hash !== issuedTokenHash) {
      return "skipped_concurrent_change";
    }

    if (previousActor !== undefined) {
      await tx.run("UPDATE actors SET token_hash = ? WHERE id = ? AND token_hash = ?", [
        previousActor.token_hash,
        actorId,
        issuedTokenHash,
      ]);
      return "rolled_back";
    }

    let referenced = false;
    for (const { table, column } of ACTOR_REFERENCE_CHECKS) {
      const ref = await tx.get<{ hit: number }>(
        `SELECT 1 AS hit FROM ${table} WHERE ${column} = ? LIMIT 1`,
        [actorId],
      );
      if (ref !== undefined) {
        referenced = true;
        break;
      }
    }

    if (referenced) {
      await tx.run("UPDATE actors SET token_hash = NULL WHERE id = ? AND token_hash = ?", [
        actorId,
        issuedTokenHash,
      ]);
    } else {
      await tx.run("DELETE FROM actors WHERE id = ? AND token_hash = ?", [
        actorId,
        issuedTokenHash,
      ]);
    }
    return "rolled_back";
  });
}

export function formatRejectedTokenError(options: {
  actor: string;
  baseUrl: string;
  localDbPath: string;
  rotate?: boolean;
  rotated?: boolean;
  role?: string;
  createdDbFile?: boolean;
  rollbackStatus?: RollbackConnectTokenStatus;
}): string {
  const flags: string[] = ["--url", quoteShellArg(options.baseUrl), "--db", "<desk-db-path>"];
  if (options.rotate) flags.push("--rotate");
  if (options.role !== undefined) flags.push("--role", quoteShellArg(options.role));
  const rollbackStatus = options.rollbackStatus ?? "rolled_back";
  let rollbackSummary: string;
  switch (rollbackStatus) {
    case "rolled_back":
      rollbackSummary = options.createdDbFile
        ? "the local change was rolled back"
        : `the local change in ${options.localDbPath} was rolled back`;
      break;
    case "skipped_concurrent_change":
      rollbackSummary = options.createdDbFile
        ? "the local rollback was skipped because the actor's token was changed concurrently and was left as is"
        : `the local rollback in ${options.localDbPath} was skipped because the actor's token was changed concurrently and was left as is`;
      break;
    case "failed":
      rollbackSummary = options.createdDbFile
        ? "the local rollback failed"
        : `the local rollback in ${options.localDbPath} failed`;
      break;
  }
  const rollbackNote = options.createdDbFile
    ? `${rollbackSummary}; this run created the local database at ${options.localDbPath} (you may remove it if unused)`
    : rollbackSummary;
  const rotateFailureNote =
    rollbackStatus === "failed" && options.rotated
      ? " The previous token no longer works because it was already replaced by the rotation, and the new token was rejected, so this actor currently has no working token until you re-run connect on the desk host."
      : "";
  return `Token issued in ${options.localDbPath} was rejected by ${options.baseUrl} (HTTP 401), so it was issued in a different database than the running desk (${rollbackNote}).${rotateFailureNote} Run 'loredesk connect ${quoteShellArg(options.actor)} ${flags.join(" ")}' on the desk host with the desk's --db.`;
}

export function formatUnverifiedDbNote(options: {
  baseUrl: string;
  localDbPath: string;
  tokenIssued: boolean;
}): string {
  if (options.tokenIssued) {
    return `note: could not verify that ${options.baseUrl} uses the local database ${options.localDbPath}; the token was issued in ${options.localDbPath}. If the desk uses another database, requests with this token fail with 401. Run 'loredesk connect' on the desk host with the desk's --db.`;
  }
  return `note: could not verify that ${options.baseUrl} uses the local database ${options.localDbPath}; no new token was issued (checked ${options.localDbPath}). If the desk uses another database, requests with tokens from ${options.localDbPath} fail with 401. Run 'loredesk connect' on the desk host with the desk's --db.`;
}

/**
 * Resolves whether an explicit `--db` / `LOREDESK_DB` points to a non-default database file.
 * Returns the absolute path when non-default, or `undefined` when using the default `./lore.db`.
 */
export function resolveCustomDbPath(explicitDb: string | undefined): string | undefined {
  if (explicitDb === undefined || explicitDb.trim() === "" || explicitDb === ":memory:") {
    return undefined;
  }
  const resolved = resolve(explicitDb);
  if (resolved === resolve("./lore.db")) {
    return undefined;
  }
  return resolved;
}

export function buildLocalConnectOutput(options: {
  actor: string;
  customDbPath?: string;
}): ConnectOutput {
  const mcpArgs = ["-y", "loredesk", "mcp", "--as", options.actor];
  if (options.customDbPath !== undefined) {
    mcpArgs.push("--db", options.customDbPath);
  }
  const stdioCmd = ["npx", ...mcpArgs.map(quoteShellArg)].join(" ");

  const cursorConfig = {
    mcpServers: {
      loredesk: {
        command: "npx",
        args: mcpArgs,
      },
    },
  };

  return {
    actor: options.actor,
    mode: "local",
    url: null,
    mcpUrl: null,
    token: null,
    tokenIssued: false,
    snippets: {
      claudeCode: `claude mcp add loredesk -- ${stdioCmd}`,
      codex: `codex mcp add loredesk -- ${stdioCmd}`,
      cursor: JSON.stringify(cursorConfig),
      custom: stdioCmd,
    },
  };
}

export function buildRemoteConnectOutput(options: {
  actor: string;
  url: string;
  token: string | null;
  tokenIssued: boolean;
}): ConnectOutput {
  const baseUrl = normalizeBaseUrl(options.url);
  const mcpUrl = `${baseUrl}/mcp`;
  const tokenDisplay = options.token ?? "<token>";

  const claudeCode = `claude mcp add --transport http loredesk ${mcpUrl} --header "Authorization: Bearer ${tokenDisplay}"`;
  const codex = [
    "[mcp_servers.loredesk]",
    `url = "${mcpUrl}"`,
    'bearer_token_env_var = "LOREDESK_TOKEN"',
  ].join("\n");
  const cursor = JSON.stringify({
    mcpServers: {
      loredesk: {
        url: mcpUrl,
        headers: {
          Authorization: `Bearer \${env:LOREDESK_TOKEN}`,
        },
      },
    },
  });
  const custom = [
    `export LOREDESK_URL=${baseUrl}`,
    `export LOREDESK_TOKEN=${tokenDisplay}`,
    "",
    "# REST API",
    `curl -H "Authorization: Bearer $LOREDESK_TOKEN" ${baseUrl}/api/v1/orient`,
    "",
    "# MCP Streamable HTTP",
    `# Endpoint: ${mcpUrl}`,
    "# Header:   Authorization: Bearer $LOREDESK_TOKEN",
    "",
    "# MCP stdio proxy",
    `npx -y loredesk mcp --url ${baseUrl} --token $LOREDESK_TOKEN`,
  ].join("\n");

  return {
    actor: options.actor,
    mode: "remote",
    url: baseUrl,
    mcpUrl,
    token: options.token,
    tokenIssued: options.tokenIssued,
    snippets: {
      claudeCode,
      codex,
      cursor,
      custom,
    },
  };
}

function indentBlock(text: string, prefix = "  "): string {
  return text
    .split("\n")
    .map((line) => (line === "" ? "" : `${prefix}${line}`))
    .join("\n");
}

export function formatConnectText(
  output: ConnectOutput,
  options: { rotated?: boolean } = {},
): string {
  const lines: string[] = [];

  if (output.mode === "local") {
    lines.push(`Connect ${output.actor} (local stdio):`, "");
    lines.push("Claude Code:", `  ${output.snippets.claudeCode}`, "");
    lines.push("Codex:", `  ${output.snippets.codex}`, "");
    lines.push(
      "Cursor (.cursor/mcp.json or ~/.cursor/mcp.json):",
      `  ${output.snippets.cursor}`,
      "",
    );
    lines.push("Custom runtime:", `  ${output.snippets.custom}`, "");
    lines.push(
      `For a network or shared desk, run: loredesk connect ${output.actor} --url <base-url>`,
      "",
    );
    return lines.join("\n");
  }

  lines.push(`Connect ${output.actor} to ${output.url ?? ""}:`, "");

  if (output.tokenIssued && output.token !== null) {
    if (options.rotated) {
      lines.push("Rotated token (previous token is now invalid).");
    }
    lines.push(`Token: ${output.token}  (shown once — save it now)`);
    lines.push(`  export LOREDESK_TOKEN=${output.token}`, "");
  } else {
    lines.push(`Actor ${output.actor} already has a token. Tokens are only shown at creation.`);
    lines.push("Pass --rotate to issue a new token (this invalidates the old token):", "");
    lines.push(`  loredesk connect ${output.actor} --url ${output.url ?? ""} --rotate`, "");
  }

  lines.push("Claude Code:", `  ${output.snippets.claudeCode}`, "");
  lines.push("Codex (~/.codex/config.toml):", indentBlock(output.snippets.codex), "");
  lines.push("Cursor (.cursor/mcp.json or ~/.cursor/mcp.json):", `  ${output.snippets.cursor}`, "");
  lines.push("Custom runtime:", indentBlock(output.snippets.custom), "");

  return lines.join("\n");
}
