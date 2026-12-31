import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { existsSync, type Stats, statSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { dirname, resolve } from "node:path";
import { createClient, LoredeskClientError } from "@loredesk/client";
import {
  type ActorRole,
  type AgentCoordinationOutput,
  ANONYMOUS_ACL_ACTOR,
  createEmbeddingProviderFromEnv,
  DEFAULT_CONCEPT_TYPE,
  type Desk,
  detectImportSource,
  detectWebhookChannel,
  exportBundle,
  type GitSyncConfigInput,
  type GitSyncConfigSummary,
  type GitSyncRunResult,
  hashActorToken,
  type ImportExistingStrategy,
  type ImportResult,
  importBundle,
  importFiles,
  importFrom,
  isActorRole,
  isLoredeskError,
  LocalVaultStore,
  LoredeskError,
  openDesk,
  parseActorId,
  parseSleepDuration,
  type RestTaskApproveClosureBody,
  type RestTaskDismissClosureBody,
  type RestTaskDoneBody,
  type RestTaskHandoffBody,
  type RetentionStatus,
  type RetentionSummary,
  readDeskIdFromFile,
  type SearchInput,
  type SleepStatus,
  stripUndefined,
  type TaskApproveClosureOutput,
  type TaskCompleteHumanOutput,
  type TaskDismissClosureOutput,
  type TaskHandoffResult,
  type TaskReorderResult,
  type ToolOutput,
  validateAclAccess,
  validateConceptId,
  validateDeskTimezone,
  type WebhookChannel,
  type WebhookDnsLookup,
  type WebhookFilterMode,
  type WebhookKind,
  type WriteInput,
} from "@loredesk/core";
import {
  type AuthMode,
  compareSemver,
  DEFAULT_LOCAL_ACTOR,
  detectInstallMethod,
  type ExecFileLike,
  isLoopbackHost,
  isUnspecifiedHost,
  isValidSemver,
  parseGitSyncBoolEnv,
  parseWebhookAllowPrivateEnv,
  probeServerInfo,
  type SleepRunner,
  SystemUpdateService,
  startNodeServer,
  startStdioMcp,
} from "@loredesk/server";
import {
  collectSleeperSecrets,
  createHttpDeskAdapter,
  createLocalDeskAdapter,
  createSleeperHttpClient,
  formatSleeperRunReport,
  redactSleeperSecrets,
  resolveProviderConfig,
  runSleepCycle,
  SleeperConfigError,
  SleeperProviderError,
  startSleeperLoop,
} from "loredesk-sleeper";
import { type CliConfig, type ParsedCli, parseCliArgs } from "./args.js";
import { normalizeCloneBundleUrl, resolveCloneSource } from "./clone.js";
import {
  buildLocalConnectOutput,
  buildRemoteConnectOutput,
  CONNECT_PROBE_TIMEOUT_MS,
  formatConnectText,
  formatDbMismatchError,
  formatRejectedTokenError,
  formatUnverifiedDbNote,
  normalizeBaseUrl,
  type RollbackConnectTokenStatus,
  resolveCustomDbPath,
  rollbackConnectToken,
  verifyConnectToken,
} from "./connect.js";
import {
  applyConnectSetup,
  CONNECT_CLIENT_IDS,
  type ConnectClientId,
  type ConnectClientTargetPlan,
  type ConnectSetupResult,
  checkConnectStatus,
  createConnectEnvironment,
  detectConnectClients,
  formatConnectSetupText,
  formatConnectStatusText,
  getDefaultActorForClient,
  parseConnectClients,
  tryParseConnectClient,
} from "./connect-setup.js";
import { verifyLocalMcpHandshake, verifyRemoteMcpHandshake } from "./connect-verify.js";
import {
  collectDiagnosticSecrets,
  formatDeskDoctorText,
  formatDeskStatusText,
  redactDiagnosticSecrets,
  runDeskDoctor,
  runDeskStatus,
} from "./diagnostics.js";
import { formatPushText, redactToken, resolvePushToken, runPush } from "./push.js";
import {
  buildInitNextCommands,
  formatInitText,
  formatTemplateListText,
  type InitOutput,
  listAvailableTemplates,
  loadAllTemplates,
  loadTemplate,
  toTemplateListItem,
} from "./templates.js";

export { normalizeCloneBundleUrl };

export const CLI_VERSION = "0.8.3";

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** Optional stdin source for commands like `write` (defaults to `process.stdin` in CLI entry point). */
  stdin?: string | (NodeJS.ReadableStream & { isTTY?: boolean });
  env?: Record<string, string | undefined>;
  /** Optional signal hook for tests to stop long-running commands (`serve`, `mcp`). */
  signal?: AbortSignal;
  /** Optional custom fetch implementation (for tests). */
  fetch?: typeof globalThis.fetch;
  /** Optional custom DNS lookup implementation for SSRF validation in `clone` (for tests). */
  dnsLookup?: WebhookDnsLookup;
  /** Optional custom execFile implementation for `upgrade` (for tests). */
  execFile?: ExecFileLike;
  /** Optional custom restart hook for `serve` self-upgrade (for tests). */
  onRestart?: () => void | Promise<void>;
}

const defaultIo: CliIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  stdin: process.stdin,
  env: process.env,
};

const FALLBACK_TEMPLATES = [
  "business",
  "dev",
  "maintainer",
  "personal",
  "product-research",
  "research",
  "saas-engineering",
  "sales",
  "solo-founder",
  "support",
] as const;

function helpTemplateNames(): readonly string[] {
  try {
    const names = listAvailableTemplates();
    if (names.length > 0) return names;
  } catch {
    // Fall back to the static list if the templates directory cannot be read.
  }
  return FALLBACK_TEMPLATES;
}

export function formatHelp(): string {
  const templates = helpTemplateNames();
  return [
    "Loredesk — shared brain and task desk for AI agents and humans.",
    "",
    "Usage:",
    `  loredesk init [--template <name> | --list-templates]  Create a new desk or list templates (${templates.join(", ")})`,
    "  loredesk                      Serve REST API + MCP HTTP (default port 4747, ./lore.db)",
    "  loredesk connect [<client>]   Auto-detect or configure a client (claude-code, cursor, codex, claude-desktop, gemini-cli; --config, --no-verify, --client, --status, --dry-run, --rule, --url)",
    "  loredesk connect <actor>      Print client setup snippets (or pass --print [<actor>]; --url for token auth, --role sleeper)",
    "  loredesk status               Quick desk status (DB, server, counts, onboarding, AI clients, next steps)",
    "  loredesk doctor               Diagnose Node, DB, server, MCP handshake, port, and AI clients",
    "  loredesk version [--check]    Show Loredesk version (or check npm registry for updates with --check)",
    "  loredesk upgrade [<version>]  Upgrade global Loredesk install (or print manual command for npx/docker/source)",
    "  loredesk mcp --as <actor>     Run MCP over stdio (proxies to running server if present)",
    "  loredesk import [<path>]      Auto-detect and import Markdown files, CLAUDE.md/AGENTS.md, Markdown folders, Notion exports, Obsidian vaults, or OKF bundles/.zip/.tar.gz archives (--from, --on-conflict skip|overwrite, --on-existing, --prefix, --state, --dry-run)",
    "  loredesk clone <source>       Clone a public desk URL, GitHub repo (github:owner/repo[@ref][/subpath]), archive, or dir [--force] [--allow-private] [--on-existing skip|update|error] [--db <path>] [--as <actor>] [--json]",
    "  loredesk export <dir>         Export a clean OKF bundle with index.md and log.md",
    "  loredesk push --remote <url>  Push local desk to a remote Loredesk server (--token | LOREDESK_REMOTE_TOKEN, --db, --mode merge|replace, --dry-run, --connect <tool>, --json)",
    "  loredesk search <query>       Search concepts (--type, --limit, --as, --db | --url, --json)",
    "  loredesk embed [--force]      Reindex optional vector embeddings (--force, --limit, --db, --json)",
    "  loredesk write <id>           Create or update a concept (--title, --body|--file|stdin, --type, --tags, --status)",
    "  loredesk actor add <id>       Register an actor (--name <display-name>, --print-token, --role sleeper)",
    "  loredesk actor list           List registered actors (including display names)",
    "  loredesk actor role grant <actor> <role>   Grant a host-level role (e.g. sleeper)",
    "  loredesk actor role revoke <actor> <role>  Revoke a host-level role",
    "  loredesk actor role list [<actor>]         List granted actor roles",
    "  loredesk acl set <actor> <prefix> <none|read|write>  Set path-prefix ACL (use '' for root, e.g. acl set agent:x '' none)",
    "  loredesk acl unset <actor> <prefix>        Remove a path-prefix ACL rule",
    "  loredesk acl list [<actor>]                List path-prefix ACL rules",
    "  loredesk acl redact-bodies [on|off]        Show or toggle optional body redaction for read-only ACL actors",
    "  loredesk timezone                          Show current desk timezone (default UTC)",
    "  loredesk timezone set <IANA>               Set desk timezone (e.g. Europe/Warsaw)",
    "  loredesk timezone unset                    Unset desk timezone (revert to UTC)",
    "  loredesk tasks [--mine]       Show open and claimed tasks",
    "  loredesk agents status        Show active agents, claimed tasks, stale claims, and waiting_on chains (--stale-hours, --project, --json)",
    "  loredesk task handoff <id>    Atomically reassign or release a task lease (--to <actor> | --release, --note, --expect-owner, --expect-version, --json)",
    "  loredesk task done <id>       Complete an open or claimed task as a human:* actor (--result <text>, --as human:<name>, --db | --url, --json)",
    "  loredesk task approve <id>    Approve an agent-proposed task closure and mark done (--result <text>, --note <text>, --as human:<name>, --db | --url, --json)",
    "  loredesk task dismiss <id>    Dismiss a pending closure proposal while keeping the task open (--reason <text>, --as human:<name>, --db | --url, --json)",
    "  loredesk task reorder <id1> <id2> ...  Atomically assign sequential sort_order values to tasks/epics (--start <n>, --as <actor>, --db | --url, --json)",
    "  loredesk history <id>         Show revision history of a concept",
    "  loredesk diff <id> <v1> <v2>  Show frontmatter and body diff between two versions",
    "  loredesk revert <c-id|id@v>   Undo a change or restore a concept version",
    "  loredesk tag <name>           Tag the current state",
    "  loredesk sleep --status       Show recent sleeps, running sleep, triggers, and next due",
    "  loredesk sleep run            Run loredesk-sleeper consolidation (--provider, --model, --focus, --dry-run, --json)",
    "  loredesk retention [status]   Show history retention & events archive config and last run",
    "  loredesk retention enable     Enable retention (--version-days, --event-days, --archive-dir)",
    "  loredesk retention disable    Disable history retention",
    "  loredesk retention run        Run retention (--dry-run default | --apply, --archive-dir, --archive-file)",
    "  loredesk webhooks list        List registered webhooks (secrets and Slack/Discord URL tokens redacted)",
    "  loredesk webhooks add <url>   Register a webhook (--channel generic|slack|discord, --filter all|blocking_human, --kinds k1,k2, --secret <secret>)",
    "  loredesk webhooks enable <id> Re-enable a disabled webhook",
    "  loredesk webhooks remove <id> Remove a webhook registration",
    "  loredesk webhooks deliveries <id>  Show recent delivery queue entries (--limit N)",
    "  loredesk git-sync status      Show Git sync (OKF mirror) configuration and last sync status",
    "  loredesk git-sync configure   Configure Git sync (--remote <url>, --branch, --subdir, --token, --clear-token, --include-drafts, --allow-local, --enable|--disable, --author-name, --author-email, --commit-message)",
    "  loredesk git-sync run         Trigger an immediate OKF bundle mirror sync to Git",
    "  loredesk git-sync disable     Disable Git sync and clear any stored auth token",
    "",
    "Options (or LOREDESK_* env vars):",
    "  --db <path>                   SQLite database path (LOREDESK_DB, default ./lore.db)",
    "  --port <port>                 HTTP port (LOREDESK_PORT, default 4747)",
    "  --host <host>                 HTTP host (LOREDESK_HOST, default 127.0.0.1)",
    "  --auth <mode>                 HTTP auth mode: local | token | public-read",
    "  --require-token               Require Bearer token auth even on loopback (LOREDESK_REQUIRE_TOKEN=1)",
    "  --public-read                 Allow anonymous read-only access; writes need Bearer token (LOREDESK_PUBLIC_READ=1)",
    "  --headless                    Headless API sidecar mode: disable Web UI, /p/*, /sitemap.xml, and /robots.txt (LOREDESK_HEADLESS=1)",
    "  --no-mcp                      Disable MCP Streamable HTTP endpoint at /mcp (LOREDESK_NO_MCP=1)",
    "  --public-rate-limit <rpm>     Anonymous requests/min in public-read mode (LOREDESK_PUBLIC_RATE_LIMIT, default 600; 0 disables)",
    "  --public-url <url>            Public base URL for canonical/OG/sitemap/robots in public-read mode (LOREDESK_PUBLIC_URL)",
    "  --trust-proxy                 Trust CF-Connecting-IP / X-Forwarded-For for public-read rate limiting (LOREDESK_TRUST_PROXY=1; only behind a trusted proxy)",
    "  --as <actor>                  Actor id, e.g. agent:assistant or human:patryk (LOREDESK_AS)",
    "  --agent-writes <mode>         draft | published (LOREDESK_AGENT_WRITES, default published)",
    "  --sleep-every <duration>      Emit sleep.due after duration, e.g. 6h, 24h, 7d (LOREDESK_SLEEP_EVERY, default off)",
    "  --sleep-after <n>             Emit sleep.due after N non-sleep changes (LOREDESK_SLEEP_AFTER, default off)",
    "  --sleep-max-ops <n>           Max staged ops per sleep cycle (LOREDESK_SLEEP_MAX_OPS, default 200)",
    "  --sleep-protect <mode>        human | none (LOREDESK_SLEEP_PROTECT, default human; draft protection always stays)",
    "  --sleep-reads-scratch         Allow sleeper to read agent/task scratch as draft promotion candidates (LOREDESK_SLEEP_READS_SCRATCH=1, default off)",
    "  --url <url>                   Base server URL for `connect`, `status`, `doctor`, `mcp` proxy, `search`, `write`, `agents status`, or `task` (LOREDESK_URL)",
    "  --remote <url>                Remote Loredesk server base URL for `push` (requires https:// except localhost, 127.0.0.1, [::1])",
    "  --mode <mode>                 Import mode for `push`: merge (default) | replace",
    "  --connect <tool>              After a successful `push`, configure remote MCP for a client (claude-code | cursor | codex | claude-desktop | gemini-cli | all)",
    "  --token <token>               Bearer token for `status`, `doctor`, `mcp`, `search`, `write`, `task`, or `push` (LOREDESK_TOKEN; `push` uses LOREDESK_REMOTE_TOKEN)",
    "  --result <text>               Completion result for `task done` or override for `task approve`",
    "  --reason <text>               Dismissal reason for `task dismiss`",
    "  --start <n>                   Starting integer sort_order for `task reorder` (default 0)",
    "  --rotate                      Rotate an existing actor's token (with `connect --url`)",
    "  --client <names>              Target specific AI clients for `connect` (claude-code, cursor, codex, claude-desktop, gemini-cli; comma-separated)",
    "  --config <path>               Override target client config file path for `connect` (requires a single target client)",
    "  --no-verify                   Skip live MCP initialize handshake verification after `connect` writes configs",
    "  --print                       Print client setup snippets without modifying config files (with `connect`)",
    "  --rule                        Install or update managed Loredesk start-of-session rule markers (with `connect`)",
    "  --name <display-name>         Display name for `actor add` or `connect` (default: actor slug)",
    "  --role <role>                 Grant a host-level role (e.g. sleeper) with `actor add` or `connect`",
    "  --type <type>                 Concept type filter for `search`, or OKF type for `write` (default Concept)",
    "  --limit <n>                   Max hits for `search` (1-50, default 10)",
    "  --title <title>               Concept title for `write`",
    "  --body <text>                 Concept Markdown body for `write` (alternative: --file or stdin)",
    "  --file <path>                 Read concept Markdown body from file for `write` (use '-' for stdin)",
    "  --tags <t1,t2,...>            Comma-separated tags for `write`",
    "  --status <status>             Concept status for `write` (draft | published | archived); boolean switch on `sleep` and `connect`",
    `  --template <name>             Starter template for \`init\` (${templates.join(" | ")})`,
    "  --list-templates              List all available starter templates for `init` without creating a database",
    "  --allow-private               Allow loopback/private HTTP(S) targets for `clone` (LOREDESK_CLONE_ALLOW_PRIVATE=1; metadata/link-local stay blocked)",
    "  --force                       Allow `clone` into a non-empty desk (or force `embed` reindex)",
    "  --from <source>               Override auto-detected import format: okf | markdown | agents-md | obsidian | notion | confluence | github (auto-detected when omitted)",
    "  --on-conflict <policy>        Conflict policy for `import`: skip | overwrite (cannot be combined with --on-existing)",
    "  --on-existing <strategy>      Existing concept policy: update (idempotent default for import) | skip (default for clone) | error",
    "  --prefix <path>               Prefix prepended to imported concept ids (e.g. --prefix docs/imported)",
    "  --state <state>               GitHub issues filter for `--from github`: open | closed | all (default all)",
    "  --github-token <token>        GitHub token for `--from github` (or set GITHUB_TOKEN; never uses --token or LOREDESK_TOKEN)",
    "  --dry-run                     Preview `import`, `push`, `connect`, or `retention run` without writing files, sending HTTP requests, or modifying DB",
    "  --apply                       Execute `retention run` (requires retention to be enabled)",
    "  --version-days <n>            Revision squash cutoff in days (1-36500, default 30)",
    "  --event-days <n>              Events archive cutoff in days (1-36500, default 90)",
    "  --archive-dir <dir>           Directory for archived events JSONL files",
    "  --archive-file <path>         Explicit JSONL output path for `retention run`",
    "  --channel <type>              Webhook channel for `webhooks add`: generic | slack | discord | telegram | ntfy | email (auto-detected if omitted)",
    "  --filter <mode>               Webhook filter mode for `webhooks add`: all | blocking_human",
    "  --kinds <k1,k2,...>           Comma-separated event kinds for `webhooks add`",
    "  --secret <secret>             Signing secret / Discord Ed25519 public key for `webhooks add`",
    "  --json                        Output machine-readable JSON",
    "  --check                       Check npm registry for a newer version (with `version`)",
    "  -y, --yes                     Skip interactive confirmation (with `upgrade`)",
    "  --target <version>            Explicit target semver for `upgrade` (aliases: --to, --version)",
    "  -h, --help                    Show this help message",
    "  -v, --version                 Print version",
    "",
    "Environment:",
    "  LOREDESK_REMOTE_TOKEN             Admin Bearer token for `loredesk push` (overridden by explicit --token; never logged)",
    "  LOREDESK_ADMIN_TOKEN              Idempotently bootstrap a human:* admin Bearer token at server start (>= 16 chars; stored hashed, never logged)",
    "  LOREDESK_BOOTSTRAP_ACTOR          Admin actor id for LOREDESK_ADMIN_TOKEN bootstrap (default human:admin)",
    "  LOREDESK_WEBHOOK_ALLOW_PRIVATE=1  Permit loopback/private webhook targets (default off; link-local/metadata stay blocked)",
    "  LOREDESK_CLONE_ALLOW_PRIVATE=1    Permit loopback/private HTTP(S) targets for `clone` (default off; link-local/metadata stay blocked)",
    "  LOREDESK_NOTIFY_SLACK_URL         Auto-register a blocking_human Slack incoming webhook on server start (never logged)",
    "  LOREDESK_NOTIFY_DISCORD_URL       Auto-register a blocking_human Discord webhook on server start (never logged)",
    "  LOREDESK_NOTIFY_TELEGRAM_URL      Auto-register a blocking_human Telegram bot webhook on server start (never logged)",
    "  LOREDESK_NOTIFY_NTFY_URL          Auto-register a blocking_human ntfy notification webhook on server start (never logged)",
    "  LOREDESK_NOTIFY_EMAIL_URL         Auto-register a blocking_human SMTP email webhook on server start (never logged)",
    "  LOREDESK_NOTIFY_WEBHOOK_URL       Auto-register a blocking_human generic webhook on server start (never logged)",
    "  LOREDESK_NOTIFY_SECRET            Optional shared signing secret for LOREDESK_NOTIFY_* auto-registered webhooks (never logged)",
    "  LOREDESK_GIT_SYNC_URL             Auto-configure Git sync remote URL on server start (never logged with credentials)",
    "  LOREDESK_GIT_SYNC_BRANCH          Target Git branch for Git sync (default main)",
    "  LOREDESK_GIT_SYNC_SUBDIR          Optional relative subdirectory inside the Git repository",
    "  LOREDESK_GIT_SYNC_TOKEN           HTTPS auth token for Git sync (passed via ephemeral GIT_ASKPASS; never logged)",
    "  LOREDESK_GIT_SYNC_INCLUDE_DRAFTS  Include draft concepts in Git sync bundle (1/true, default off)",
    "  LOREDESK_GIT_SYNC_ALLOW_LOCAL     Permit file:// or local filesystem Git remotes (1/true, default off)",
    "  LOREDESK_GIT_SYNC_ALLOW_PRIVATE   Permit loopback/private HTTPS/SSH Git remotes (1/true, default off)",
    "",
  ].join("\n");
}

function tryParseUrl(rawUrl: string): URL | undefined {
  try {
    return new URL(rawUrl);
  } catch {
    return undefined;
  }
}

function listNonInternalIpv4Addresses(): string[] {
  const interfaces = networkInterfaces();
  const addresses: string[] = [];
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family === "IPv4" && !entry.internal && !addresses.includes(entry.address)) {
        addresses.push(entry.address);
      }
    }
  }
  return addresses;
}

export function formatStartupBanner(options: {
  url: string;
  host?: string;
  dbPath: string;
  firstRun: boolean;
  agentWrites: string;
  authMode?: AuthMode;
  headless?: boolean;
  mcp?: boolean;
  /** Optional override for non-internal IPv4 example addresses shown for unspecified bind hosts. */
  lanAddresses?: readonly string[];
}): string {
  const dbStatus = options.firstRun ? "created" : "opened";
  const authMode: AuthMode = options.authMode ?? "local";
  const headless = options.headless ?? false;
  const mcpEnabled = options.mcp ?? true;
  const parsedUrl = tryParseUrl(options.url);
  const effectiveHost = options.host ?? parsedUrl?.hostname;
  const unspecifiedBind = effectiveHost !== undefined && isUnspecifiedHost(effectiveHost);
  const displayUrl = unspecifiedBind
    ? `${parsedUrl?.protocol ?? "http:"}//<desk-host>${parsedUrl?.port ? `:${parsedUrl.port}` : ""}`
    : options.url;
  const authLine =
    authMode === "public-read"
      ? "  Auth:     public-read (anonymous read-only; writes require Bearer token)"
      : authMode === "token"
        ? "  Auth:     token (Bearer token required)"
        : "  Auth:     local (loopback; X-Loredesk-Actor or default human:local)";
  const lines = [`Loredesk v${CLI_VERSION} listening on ${displayUrl}`];
  if (headless) {
    lines.push("  Mode:     headless API sidecar (Web UI and public pages disabled)");
  } else {
    lines.push(`  Web UI:   ${displayUrl}`);
  }
  lines.push(`  Database: ${options.dbPath} (${dbStatus})`);
  lines.push(`  REST API: ${displayUrl}/api/v1`);
  if (mcpEnabled) {
    lines.push(`  MCP HTTP: ${displayUrl}/mcp`);
  }
  lines.push(authLine);
  if (options.agentWrites === "draft") {
    lines.push("  Policy:   agents write drafts only (--agent-writes draft)");
  }
  if (authMode === "local") {
    lines.push(
      "  Warning:  local mode trusts every process on this machine; if you expose this port through a reverse proxy or tunnel, restart with --require-token.",
    );
  } else if (options.host !== undefined && !isLoopbackHost(options.host)) {
    const modeNote =
      authMode === "public-read"
        ? "public-read mode allows anonymous reads and requires Bearer tokens for writes."
        : "token auth is enforced.";
    lines.push(
      `  Warning:  binding to non-loopback host (${options.host}); ${modeNote} Put TLS in front before exposing to untrusted networks.`,
    );
  }
  if (authMode === "token" || authMode === "public-read") {
    if (unspecifiedBind) {
      const examples = (options.lanAddresses ?? listNonInternalIpv4Addresses()).slice(0, 3);
      const exampleSuffix = examples.length > 0 ? ` (e.g. ${examples.join(", ")})` : "";
      lines.push(
        "",
        "Connect an agent:",
        `  loredesk connect agent:assistant --url ${displayUrl}`,
        `  Substitute <desk-host> with the hostname or IP address clients reach${exampleSuffix}.`,
        "",
        "Press Ctrl+C to stop.",
        "",
      );
    } else {
      lines.push(
        "",
        "Connect an agent:",
        `  loredesk connect agent:assistant --url ${displayUrl}`,
        "",
        "Press Ctrl+C to stop.",
        "",
      );
    }
  } else {
    lines.push(
      "",
      "Connect Claude Code:",
      "  claude mcp add loredesk -- npx -y loredesk mcp --as agent:assistant",
      "",
      "Press Ctrl+C to stop.",
      "",
    );
  }
  return lines.join("\n");
}

function waitForShutdown(signal?: AbortSignal, watchStdin = false): Promise<void> {
  return new Promise<void>((resolveWait) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      process.off("SIGINT", finish);
      process.off("SIGTERM", finish);
      signal?.removeEventListener("abort", finish);
      if (watchStdin) {
        process.stdin.off("end", finish);
        process.stdin.off("close", finish);
      }
      resolveWait();
    };
    if (signal?.aborted) {
      finish();
      return;
    }
    process.on("SIGINT", finish);
    process.on("SIGTERM", finish);
    signal?.addEventListener("abort", finish);
    if (watchStdin) {
      process.stdin.on("end", finish);
      process.stdin.on("close", finish);
    }
  });
}

function parseOnExisting(
  raw: string | undefined,
  defaultStrategy: ImportExistingStrategy = "skip",
): ImportExistingStrategy {
  if (raw === undefined) return defaultStrategy;
  if (raw === "skip" || raw === "update" || raw === "error") return raw;
  throw new Error(`Invalid --on-existing value: '${raw}' (expected skip, update, or error)`);
}

function parseOnConflict(raw: string): ImportExistingStrategy {
  if (raw === "skip") return "skip";
  if (raw === "overwrite") return "update";
  throw new LoredeskError(
    "INVALID_INPUT",
    `Invalid --on-conflict value '${raw}': expected 'skip' or 'overwrite'`,
    { flag: "--on-conflict", value: raw },
  );
}

function parseRoleFlag(raw: string | undefined): ActorRole | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!isActorRole(trimmed)) {
    throw new LoredeskError("INVALID_ARGUMENT", `Unknown actor role: '${raw}'`, { role: raw });
  }
  return trimmed;
}

function parseOptionalNonEmptyFlag(flagName: string, raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") {
    throw new Error(`Invalid ${flagName} value: value must not be empty`);
  }
  return trimmed;
}

async function readStdinText(io: CliIo): Promise<string | undefined> {
  const source = io.stdin;
  if (source === undefined) return undefined;
  if (typeof source === "string") return source;
  if (source.isTTY) return undefined;
  const chunks: Buffer[] = [];
  for await (const chunk of source) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function resolveWriteBody(
  flags: { body: string | undefined; file: string | undefined },
  io: CliIo,
): Promise<string> {
  if (flags.body !== undefined && flags.file !== undefined) {
    throw new Error("Cannot combine --body and --file; pass only one or pipe content on stdin.");
  }
  if (flags.body !== undefined) {
    return flags.body;
  }
  if (flags.file !== undefined) {
    const trimmedPath = flags.file.trim();
    if (trimmedPath === "") {
      throw new Error("Invalid --file value: file path must not be empty");
    }
    if (trimmedPath === "-") {
      const piped = await readStdinText(io);
      if (piped === undefined) {
        throw new Error(
          "Cannot read body from stdin ('--file -'): stdin is not piped or redirected.",
        );
      }
      return piped;
    }
    try {
      return await readFile(flags.file, "utf8");
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Cannot read --file '${flags.file}': ${reason}`);
    }
  }
  const piped = await readStdinText(io);
  if (piped === undefined || piped.length === 0) {
    throw new Error(
      "Missing concept body: pass --body <text>, --file <path>, or pipe content on stdin.",
    );
  }
  return piped;
}

function formatSearchText(result: ToolOutput<"search">): string {
  if (result.hits.length === 0) {
    return "No matching concepts found.\n";
  }
  const lines: string[] = [];
  for (let i = 0; i < result.hits.length; i += 1) {
    const hit = result.hits[i];
    if (!hit) continue;
    const titlePart = hit.title ? `  ${hit.title}` : "";
    lines.push(`${i + 1}. ${hit.id}  [${hit.type}]${titlePart}  (${hit.score.toFixed(4)})`);
    const snippet = hit.snippet.replace(/\s+/g, " ").trim();
    if (snippet !== "") {
      lines.push(`   ${snippet}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

async function resolveHumanTaskActor(
  desk: Desk,
  id: string,
  explicitActor: string | undefined,
): Promise<string> {
  if (explicitActor !== undefined && explicitActor.trim() !== "") {
    const parsed = parseActorId(explicitActor.trim());
    if (parsed.kind !== "human") {
      throw new Error(
        `This command requires a human:* actor, got '${parsed.id}'. Pass --as human:<name>.`,
      );
    }
    return parsed.id;
  }

  const taskRow = await desk.storage.get<{ assignee: string | null }>(
    "SELECT assignee FROM tasks WHERE concept_id = ?",
    [id],
  );
  if (taskRow?.assignee !== null && taskRow?.assignee !== undefined) {
    try {
      const parsed = parseActorId(taskRow.assignee);
      if (parsed.kind === "human") {
        return parsed.id;
      }
    } catch {
      // Fall through to registered human actor lookup.
    }
  }

  const humans = await desk.storage.all<{ id: string }>(
    "SELECT id FROM actors WHERE id LIKE 'human:%' ORDER BY id",
  );
  if (humans.length === 1 && humans[0] !== undefined) {
    return humans[0].id;
  }
  if (humans.length === 0) {
    throw new Error(
      "Could not resolve a human:* actor: no human actors are registered in this desk. Pass --as human:<name>.",
    );
  }
  const candidates = humans.map((h) => h.id).join(", ");
  throw new Error(
    `Could not uniquely resolve a human:* actor (found: ${candidates}). Pass --as human:<name>.`,
  );
}

function createRemoteClient(config: CliConfig) {
  if (config.url === undefined) {
    throw new Error("Missing server URL");
  }
  const baseUrl = normalizeBaseUrl(config.url);
  const actor = config.actor !== undefined ? parseActorId(config.actor).id : undefined;
  return createClient({
    baseUrl,
    ...(config.token !== undefined ? { token: config.token } : {}),
    ...(actor !== undefined ? { actor } : {}),
  });
}

function formatSleepStatusText(status: SleepStatus): string {
  const lines: string[] = [];
  if (status.running) {
    const r = status.running;
    lines.push(
      `Running: yes (#${r.id} by ${r.actor}, started ${r.started_at}, lease until ${r.lease_until}, ops ${r.ops_count}/${r.limits.max_ops}, reads_scratch=${r.reads_scratch ? "on" : "off"})`,
    );
  } else {
    lines.push("Running: no");
  }

  const triggerParts: string[] = [];
  if (status.triggers.every !== null) triggerParts.push(`every ${status.triggers.every}`);
  if (status.triggers.after !== null) triggerParts.push(`after ${status.triggers.after} changes`);
  const triggerSummary =
    triggerParts.length > 0 ? triggerParts.join(", ") : "none (triggers off by default)";
  const persistedNote = status.triggers.persisted ? "" : " [no server run persisted yet]";
  lines.push(
    `Triggers: ${triggerSummary} (max_ops=${status.triggers.max_ops}, protect=${status.triggers.protect}, reads_scratch=${status.triggers.reads_scratch ? "on" : "off"})${persistedNote}`,
  );
  lines.push(`Changes since last sleep: ${status.changes_since_last_sleep}`);

  const dueParts: string[] = [];
  if (status.due_pending) {
    dueParts.push(
      `due now (emitted ${status.due_pending.emitted_at}, reason=${status.due_pending.reason})`,
    );
  } else if (status.next_due.due_now) {
    dueParts.push("due now");
  }
  if (status.next_due.at !== null) {
    dueParts.push(`at ${status.next_due.at}`);
  }
  if (status.next_due.changes_remaining !== null) {
    dueParts.push(`in ${status.next_due.changes_remaining} change(s)`);
  }
  lines.push(
    `Next due: ${dueParts.length > 0 ? dueParts.join("; ") : "none (no triggers configured)"}`,
  );

  lines.push("");
  if (status.recent_sleeps.length === 0) {
    lines.push("Recent sleeps: none");
  } else {
    lines.push("Recent sleeps:");
    for (const s of status.recent_sleeps) {
      const ended = s.ended_at ? ` ended=${s.ended_at}` : "";
      const journal = s.report_id ? ` journal=${s.report_id}` : "";
      const change = s.change_id ? ` change=${s.change_id}` : "";
      const scratchFlag = s.reads_scratch ? " reads_scratch=on" : "";
      lines.push(
        `  #${s.id}  [${s.state}]  ${s.actor}  started=${s.started_at}${ended}  ops=${s.ops_count}  head=${s.head_change}${change}${journal}${scratchFlag}`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

function formatRetentionStatusText(status: RetentionStatus): string {
  const { config, last_run } = status;
  const lines = [
    `Enabled:      ${config.enabled ? "yes" : "no (off by default)"}`,
    `Version days: ${config.version_days}`,
    `Event days:   ${config.event_days}`,
    `Archive dir:  ${config.archive_dir ?? "(not set)"}`,
  ];
  if (last_run === null) {
    lines.push("Last run:     never");
  } else {
    lines.push(
      `Last run:     ${last_run.ran_at} (squashed ${last_run.revisions_squashed} rev(s), pruned ${last_run.changes_pruned} change(s) / ${last_run.blobs_pruned} blob(s), archived ${last_run.events_archived} event(s))`,
    );
    if (last_run.archive_path !== null) {
      lines.push(`Last archive: ${last_run.archive_path} (${last_run.archive_bytes} bytes)`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function formatRetentionSummaryText(summary: RetentionSummary): string {
  const lines = [
    `Mode:         ${summary.applied ? "applied" : "dry-run (no changes made)"}`,
    `Cutoffs:      versions < ${summary.version_cutoff} (${summary.version_days}d), events < ${summary.event_cutoff} (${summary.event_days}d)`,
    `Concepts:     ${summary.concepts_scanned} scanned, ${summary.concepts_affected} affected`,
    `Revisions:    ${summary.revisions_scanned} scanned, ${summary.revisions_protected} protected, ${summary.revisions_squashed} ${summary.applied ? "squashed" : "to squash"}, ${summary.revisions_reanchored} ${summary.applied ? "re-anchored" : "to re-anchor"}`,
    `Cleanup:      ${summary.changes_pruned} change(s), ${summary.blobs_pruned} blob(s)`,
    `Events:       ${summary.events_scanned} scanned, ${summary.events_archived} ${summary.applied ? "archived" : "to archive"}, ${summary.events_skipped_active_webhooks} skipped (active webhooks), ${summary.webhook_deliveries_pruned} terminal webhook deliveries`,
  ];
  if (summary.archive_path !== null) {
    lines.push(`Archive file: ${summary.archive_path} (${summary.archive_bytes} bytes)`);
  }
  return `${lines.join("\n")}\n`;
}

function parseVersionArg(raw: string | undefined, label: string): number {
  if (raw === undefined || !/^\d+$/.test(raw)) {
    throw new Error(`Expected positive integer for ${label}, got '${raw ?? ""}'`);
  }
  const num = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(num) || num < 1) {
    throw new Error(`Expected positive integer for ${label}, got '${raw}'`);
  }
  return num;
}

function tryStatSync(targetPath: string): Stats | undefined {
  try {
    return statSync(targetPath);
  } catch {
    return undefined;
  }
}

function findNearestExistingAncestor(
  dirPath: string,
): { path: string; isDirectory: boolean } | undefined {
  let current = dirPath;
  while (true) {
    try {
      const info = statSync(current);
      return { path: current, isDirectory: info.isDirectory() };
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? err.code : undefined;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        return undefined;
      }
    }
    const parent = dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

function assertDbPathUsable(rawDbPath: string, options: { allowMissingParent: boolean }): void {
  if (rawDbPath === ":memory:") return;
  const dbPath = resolve(rawDbPath);
  const parentDir = dirname(dbPath);
  const nearest = findNearestExistingAncestor(parentDir);

  if (nearest !== undefined && !nearest.isDirectory) {
    throw new Error(
      `Cannot open database '${dbPath}': '${nearest.path}' exists and is not a directory.`,
    );
  }
  if (!options.allowMissingParent && nearest !== undefined && nearest.path !== parentDir) {
    throw new Error(
      `Cannot open database '${dbPath}': parent directory '${parentDir}' does not exist.`,
    );
  }
  if (tryStatSync(dbPath)?.isDirectory()) {
    throw new Error(`Cannot open database '${dbPath}': path is a directory, not a file.`);
  }
}

function createCliSleepRunner(
  env: Record<string, string | undefined>,
  maxOps: number | undefined,
  customFetch: typeof globalThis.fetch | undefined,
  vault?: LocalVaultStore,
): SleepRunner {
  const resolveDynamic = async () => {
    let vaultSleep: Awaited<ReturnType<LocalVaultStore["resolveSleepConfig"]>> = null;
    let vaultSecrets: string[] = [];
    if (vault !== undefined) {
      try {
        vaultSleep = await vault.resolveSleepConfig(env);
        vaultSecrets = await vault.collectVaultSecrets(env);
      } catch {
        vaultSleep = null;
      }
    }

    const providerOptions =
      vaultSleep !== null
        ? {
            provider: vaultSleep.provider === "custom" ? "openai-compatible" : vaultSleep.provider,
            model: vaultSleep.model,
            baseUrl: vaultSleep.baseUrl,
            ...(vaultSleep.apiKey !== undefined ? { apiKey: vaultSleep.apiKey } : {}),
          }
        : {
            provider: env.LOREDESK_SLEEP_PROVIDER,
            model: env.LOREDESK_SLEEP_MODEL,
            baseUrl: env.LOREDESK_SLEEP_BASE_URL,
            apiKey: env.LOREDESK_SLEEP_API_KEY,
          };

    const extraSecrets = [
      ...new Set([
        ...collectSleeperSecrets(
          {
            apiKey: providerOptions.apiKey,
            baseUrl: providerOptions.baseUrl,
          },
          env,
        ),
        ...vaultSecrets,
      ]),
    ].sort((a, b) => b.length - a.length);

    return { providerOptions, extraSecrets };
  };

  return {
    async isConfigured(): Promise<boolean> {
      try {
        const { providerOptions } = await resolveDynamic();
        resolveProviderConfig(providerOptions, env);
        return true;
      } catch {
        return false;
      }
    },
    async run(ctx) {
      const { providerOptions, extraSecrets } = await resolveDynamic();
      try {
        resolveProviderConfig(providerOptions, env);
      } catch (err) {
        if (err instanceof SleeperConfigError) {
          throw new LoredeskError(
            "SLEEPER_NOT_CONFIGURED",
            redactSleeperSecrets(err.message, extraSecrets),
          );
        }
        throw err;
      }

      const sleeperActor = "agent:loredesk-sleeper";
      const hasRole = await ctx.desk.actors.hasRole(sleeperActor, "sleeper");
      if (!hasRole) {
        await ctx.desk.actors.addActor(sleeperActor, { name: "Loredesk Sleeper" });
        await ctx.desk.actors.grantRole(sleeperActor, "sleeper");
      }

      const result = await runSleepCycle({
        adapter: createLocalDeskAdapter(ctx.desk, sleeperActor),
        providerOptions,
        env,
        ...(customFetch !== undefined ? { fetch: customFetch } : {}),
        ...(ctx.dryRun !== undefined ? { dryRun: ctx.dryRun } : {}),
        ...(ctx.focus !== undefined ? { focus: ctx.focus.join(",") } : {}),
        ...(ctx.maxItems !== undefined ? { maxItems: ctx.maxItems } : {}),
        ...(maxOps !== undefined ? { maxOps } : {}),
        extraSecrets,
      });

      const proposalsCreated = result.proposals.filter((op) => op.op === "propose").length;
      const summary = redactSleeperSecrets(formatSleeperRunReport(result), extraSecrets);
      return {
        status: result.status === "committed" ? "completed" : result.status,
        ...(result.sleep_id !== undefined ? { sleep_id: result.sleep_id } : {}),
        ...(result.change_id !== undefined ? { change_id: result.change_id } : {}),
        ...(result.report_id !== undefined ? { report_id: result.report_id } : {}),
        applied: result.totals.applied,
        proposals_created: proposalsCreated,
        summary,
      };
    },
  };
}

async function runServe(config: CliConfig, io: CliIo): Promise<number> {
  assertDbPathUsable(config.dbPath, { allowMissingParent: false });
  const dbPath = config.dbPath === ":memory:" ? ":memory:" : resolve(config.dbPath);
  const firstRun = dbPath !== ":memory:" && !existsSync(dbPath);
  const env = io.env ?? process.env;
  const vault = new LocalVaultStore({ env });
  const embeddingProvider = createEmbeddingProviderFromEnv(env);
  const sleepRunner = createCliSleepRunner(env, config.sleep.maxOps, io.fetch, vault);
  const onRestart =
    io.onRestart ??
    (() => {
      const child = spawn(process.execPath, process.argv.slice(1), {
        detached: true,
        stdio: "inherit",
      });
      child.unref();
      process.exit(0);
    });
  const running = await startNodeServer({
    dbPath,
    host: config.host,
    port: config.port,
    agentWrites: config.agentWrites,
    requireToken: config.requireToken,
    publicRead: config.publicRead,
    publicRateLimit: config.publicRateLimit,
    trustProxy: config.trustProxy,
    headless: config.headless,
    mcp: !config.noMcp,
    env,
    allowLocalVault: true,
    vault,
    sleep: config.sleep,
    sleepRunner,
    stderr: io.stderr,
    onRestart,
    ...(embeddingProvider !== undefined ? { embeddingProvider } : {}),
    ...(config.publicUrl !== undefined ? { publicUrl: config.publicUrl } : {}),
    ...(config.actor !== undefined ? { defaultActor: config.actor } : {}),
  });

  io.stdout(
    formatStartupBanner({
      url: running.url,
      host: running.host,
      dbPath: running.dbPath,
      firstRun,
      agentWrites: config.agentWrites,
      authMode: running.authMode,
      headless: config.headless,
      mcp: !config.noMcp,
    }),
  );

  try {
    await waitForShutdown(io.signal);
  } finally {
    await running.close();
  }
  return 0;
}

async function runMcp(config: CliConfig, io: CliIo): Promise<number> {
  if (
    !config.actor &&
    !config.token &&
    !config.requireToken &&
    !config.publicRead &&
    config.url === undefined
  ) {
    throw new Error("Missing actor: pass --as agent:<name> (or set LOREDESK_AS)");
  }
  if (config.url === undefined) {
    assertDbPathUsable(config.dbPath, { allowMissingParent: false });
  }
  const handle = await startStdioMcp({
    ...(config.actor !== undefined ? { actor: config.actor } : {}),
    dbPath: config.dbPath,
    port: config.port,
    agentWrites: config.agentWrites,
    sleep: config.sleep,
    stderr: io.stderr,
    ...(config.url !== undefined ? { url: config.url } : {}),
    ...(config.token !== undefined ? { token: config.token } : {}),
    ...(config.requireToken ? { requireToken: true } : {}),
    ...(config.publicRead ? { publicRead: true, publicRateLimit: config.publicRateLimit } : {}),
  });

  try {
    await waitForShutdown(io.signal, true);
  } finally {
    await handle.close();
  }
  return 0;
}

async function runWithDesk(
  config: CliConfig,
  fn: (desk: Awaited<ReturnType<typeof openDesk>>) => Promise<void>,
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  assertDbPathUsable(config.dbPath, { allowMissingParent: false });
  const embeddingProvider = createEmbeddingProviderFromEnv(env);
  const allowPrivate = parseWebhookAllowPrivateEnv(env.LOREDESK_WEBHOOK_ALLOW_PRIVATE);
  const gitSyncAllowPrivate = parseGitSyncBoolEnv(env.LOREDESK_GIT_SYNC_ALLOW_PRIVATE);
  const gitSyncAllowLocal = parseGitSyncBoolEnv(env.LOREDESK_GIT_SYNC_ALLOW_LOCAL);
  const desk = await openDesk({
    path: config.dbPath,
    agentWrites: config.agentWrites,
    webhooks: { allowPrivate },
    gitSync: {
      allowPrivate: gitSyncAllowPrivate,
      allowLocalRemote: gitSyncAllowLocal,
    },
    ...(embeddingProvider !== undefined ? { embeddingProvider } : {}),
  });
  try {
    await fn(desk);
  } finally {
    await desk.close();
  }
}

async function runConnectSnippetMode(
  actorId: string,
  config: CliConfig,
  flags: ParsedCli["flags"],
  io: CliIo,
): Promise<number> {
  const roleToGrant = parseRoleFlag(flags.role);
  const displayName = parseOptionalNonEmptyFlag("--name", flags.name);
  if (config.url === undefined) {
    if (flags.rotate) {
      throw new Error(
        "--rotate requires --url <base url> (local stdio mode does not use actor tokens)",
      );
    }
    const customDbPath = resolveCustomDbPath(flags.explicitDb);
    await runWithDesk(config, async (desk) => {
      if (roleToGrant !== undefined) {
        await desk.actors.assertCanGrantRole(actorId, roleToGrant);
      }
      const actor = await desk.actors.ensureActor(actorId, {
        ...(displayName !== undefined ? { name: displayName } : {}),
      });
      if (roleToGrant !== undefined) {
        await desk.actors.grantRole(actor.id, roleToGrant);
      }
      const output = buildLocalConnectOutput({
        actor: actor.id,
        ...(customDbPath !== undefined ? { customDbPath } : {}),
      });
      if (flags.json) {
        const jsonOut = roleToGrant !== undefined ? { ...output, role: roleToGrant } : output;
        io.stdout(`${JSON.stringify(jsonOut, null, 2)}\n`);
        return;
      }
      if (roleToGrant !== undefined) {
        io.stdout(`Granted role ${roleToGrant} to ${actor.id}\n\n`);
      }
      io.stdout(formatConnectText(output));
    });
    return 0;
  }

  const normalizedActor = parseActorId(actorId).id;
  if (normalizedActor === ANONYMOUS_ACL_ACTOR) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `'${ANONYMOUS_ACL_ACTOR}' is reserved for anonymous public-read visitors and cannot have a token`,
      { actor: normalizedActor },
    );
  }
  const baseUrl = normalizeBaseUrl(config.url);
  const parsedBaseUrl = new URL(baseUrl);
  const localDbPath = config.dbPath === ":memory:" ? ":memory:" : resolve(config.dbPath);

  if (localDbPath === ":memory:") {
    throw new Error(
      formatDbMismatchError({
        actor: normalizedActor,
        baseUrl,
        localDbPath,
        reason: "memory",
        rotate: flags.rotate,
        ...(roleToGrant !== undefined ? { role: roleToGrant } : {}),
      }),
    );
  }

  assertDbPathUsable(config.dbPath, { allowMissingParent: false });

  // Pre-check which database the desk at --url actually serves before opening/creating
  // any local SQLite file or rotating an existing token in the wrong database.
  // Use manual redirects so 3xx responses stay inconclusive instead of producing false decisions.
  const health = await probeServerInfo(baseUrl, undefined, CONNECT_PROBE_TIMEOUT_MS, {
    redirect: "manual",
  });
  let dbConfirmed = false;
  // A missing local database can never be the desk's database, so refuse even when
  // the health probe is inconclusive (never create a new database file here).
  const local = readDeskIdFromFile(localDbPath);
  if (local.status === "missing") {
    throw new Error(
      formatDbMismatchError({
        actor: normalizedActor,
        baseUrl,
        localDbPath,
        reason: "missing",
        rotate: flags.rotate,
        ...(roleToGrant !== undefined ? { role: roleToGrant } : {}),
      }),
    );
  }
  if (health?.desk_id !== undefined) {
    if (local.status === "error") {
      throw new Error(
        formatDbMismatchError({
          actor: normalizedActor,
          baseUrl,
          localDbPath,
          reason: "unreadable",
          detail: local.message,
          rotate: flags.rotate,
          ...(roleToGrant !== undefined ? { role: roleToGrant } : {}),
        }),
      );
    }
    if (local.status !== "found" || local.deskId !== health.desk_id) {
      throw new Error(
        formatDbMismatchError({
          actor: normalizedActor,
          baseUrl,
          localDbPath,
          reason: "mismatch",
          rotate: flags.rotate,
          ...(roleToGrant !== undefined ? { role: roleToGrant } : {}),
        }),
      );
    }
    dbConfirmed = true;
  }

  const createdDbFile = config.dbPath !== ":memory:" && !existsSync(localDbPath);
  await runWithDesk(config, async (desk) => {
    if (roleToGrant !== undefined) {
      await desk.actors.assertCanGrantRole(normalizedActor, roleToGrant);
    }
    const issued = await desk.actors.issueToken(normalizedActor, {
      rotate: flags.rotate,
      ...(displayName !== undefined ? { name: displayName } : {}),
    });
    const previousActor = issued.existedBefore
      ? { token_hash: issued.previousTokenHash }
      : undefined;

    if (health !== undefined && issued.tokenIssued && issued.token !== undefined) {
      const verification = await verifyConnectToken(
        baseUrl,
        issued.token,
        CONNECT_PROBE_TIMEOUT_MS,
      );
      if (verification === "ok") {
        dbConfirmed = true;
      } else if (verification === "unauthorized") {
        let rollbackStatus: RollbackConnectTokenStatus = "failed";
        try {
          rollbackStatus = await rollbackConnectToken(desk.storage, {
            actorId: normalizedActor,
            issuedTokenHash: hashActorToken(issued.token),
            previousActor,
          });
        } catch (rollbackError) {
          rollbackStatus = "failed";
          const reason =
            rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
          io.stderr(`note: could not roll back the token written to ${localDbPath}: ${reason}\n`);
        }
        throw new Error(
          formatRejectedTokenError({
            actor: issued.id,
            baseUrl,
            localDbPath,
            rotate: flags.rotate,
            rotated: issued.rotated,
            ...(roleToGrant !== undefined ? { role: roleToGrant } : {}),
            createdDbFile,
            rollbackStatus,
          }),
        );
      }
    }

    if (isUnspecifiedHost(parsedBaseUrl.hostname)) {
      io.stderr(
        `warning: '${parsedBaseUrl.hostname}' is an unspecified bind address that remote clients cannot reach. Substitute the hostname or IP address clients use to reach this desk.\n`,
      );
    }

    if (roleToGrant !== undefined) {
      await desk.actors.grantRole(issued.id, roleToGrant);
      io.stderr(
        `warning: role ${roleToGrant} granted to ${issued.id} on the local desk at ${localDbPath}; --url only sets the server address in the printed client snippets\n`,
      );
    }

    if (!dbConfirmed) {
      io.stderr(
        `${formatUnverifiedDbNote({
          baseUrl,
          localDbPath,
          tokenIssued: issued.tokenIssued,
        })}\n`,
      );
    }

    const output = buildRemoteConnectOutput({
      actor: issued.id,
      url: baseUrl,
      token: issued.token ?? null,
      tokenIssued: issued.tokenIssued,
    });
    if (flags.json) {
      const jsonOut = roleToGrant !== undefined ? { ...output, role: roleToGrant } : output;
      io.stdout(`${JSON.stringify(jsonOut, null, 2)}\n`);
      return;
    }
    if (roleToGrant !== undefined) {
      io.stdout(`Granted role ${roleToGrant} to ${issued.id}\n\n`);
    }
    io.stdout(formatConnectText(output, { rotated: issued.rotated }));
  });
  return 0;
}

async function runConnectStatusMode(
  positionalActor: string | undefined,
  config: CliConfig,
  flags: ParsedCli["flags"],
  io: CliIo,
  clientOverrides?: readonly ConnectClientId[],
): Promise<number> {
  if (flags.dryRun || flags.rule || flags.rotate || flags.noVerify) {
    throw new Error("Cannot combine --status with --dry-run, --rule, --rotate, or --no-verify.");
  }
  const explicitClients =
    clientOverrides ?? (flags.client !== undefined ? parseConnectClients(flags.client) : undefined);
  const configPathOverride = parseOptionalNonEmptyFlag("--config", flags.config);
  if (
    configPathOverride !== undefined &&
    (explicitClients === undefined || explicitClients.length !== 1)
  ) {
    throw new Error(
      "--config requires a single target client (e.g. 'loredesk connect claude-desktop --config <path>').",
    );
  }
  const rawActor = positionalActor ?? config.actor;
  const explicitActor = rawActor !== undefined ? parseActorId(rawActor).id : undefined;
  const connectEnv = createConnectEnvironment({
    env: io.env ?? process.env,
    cwd: process.cwd(),
  });

  const mode = config.url !== undefined ? "remote" : "local";
  const baseUrl = config.url !== undefined ? normalizeBaseUrl(config.url) : undefined;
  const mcpUrl = baseUrl !== undefined ? `${baseUrl}/mcp` : undefined;
  const customDbPath = mode === "local" ? resolveCustomDbPath(flags.explicitDb) : undefined;

  const report = await checkConnectStatus({
    env: connectEnv,
    mode,
    ...(explicitClients !== undefined ? { clients: explicitClients } : {}),
    ...(customDbPath !== undefined ? { customDbPath } : {}),
    ...(mcpUrl !== undefined ? { mcpUrl } : {}),
    ...(explicitActor !== undefined ? { actor: explicitActor } : {}),
    ...(configPathOverride !== undefined ? { configPathOverride } : {}),
  });

  if (flags.json) {
    io.stdout(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    io.stdout(formatConnectStatusText(report));
  }
  return report.exitCode;
}

function emitConnectSetupErrors(result: ConnectSetupResult, io: CliIo): void {
  for (const client of result.clients) {
    if (client.error !== null) {
      io.stderr(`error (${client.client}): ${client.error}\n`);
    }
  }
  for (const rule of result.rules) {
    if (rule.error !== null) {
      io.stderr(`error (${rule.path}): ${rule.error}\n`);
    }
  }
  if (result.verification?.status === "failed") {
    io.stderr(
      `error (mcp-verify): ${result.verification.reason ?? "MCP initialize handshake failed"}\n`,
    );
  }
}

async function runConnectAutoSetupMode(
  positionalActor: string | undefined,
  config: CliConfig,
  flags: ParsedCli["flags"],
  io: CliIo,
  clientOverrides?: readonly ConnectClientId[],
): Promise<number> {
  const explicitClients =
    clientOverrides ?? (flags.client !== undefined ? parseConnectClients(flags.client) : undefined);
  const configPathOverride = parseOptionalNonEmptyFlag("--config", flags.config);
  const roleToGrant = parseRoleFlag(flags.role);
  const displayName = parseOptionalNonEmptyFlag("--name", flags.name);
  const rawActor = positionalActor ?? config.actor;
  const explicitActor = rawActor !== undefined ? parseActorId(rawActor).id : undefined;

  if (config.url === undefined && flags.rotate) {
    throw new Error(
      "--rotate requires --url <base url> (local stdio mode does not use actor tokens)",
    );
  }

  const baseUrl = config.url !== undefined ? normalizeBaseUrl(config.url) : undefined;
  const mcpUrl = baseUrl !== undefined ? `${baseUrl}/mcp` : undefined;
  const mode: "local" | "remote" = baseUrl !== undefined ? "remote" : "local";

  const connectEnv = createConnectEnvironment({
    env: io.env ?? process.env,
    cwd: process.cwd(),
  });
  const detected = detectConnectClients(connectEnv);
  const detectedCount = detected.filter((item) => item.detected).length;
  const targetClientIds =
    explicitClients ?? detected.filter((item) => item.detected).map((item) => item.client);

  if (configPathOverride !== undefined && targetClientIds.length !== 1) {
    throw new Error(
      "--config requires a single target client (e.g. 'loredesk connect claude-desktop --config <path>').",
    );
  }

  if (targetClientIds.length === 0) {
    const emptyResult: ConnectSetupResult = {
      mode,
      dryRun: flags.dryRun,
      url: baseUrl ?? null,
      mcpUrl: mcpUrl ?? null,
      detectedCount: 0,
      ok: true,
      clients: [],
      rules: [],
    };
    if (flags.json) {
      io.stdout(`${JSON.stringify(emptyResult, null, 2)}\n`);
    } else {
      io.stdout(formatConnectSetupText(emptyResult));
    }
    return 0;
  }

  const targetPlans: ConnectClientTargetPlan[] = targetClientIds.map((client) => ({
    client,
    actor: explicitActor ?? getDefaultActorForClient(client),
    token: null,
    tokenIssued: false,
    rotated: false,
  }));

  if (mode === "remote") {
    for (const plan of targetPlans) {
      if (plan.actor === ANONYMOUS_ACL_ACTOR) {
        throw new LoredeskError(
          "INVALID_INPUT",
          `'${ANONYMOUS_ACL_ACTOR}' is reserved for anonymous public-read visitors and cannot have a token`,
          { actor: plan.actor },
        );
      }
    }
  }

  const customDbPath = mode === "local" ? resolveCustomDbPath(flags.explicitDb) : undefined;

  if (flags.dryRun) {
    if (baseUrl !== undefined) {
      const parsedBaseUrl = new URL(baseUrl);
      if (isUnspecifiedHost(parsedBaseUrl.hostname)) {
        io.stderr(
          `warning: '${parsedBaseUrl.hostname}' is an unspecified bind address that remote clients cannot reach. Substitute the hostname or IP address clients use to reach this desk.\n`,
        );
      }
      if (config.token !== undefined) {
        for (const plan of targetPlans) {
          plan.token = config.token;
        }
      }
    }

    const result = await applyConnectSetup({
      env: connectEnv,
      targets: targetPlans,
      mode,
      ...(baseUrl !== undefined ? { url: baseUrl } : {}),
      ...(mcpUrl !== undefined ? { mcpUrl } : {}),
      ...(customDbPath !== undefined ? { customDbPath } : {}),
      ...(configPathOverride !== undefined ? { configPathOverride } : {}),
      dryRun: true,
      rule: flags.rule,
      detectedCount,
    });
    result.verification = {
      status: "skipped",
      transport: null,
      protocolVersion: null,
      serverName: null,
      serverVersion: null,
      reason: "dry-run",
    };
    if (flags.json) {
      io.stdout(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      io.stdout(formatConnectSetupText(result));
    }
    if (!result.ok) {
      emitConnectSetupErrors(result, io);
      return 1;
    }
    return 0;
  }

  const uniqueActors = [...new Set(targetPlans.map((plan) => plan.actor))];

  if (mode === "local") {
    await runWithDesk(config, async (desk) => {
      if (roleToGrant !== undefined) {
        for (const actorId of uniqueActors) {
          await desk.actors.assertCanGrantRole(actorId, roleToGrant);
        }
      }
      for (const actorId of uniqueActors) {
        const actor = await desk.actors.ensureActor(actorId, {
          ...(displayName !== undefined ? { name: displayName } : {}),
        });
        if (roleToGrant !== undefined) {
          await desk.actors.grantRole(actor.id, roleToGrant);
        }
      }
    });

    const result = await applyConnectSetup({
      env: connectEnv,
      targets: targetPlans,
      mode: "local",
      ...(customDbPath !== undefined ? { customDbPath } : {}),
      ...(configPathOverride !== undefined ? { configPathOverride } : {}),
      dryRun: false,
      rule: flags.rule,
      detectedCount,
    });
    if (flags.noVerify) {
      result.verification = {
        status: "skipped",
        transport: null,
        protocolVersion: null,
        serverName: null,
        serverVersion: null,
        reason: "disabled (--no-verify)",
      };
    } else if (result.ok && result.clients.length > 0) {
      const primaryClient = result.clients[0];
      if (primaryClient !== undefined) {
        const verification = await verifyLocalMcpHandshake({
          actor: primaryClient.actor,
          dbPath: config.dbPath,
          env: io.env ?? process.env,
          clientVersion: CLI_VERSION,
        });
        result.verification = verification;
        if (verification.status === "failed") {
          result.ok = false;
        }
      }
    }
    if (flags.json) {
      const jsonOut = roleToGrant !== undefined ? { ...result, role: roleToGrant } : result;
      io.stdout(`${JSON.stringify(jsonOut, null, 2)}\n`);
    } else {
      io.stdout(
        formatConnectSetupText(result, {
          ...(roleToGrant !== undefined ? { role: roleToGrant } : {}),
        }),
      );
    }
    if (!result.ok) {
      emitConnectSetupErrors(result, io);
      return 1;
    }
    return 0;
  }

  // Remote auto-setup mode: run full DB mismatch protection before opening writable or writing client configs.
  const remoteBaseUrl = baseUrl ?? normalizeBaseUrl(config.url ?? "");
  const remoteMcpUrl = `${remoteBaseUrl}/mcp`;
  const parsedBaseUrl = new URL(remoteBaseUrl);
  const localDbPath = config.dbPath === ":memory:" ? ":memory:" : resolve(config.dbPath);
  const primaryActor = uniqueActors[0] ?? "agent:assistant";

  if (localDbPath === ":memory:") {
    throw new Error(
      formatDbMismatchError({
        actor: primaryActor,
        baseUrl: remoteBaseUrl,
        localDbPath,
        reason: "memory",
        rotate: flags.rotate,
        ...(roleToGrant !== undefined ? { role: roleToGrant } : {}),
      }),
    );
  }

  assertDbPathUsable(config.dbPath, { allowMissingParent: false });

  const health = await probeServerInfo(remoteBaseUrl, undefined, CONNECT_PROBE_TIMEOUT_MS, {
    redirect: "manual",
  });
  let dbConfirmed = false;
  const local = readDeskIdFromFile(localDbPath);
  if (local.status === "missing") {
    throw new Error(
      formatDbMismatchError({
        actor: primaryActor,
        baseUrl: remoteBaseUrl,
        localDbPath,
        reason: "missing",
        rotate: flags.rotate,
        ...(roleToGrant !== undefined ? { role: roleToGrant } : {}),
      }),
    );
  }
  if (health?.desk_id !== undefined) {
    if (local.status === "error") {
      throw new Error(
        formatDbMismatchError({
          actor: primaryActor,
          baseUrl: remoteBaseUrl,
          localDbPath,
          reason: "unreadable",
          detail: local.message,
          rotate: flags.rotate,
          ...(roleToGrant !== undefined ? { role: roleToGrant } : {}),
        }),
      );
    }
    if (local.status !== "found" || local.deskId !== health.desk_id) {
      throw new Error(
        formatDbMismatchError({
          actor: primaryActor,
          baseUrl: remoteBaseUrl,
          localDbPath,
          reason: "mismatch",
          rotate: flags.rotate,
          ...(roleToGrant !== undefined ? { role: roleToGrant } : {}),
        }),
      );
    }
    dbConfirmed = true;
  }

  const createdDbFile = config.dbPath !== ":memory:" && !existsSync(localDbPath);
  const issuedByActor = new Map<
    string,
    { token: string | null; tokenIssued: boolean; rotated: boolean }
  >();
  let anyTokenIssued = false;

  await runWithDesk(config, async (desk) => {
    if (roleToGrant !== undefined) {
      for (const actorId of uniqueActors) {
        await desk.actors.assertCanGrantRole(actorId, roleToGrant);
      }
    }

    for (const actorId of uniqueActors) {
      const issued = await desk.actors.issueToken(actorId, {
        rotate: flags.rotate,
        ...(displayName !== undefined ? { name: displayName } : {}),
      });
      const previousActor = issued.existedBefore
        ? { token_hash: issued.previousTokenHash }
        : undefined;

      if (
        health !== undefined &&
        !dbConfirmed &&
        issued.tokenIssued &&
        issued.token !== undefined
      ) {
        const verification = await verifyConnectToken(
          remoteBaseUrl,
          issued.token,
          CONNECT_PROBE_TIMEOUT_MS,
        );
        if (verification === "ok") {
          dbConfirmed = true;
        } else if (verification === "unauthorized") {
          let rollbackStatus: RollbackConnectTokenStatus = "failed";
          try {
            rollbackStatus = await rollbackConnectToken(desk.storage, {
              actorId,
              issuedTokenHash: hashActorToken(issued.token),
              previousActor,
            });
          } catch (rollbackError) {
            rollbackStatus = "failed";
            const reason =
              rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
            io.stderr(`note: could not roll back the token written to ${localDbPath}: ${reason}\n`);
          }
          throw new Error(
            formatRejectedTokenError({
              actor: issued.id,
              baseUrl: remoteBaseUrl,
              localDbPath,
              rotate: flags.rotate,
              rotated: issued.rotated,
              ...(roleToGrant !== undefined ? { role: roleToGrant } : {}),
              createdDbFile,
              rollbackStatus,
            }),
          );
        }
      }

      if (issued.tokenIssued) {
        anyTokenIssued = true;
      }
      issuedByActor.set(actorId, {
        token: issued.token ?? config.token ?? null,
        tokenIssued: issued.tokenIssued,
        rotated: issued.rotated,
      });
    }

    if (isUnspecifiedHost(parsedBaseUrl.hostname)) {
      io.stderr(
        `warning: '${parsedBaseUrl.hostname}' is an unspecified bind address that remote clients cannot reach. Substitute the hostname or IP address clients use to reach this desk.\n`,
      );
    }

    if (roleToGrant !== undefined) {
      for (const actorId of uniqueActors) {
        await desk.actors.grantRole(actorId, roleToGrant);
      }
      io.stderr(
        `warning: role ${roleToGrant} granted to ${uniqueActors.join(", ")} on the local desk at ${localDbPath}; --url only sets the server address in the client configs\n`,
      );
    }

    if (!dbConfirmed) {
      io.stderr(
        `${formatUnverifiedDbNote({
          baseUrl: remoteBaseUrl,
          localDbPath,
          tokenIssued: anyTokenIssued,
        })}\n`,
      );
    }
  });

  for (const plan of targetPlans) {
    const info = issuedByActor.get(plan.actor);
    if (info !== undefined) {
      plan.token = info.token;
      plan.tokenIssued = info.tokenIssued;
      plan.rotated = info.rotated;
    }
  }

  const result = await applyConnectSetup({
    env: connectEnv,
    targets: targetPlans,
    mode: "remote",
    url: remoteBaseUrl,
    mcpUrl: remoteMcpUrl,
    ...(configPathOverride !== undefined ? { configPathOverride } : {}),
    dryRun: false,
    rule: flags.rule,
    detectedCount,
  });
  if (flags.noVerify) {
    result.verification = {
      status: "skipped",
      transport: null,
      protocolVersion: null,
      serverName: null,
      serverVersion: null,
      reason: "disabled (--no-verify)",
    };
  } else if (result.ok && result.clients.length > 0) {
    if (!dbConfirmed) {
      result.verification = {
        status: "skipped",
        transport: "http",
        protocolVersion: null,
        serverName: null,
        serverVersion: null,
        reason: "remote server could not be confirmed",
      };
    } else {
      const verifyToken =
        result.clients.find((c) => c.token !== null && c.token.trim() !== "")?.token ??
        flags.explicitToken ??
        config.token;
      const verification = await verifyRemoteMcpHandshake({
        mcpUrl: remoteMcpUrl,
        ...(verifyToken !== undefined ? { token: verifyToken } : {}),
        clientVersion: CLI_VERSION,
        ...(io.fetch !== undefined ? { fetchFn: io.fetch } : {}),
      });
      result.verification = verification;
      if (verification.status === "failed") {
        result.ok = false;
      }
    }
  }
  if (flags.json) {
    const jsonOut = roleToGrant !== undefined ? { ...result, role: roleToGrant } : result;
    io.stdout(`${JSON.stringify(jsonOut, null, 2)}\n`);
  } else {
    io.stdout(
      formatConnectSetupText(result, {
        ...(roleToGrant !== undefined ? { role: roleToGrant } : {}),
      }),
    );
  }
  if (!result.ok) {
    emitConnectSetupErrors(result, io);
    return 1;
  }
  return 0;
}

/**
 * Main CLI dispatcher. Thin adapter over core services and `@loredesk/server`.
 * Returns process exit code (0 on success, 1 on error).
 */
export async function runCli(argv: readonly string[], io: CliIo = defaultIo): Promise<number> {
  const env = io.env ?? process.env;
  let parsedCommand: string | undefined;
  let parsedConfig: CliConfig | undefined;
  try {
    const parsed = parseCliArgs(argv, env);
    parsedCommand = parsed.command;
    parsedConfig = parsed.config;

    if (parsed.flags.version) {
      io.stdout(`${CLI_VERSION}\n`);
      return 0;
    }
    if (parsed.flags.help || parsed.command === "help") {
      io.stdout(formatHelp());
      return 0;
    }

    const { command, positionals, config, flags } = parsed;
    const defaultActor = config.actor ?? DEFAULT_LOCAL_ACTOR;

    switch (command) {
      case "init": {
        if (positionals.length > 0) {
          throw new Error(
            "Usage: loredesk init [--template <name> | --list-templates] [--db <path>] [--as <actor>] [--json]",
          );
        }
        if (flags.listTemplates && flags.template !== undefined) {
          throw new Error("Cannot combine --list-templates with --template.");
        }
        if (flags.listTemplates) {
          const allTemplates = await loadAllTemplates();
          if (flags.json) {
            io.stdout(
              `${JSON.stringify({ templates: allTemplates.map(toTemplateListItem) }, null, 2)}\n`,
            );
            return 0;
          }
          io.stdout(formatTemplateListText(allTemplates));
          return 0;
        }
        if (config.dbPath === ":memory:") {
          throw new Error(
            "Cannot initialize an in-memory database (':memory:'). Pass a file path with --db <path> or omit --db to use ./lore.db.",
          );
        }
        const loaded =
          flags.template !== undefined ? await loadTemplate(flags.template) : undefined;
        const dbPath = resolve(config.dbPath);
        if (existsSync(dbPath)) {
          throw new Error(
            `Database already exists at ${dbPath}. Pick another path with --db <path> or delete the existing file first.`,
          );
        }
        assertDbPathUsable(dbPath, { allowMissingParent: true });
        try {
          await mkdir(dirname(dbPath), { recursive: true });
        } catch (err) {
          if (
            err &&
            typeof err === "object" &&
            "code" in err &&
            (err.code === "EEXIST" || err.code === "ENOTDIR")
          ) {
            throw new Error(
              `Cannot open database '${dbPath}': a parent path component is not a directory.`,
            );
          }
          throw err;
        }
        const customDbPath = resolveCustomDbPath(flags.explicitDb);
        const desk = await openDesk({
          path: dbPath,
          agentWrites: config.agentWrites,
        });
        let output: InitOutput;
        try {
          let conceptsImported = 0;
          const warnings = [];
          const actorsAdded: { id: string; name: string }[] = [];

          if (loaded !== undefined) {
            const imported = await importBundle(desk.changes, defaultActor, {
              dir: loaded.dir,
              log: `init template ${loaded.name}`,
            });
            conceptsImported = imported.concepts.length;
            warnings.push(...imported.warnings);

            for (const actor of loaded.manifest.suggested_actors) {
              const added = await desk.actors.addActor(actor.id, {
                name: actor.name,
                withToken: false,
              });
              actorsAdded.push({ id: added.id, name: added.name });
            }
          }

          const recommendedFlags = loaded?.manifest.recommended_flags ?? {};
          output = {
            dbPath,
            template: loaded?.name ?? null,
            conceptsImported,
            actorsAdded,
            recommendedFlags,
            nextCommands: buildInitNextCommands({
              ...(customDbPath !== undefined ? { customDbPath } : {}),
              recommendedFlags,
              suggestedActors: actorsAdded,
            }),
            warnings,
          };
        } catch (error) {
          // Init created this file; do not leave a half-initialized desk behind.
          await desk.close();
          await Promise.all(
            ["", "-wal", "-shm", "-journal"].map((suffix) => rm(dbPath + suffix, { force: true })),
          );
          throw error;
        }
        await desk.close();

        if (flags.json) {
          io.stdout(`${JSON.stringify(output, null, 2)}\n`);
          return 0;
        }
        io.stdout(formatInitText(output));
        for (const w of output.warnings) {
          io.stderr(`warning [${w.code}] ${w.path}: ${w.message}\n`);
        }
        return 0;
      }

      case "serve":
        return await runServe(config, io);

      case "mcp":
        return await runMcp(config, io);

      case "connect": {
        if (positionals.length > 1) {
          throw new Error(
            "Usage: loredesk connect [<client>|<actor>] [--client <names>] [--config <path>] [--no-verify] [--status] [--dry-run] [--rule] [--print] [--url <base url>] [--rotate] [--role <role>] [--db <path>] [--json]",
          );
        }
        const positional = positionals[0];
        const positionalClient =
          positional !== undefined ? tryParseConnectClient(positional) : null;

        if (positionalClient !== null) {
          if (flags.print) {
            throw new Error("Cannot combine a positional client with --print.");
          }
          if (flags.client !== undefined) {
            throw new Error("Cannot specify both a positional client and --client.");
          }
          if (flags.status) {
            return await runConnectStatusMode(undefined, config, flags, io, [positionalClient]);
          }
          return await runConnectAutoSetupMode(undefined, config, flags, io, [positionalClient]);
        }

        if (positional !== undefined && !positional.includes(":")) {
          throw new Error(
            `Unknown client '${positional}'. Supported clients: ${CONNECT_CLIENT_IDS.join(", ")} (or pass an actor ID such as 'agent:<name>' or 'human:<name>').`,
          );
        }

        if (flags.print) {
          if (
            flags.status ||
            flags.dryRun ||
            flags.rule ||
            flags.client !== undefined ||
            flags.config !== undefined ||
            flags.noVerify
          ) {
            throw new Error(
              "Cannot combine --print with --status, --dry-run, --rule, --client, --config, or --no-verify.",
            );
          }
          const actorId = positional ?? config.actor ?? "agent:assistant";
          return await runConnectSnippetMode(actorId, config, flags, io);
        }

        // Preserve 100% backward compatibility for `loredesk connect <actor>` snippet mode
        // whenever a positional <actor> is given without the auto-setup/status flags.
        const isLegacySnippetMode =
          positional !== undefined &&
          flags.client === undefined &&
          flags.config === undefined &&
          !flags.noVerify &&
          !flags.status &&
          !flags.dryRun &&
          !flags.rule;
        if (isLegacySnippetMode) {
          return await runConnectSnippetMode(positional, config, flags, io);
        }

        if (flags.status) {
          return await runConnectStatusMode(positional, config, flags, io);
        }

        return await runConnectAutoSetupMode(positional, config, flags, io);
      }

      case "import": {
        const sourcePath = positionals[0] ?? (flags.from === "agents-md" ? "." : undefined);
        if (!sourcePath) {
          throw new Error(
            "Usage: loredesk import <path> [--from okf|markdown|agents-md|obsidian|notion|confluence|github] [--on-conflict skip|overwrite | --on-existing update|skip|error] [--prefix <path>] [--state open|closed|all] [--dry-run] (auto-detects source format when --from is omitted)",
          );
        }
        if (flags.onConflict !== undefined && flags.onExisting !== undefined) {
          throw new LoredeskError(
            "INVALID_INPUT",
            "Cannot combine --on-conflict and --on-existing",
          );
        }
        const onExisting =
          flags.onConflict !== undefined
            ? parseOnConflict(flags.onConflict)
            : parseOnExisting(flags.onExisting, "update");
        const from = flags.from ?? (await detectImportSource(sourcePath));
        const env = io.env ?? process.env;
        const formatImportOutput = (
          result: ImportResult & { skipped_sources?: { path: string; reason: string }[] },
        ): void => {
          if (flags.json) {
            io.stdout(`${JSON.stringify(result, null, 2)}\n`);
            return;
          }
          const sectionText = result.sections_updated
            ? `, ${result.sections_updated} section(s) updated`
            : "";
          if (flags.dryRun) {
            const skipCount = result.skipped.length + (result.skipped_sources?.length ?? 0);
            io.stdout(
              `Would import ${result.concepts.length} concept(s) (${result.created} create, ${result.updated} update, ${result.unchanged} unchanged, ${skipCount} skip${sectionText}) (dry run — no changes written).\n`,
            );
            if (result.samples) {
              if (result.samples.create.length > 0) {
                io.stdout(`  create: ${result.samples.create.join(", ")}\n`);
              }
              if (result.samples.update.length > 0) {
                io.stdout(`  update: ${result.samples.update.join(", ")}\n`);
              }
              if (result.samples.skip.length > 0) {
                io.stdout(`  skip: ${result.samples.skip.join(", ")}\n`);
              }
            }
          } else {
            const changeText = result.change ? ` (${result.change})` : "";
            io.stdout(
              `Imported ${result.concepts.length} concept(s) (${result.created} created, ${result.updated} updated, ${result.unchanged} unchanged, ${result.skipped.length} skipped${sectionText})${changeText}.\n`,
            );
          }
          for (const item of result.skipped_sources ?? []) {
            io.stderr(`skipped ${item.path}: ${item.reason}\n`);
          }
          for (const w of result.warnings) {
            io.stderr(`warning [${w.code}] ${w.path}: ${w.message}\n`);
          }
        };

        await runWithDesk(
          config,
          async (desk) => {
            if (from === "okf") {
              const result = await importBundle(desk.changes, defaultActor, {
                dir: sourcePath,
                onExisting,
                ...(flags.defaultType !== undefined ? { defaultType: flags.defaultType } : {}),
                ...(flags.log !== undefined ? { log: flags.log } : {}),
                ...(flags.prefix !== undefined ? { prefix: flags.prefix } : {}),
                ...(flags.dryRun ? { dryRun: true } : {}),
              });
              formatImportOutput(result);
              return;
            }

            // SECURITY: never forward --token / config.token / LOREDESK_TOKEN to GitHub.
            const githubToken =
              from === "github" ? (flags.githubToken ?? env.GITHUB_TOKEN) : undefined;
            const githubOptions =
              from === "github"
                ? {
                    ...(flags.state !== undefined ? { state: flags.state } : {}),
                    ...(githubToken !== undefined && githubToken.trim() !== ""
                      ? { token: githubToken.trim() }
                      : {}),
                    ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
                  }
                : undefined;

            const result = await importFrom(desk.changes, defaultActor, {
              source: from,
              path: sourcePath,
              onExisting,
              ...(flags.defaultType !== undefined ? { defaultType: flags.defaultType } : {}),
              ...(flags.log !== undefined ? { log: flags.log } : {}),
              ...(flags.prefix !== undefined ? { prefix: flags.prefix } : {}),
              ...(flags.dryRun ? { dryRun: true } : {}),
              ...(githubOptions !== undefined ? { github: githubOptions } : {}),
            });
            formatImportOutput(result);
          },
          env,
        );
        return 0;
      }

      case "clone": {
        const source = positionals[0];
        if (!source) {
          throw new Error(
            "Usage: loredesk clone <source> [--force] [--allow-private] [--on-existing skip|update|error] [--db <path>] [--as <actor>] [--json]",
          );
        }
        assertDbPathUsable(config.dbPath, { allowMissingParent: false });
        const onExisting = parseOnExisting(flags.onExisting, "skip");
        const env = io.env ?? process.env;

        const resolved = await resolveCloneSource(source, {
          allowPrivate: flags.allowPrivate,
          ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
          ...(io.dnsLookup !== undefined ? { lookup: io.dnsLookup } : {}),
        });

        let result!: ImportResult;
        await runWithDesk(
          config,
          async (desk) => {
            const countRow = await desk.storage.get<{ count: number | string }>(
              "SELECT COUNT(*) AS count FROM concepts",
            );
            const existingCount = Number(countRow?.count ?? 0);
            if (existingCount > 0 && !flags.force) {
              throw new Error(
                `Target desk is not empty (${existingCount} concept(s)). Pass --force to clone into a non-empty desk.`,
              );
            }
            result = await importFiles(desk.changes, defaultActor, resolved.files, {
              onExisting,
              log: flags.log ?? `clone ${resolved.resolvedSource}`,
              provenance: resolved.provenance,
            });
          },
          env,
        );

        const resolvedSource = resolved.resolvedSource;
        if (flags.json) {
          io.stdout(`${JSON.stringify({ source: resolvedSource, ...result }, null, 2)}\n`);
          return 0;
        }
        const changeText = result.change ? ` (${result.change})` : "";
        const sectionText = result.sections_updated
          ? `, ${result.sections_updated} section(s) updated`
          : "";
        io.stdout(
          `Cloned ${result.concepts.length} concept(s) (${result.created} created, ${result.updated} updated, ${result.skipped.length} skipped${sectionText}) from ${resolvedSource}${changeText}.\n`,
        );
        for (const w of result.warnings) {
          io.stderr(`warning [${w.code}] ${w.path}: ${w.message}\n`);
        }
        return 0;
      }

      case "export": {
        const dir = positionals[0];
        if (!dir) throw new Error("Usage: loredesk export <dir>");
        await runWithDesk(config, async (desk) => {
          const result = await exportBundle(desk.storage, {
            dir,
            includeDrafts: flags.includeDrafts,
            ...(flags.asOf !== undefined ? { asOf: flags.asOf } : {}),
          });
          if (flags.json) {
            io.stdout(`${JSON.stringify(result, null, 2)}\n`);
            return;
          }
          const asOfText = result.asOfChange ? ` (as of ${result.asOfChange})` : "";
          io.stdout(
            `Exported ${result.concepts} concept(s) (${result.files.length} files, ${result.events} events) to ${result.dir}${asOfText}.\n`,
          );
        });
        return 0;
      }

      case "agents": {
        const sub = positionals[0] ?? "status";
        if (sub !== "status") {
          throw new Error(
            "Usage: loredesk agents status [--stale-hours <n>] [--project <slug>] [--db <path> | --url <url>] [--json]",
          );
        }
        const projectFilter = parseOptionalNonEmptyFlag("--project", flags.project);
        const query: { stale_after_hours?: number; project?: string } = {};
        if (flags.staleHours !== undefined) query.stale_after_hours = flags.staleHours;
        if (projectFilter !== undefined) query.project = projectFilter;

        let snapshot: AgentCoordinationOutput;
        if (config.url !== undefined) {
          const client = createRemoteClient(config);
          snapshot = await client.getAgentCoordination(query);
        } else {
          const actor = parseActorId(defaultActor).id;
          let localSnapshot: AgentCoordinationOutput | undefined;
          await runWithDesk(
            config,
            async (desk) => {
              const acl = await desk.acl.viewFor(actor);
              localSnapshot = await desk.coordination.getAgentCoordination(query, { acl });
            },
            io.env ?? process.env,
          );
          if (!localSnapshot) {
            throw new Error("Failed to load agent coordination snapshot");
          }
          snapshot = localSnapshot;
        }

        if (flags.json) {
          io.stdout(`${JSON.stringify(snapshot, null, 2)}\n`);
          return 0;
        }

        const s = snapshot.summary;
        io.stdout(
          `Agents: ${s.active_agents}/${s.total_agents} active | Claimed: ${s.claimed_tasks} | Waiting chains: ${s.waiting_chains} | Stale (>${snapshot.stale_after_hours}h): ${s.stale_claims}\n`,
        );
        if (snapshot.agents.length === 0) {
          io.stdout("No registered agents.\n");
        } else {
          for (const ag of snapshot.agents) {
            const claimsLabel =
              ag.claimed_tasks.length > 0
                ? ag.claimed_tasks
                    .map((t) => `${t.short_id}${t.is_stale ? " [STALE]" : ""}`)
                    .join(", ")
                : "none";
            io.stdout(
              `  ${ag.actor_id}  [${ag.status}]  claims: ${claimsLabel}${ag.waiting_on_count > 0 ? `  waiting_on: ${ag.waiting_on_count}` : ""}\n`,
            );
          }
        }
        if (snapshot.waiting_chains.length > 0) {
          io.stdout("Waiting chains:\n");
          for (const chain of snapshot.waiting_chains) {
            const path = chain.nodes.map((n) => n.short_id).join(" -> ");
            io.stdout(
              `  ${chain.chain_id} (${chain.root_owner ?? "unassigned"}): ${path}${chain.has_cycle ? " [CYCLE]" : ""}\n`,
            );
          }
        }
        return 0;
      }

      case "task": {
        const sub = positionals[0];
        if (sub === "handoff") {
          const rawId = positionals[1];
          if (!rawId || positionals.length > 2) {
            throw new Error(
              'Usage: loredesk task handoff <id> [--to <actor> | --release] [--note "..."] [--expect-owner <actor>] [--expect-version <n>] [--json]',
            );
          }
          const hasTo = flags.to !== undefined && flags.to.trim() !== "";
          if ((hasTo && flags.release) || (!hasTo && !flags.release)) {
            throw new Error(
              "Specify exactly one of --to <actor> or --release for `loredesk task handoff`",
            );
          }
          const id = rawId.startsWith("tasks/") ? rawId : `tasks/${rawId}`;
          const body: RestTaskHandoffBody = flags.release
            ? { action: "release", to_actor: null }
            : { action: "reassign", to_actor: flags.to?.trim() ?? "" };
          if (flags.note !== undefined && flags.note.trim() !== "") {
            body.note = flags.note.trim();
          }
          if (flags.expectOwner !== undefined) {
            const trimmed = flags.expectOwner.trim();
            body.expected_lease_owner =
              trimmed === "" || trimmed.toLowerCase() === "null" ? null : trimmed;
          }
          if (flags.expectVersion !== undefined) {
            body.expected_version = flags.expectVersion;
          }
          if (flags.leaseSeconds !== undefined) {
            body.lease_seconds = flags.leaseSeconds;
          }

          let result: TaskHandoffResult;
          if (config.url !== undefined) {
            const client = createRemoteClient(config);
            result = await client.handoffTask(id, body);
          } else {
            const actor = parseActorId(defaultActor).id;
            let localResult: TaskHandoffResult | undefined;
            await runWithDesk(
              config,
              async (desk) => {
                const acl = await desk.acl.viewFor(actor);
                localResult = await desk.tasks.taskHandoff(
                  actor,
                  { id, ...stripUndefined(body) },
                  { acl },
                );
              },
              io.env ?? process.env,
            );
            if (!localResult) {
              throw new Error("Failed to execute task handoff");
            }
            result = localResult;
          }

          if (flags.json) {
            io.stdout(`${JSON.stringify(result, null, 2)}\n`);
            return 0;
          }
          if (result.action === "reassign") {
            io.stdout(
              `Handed off ${result.id} from ${result.previous_lease_owner ?? "unassigned"} to ${result.lease_owner} (v${result.version})\n`,
            );
          } else {
            io.stdout(
              `Released ${result.id} from ${result.previous_lease_owner ?? "unassigned"} back to open queue (v${result.version})\n`,
            );
          }
          return 0;
        }

        if (sub === "done") {
          const rawId = positionals[1];
          if (!rawId || positionals.length > 2) {
            throw new Error(
              'Usage: loredesk task done <id> [--result "..."] [--as human:<name>] [--db <path> | --url <url>] [--json]',
            );
          }
          const id = rawId.startsWith("tasks/") ? rawId : `tasks/${rawId}`;
          const body: RestTaskDoneBody = {};
          if (flags.result !== undefined) {
            body.result = flags.result;
          }

          let result: TaskCompleteHumanOutput;
          if (config.url !== undefined) {
            const client = createRemoteClient(config);
            result = await client.completeTaskHuman(id, body);
          } else {
            let localResult: TaskCompleteHumanOutput | undefined;
            await runWithDesk(
              config,
              async (desk) => {
                const actor = await resolveHumanTaskActor(desk, id, config.actor);
                const acl = await desk.acl.viewFor(actor);
                localResult = await desk.tasks.taskCompleteHuman(
                  actor,
                  { id, ...stripUndefined(body) },
                  { acl },
                );
              },
              io.env ?? process.env,
            );
            if (!localResult) {
              throw new Error("Failed to complete task");
            }
            result = localResult;
          }

          if (flags.json) {
            io.stdout(`${JSON.stringify(result, null, 2)}\n`);
            return 0;
          }
          io.stdout(
            `Completed ${result.id} as ${result.completed_by} (v${result.version}): ${result.result}\n`,
          );
          if (result.unblocked_parent !== undefined) {
            io.stdout(`Unblocked ${result.unblocked_parent}\n`);
          }
          return 0;
        }

        if (sub === "approve") {
          const rawId = positionals[1];
          if (!rawId || positionals.length > 2) {
            throw new Error(
              'Usage: loredesk task approve <id> [--result "..."] [--note "..."] [--as human:<name>] [--db <path> | --url <url>] [--json]',
            );
          }
          const id = rawId.startsWith("tasks/") ? rawId : `tasks/${rawId}`;
          const body: RestTaskApproveClosureBody = {};
          if (flags.result !== undefined) {
            body.result = flags.result;
          }
          if (flags.note !== undefined) {
            body.comment = flags.note;
          }

          let result: TaskApproveClosureOutput;
          if (config.url !== undefined) {
            const client = createRemoteClient(config);
            result = await client.approveTaskClosure(id, body);
          } else {
            let localResult: TaskApproveClosureOutput | undefined;
            await runWithDesk(
              config,
              async (desk) => {
                const actor = await resolveHumanTaskActor(desk, id, config.actor);
                const acl = await desk.acl.viewFor(actor);
                localResult = await desk.tasks.taskApproveClosure(
                  actor,
                  { id, ...stripUndefined(body) },
                  { acl },
                );
              },
              io.env ?? process.env,
            );
            if (!localResult) {
              throw new Error("Failed to approve task closure");
            }
            result = localResult;
          }

          if (flags.json) {
            io.stdout(`${JSON.stringify(result, null, 2)}\n`);
            return 0;
          }
          io.stdout(
            `Approved ${result.id} (proposed by ${result.proposed_by}, approved by ${result.approved_by}, v${result.version}): ${result.result}\n`,
          );
          if (result.unblocked_parent !== undefined) {
            io.stdout(`Unblocked ${result.unblocked_parent}\n`);
          }
          return 0;
        }

        if (sub === "dismiss") {
          const rawId = positionals[1];
          if (!rawId || positionals.length > 2) {
            throw new Error(
              'Usage: loredesk task dismiss <id> [--reason "..."] [--as human:<name>] [--db <path> | --url <url>] [--json]',
            );
          }
          const id = rawId.startsWith("tasks/") ? rawId : `tasks/${rawId}`;
          const body: RestTaskDismissClosureBody = {};
          if (flags.reason !== undefined) {
            body.reason = flags.reason;
          }

          let result: TaskDismissClosureOutput;
          if (config.url !== undefined) {
            const client = createRemoteClient(config);
            result = await client.dismissTaskClosure(id, body);
          } else {
            let localResult: TaskDismissClosureOutput | undefined;
            await runWithDesk(
              config,
              async (desk) => {
                const actor = await resolveHumanTaskActor(desk, id, config.actor);
                const acl = await desk.acl.viewFor(actor);
                localResult = await desk.tasks.taskDismissClosure(
                  actor,
                  { id, ...stripUndefined(body) },
                  { acl },
                );
              },
              io.env ?? process.env,
            );
            if (!localResult) {
              throw new Error("Failed to dismiss task closure");
            }
            result = localResult;
          }

          if (flags.json) {
            io.stdout(`${JSON.stringify(result, null, 2)}\n`);
            return 0;
          }
          io.stdout(
            `Dismissed closure proposal on ${result.id} (proposed by ${result.proposed_by}, dismissed by ${result.dismissed_by}, state=${result.state}, v${result.version})\n`,
          );
          return 0;
        }

        if (sub === "reorder") {
          const rawIds = positionals.slice(1);
          if (rawIds.length === 0) {
            throw new Error(
              "Usage: loredesk task reorder <id1> <id2> ... [--start <n>] [--as <actor>] [--db <path> | --url <url>] [--json]",
            );
          }
          const task_ids = rawIds.map((rawId) =>
            /^t-[a-z2-7]{6}$/.test(rawId) ? `tasks/${rawId}` : rawId,
          );
          const input = {
            task_ids,
            ...(flags.start !== undefined ? { start: flags.start } : {}),
          };

          let result: TaskReorderResult;
          if (config.url !== undefined) {
            const client = createRemoteClient(config);
            result = await client.taskReorder(input);
          } else {
            const actor = parseActorId(defaultActor).id;
            let localResult: TaskReorderResult | undefined;
            await runWithDesk(
              config,
              async (desk) => {
                const acl = await desk.acl.viewFor(actor);
                localResult = await desk.tasks.taskReorder(actor, input, { acl });
              },
              io.env ?? process.env,
            );
            if (!localResult) {
              throw new Error("Failed to reorder tasks");
            }
            result = localResult;
          }

          if (flags.json) {
            io.stdout(`${JSON.stringify(result, null, 2)}\n`);
            return 0;
          }
          io.stdout(`Reordered ${result.reordered.length} task(s):\n`);
          for (const item of result.reordered) {
            io.stdout(`  ${item.id}  sort_order=${item.sort_order}  (v${item.version})\n`);
          }
          return 0;
        }

        throw new Error(
          'Usage: loredesk task <handoff|done|approve|dismiss|reorder> <id> [options]\n  loredesk task handoff <id> [--to <actor> | --release] [--note "..."] [--json]\n  loredesk task done <id> [--result "..."] [--as human:<name>] [--json]\n  loredesk task approve <id> [--result "..."] [--note "..."] [--as human:<name>] [--json]\n  loredesk task dismiss <id> [--reason "..."] [--as human:<name>] [--json]\n  loredesk task reorder <id1> <id2> ... [--start <n>] [--as <actor>] [--json]',
        );
      }

      case "actor": {
        const sub = positionals[0];
        if (sub === "add") {
          if (config.url !== undefined) {
            throw new Error(
              flags.role !== undefined
                ? "Actor roles can only be managed on the desk host with --db; --url is not supported"
                : "Actors can only be added on the desk host with --db; --url is not supported",
            );
          }
          const actorId = positionals[1];
          if (!actorId) {
            throw new Error(
              "Usage: loredesk actor add <id> [--name <display-name>] [--print-token] [--role <role>]",
            );
          }
          const roleToGrant = parseRoleFlag(flags.role);
          const displayName = parseOptionalNonEmptyFlag("--name", flags.name);
          await runWithDesk(config, async (desk) => {
            if (roleToGrant !== undefined) {
              await desk.actors.assertCanGrantRole(actorId, roleToGrant);
            }
            const added = await desk.actors.addActor(actorId, {
              withToken: flags.printToken,
              ...(displayName !== undefined ? { name: displayName } : {}),
            });
            if (roleToGrant !== undefined) {
              await desk.actors.grantRole(added.id, roleToGrant);
            }
            if (flags.json) {
              const jsonOut =
                roleToGrant !== undefined ? { ...added, roles: [roleToGrant] } : added;
              io.stdout(`${JSON.stringify(jsonOut, null, 2)}\n`);
              return;
            }
            io.stdout(`Added actor ${added.id} (${added.name})\n`);
            if (roleToGrant !== undefined) {
              io.stdout(`Granted role ${roleToGrant} to ${added.id}\n`);
            }
            if (added.token !== undefined) {
              io.stdout(`Token: ${added.token}\n`);
            }
          });
          return 0;
        }
        if (sub === "list") {
          await runWithDesk(config, async (desk) => {
            const actors = await desk.actors.listActors();
            if (flags.json) {
              io.stdout(`${JSON.stringify({ actors }, null, 2)}\n`);
              return;
            }
            if (actors.length === 0) {
              io.stdout("No actors registered.\n");
              return;
            }
            for (const actor of actors) {
              const tokenBadge = actor.has_token ? " [token]" : "";
              io.stdout(`${actor.id}\t${actor.name}${tokenBadge}\n`);
            }
          });
          return 0;
        }
        if (sub === "role") {
          if (config.url !== undefined) {
            throw new Error(
              "Actor roles can only be managed on the desk host with --db; --url is not supported",
            );
          }
          const action = positionals[1];
          if (action === "grant") {
            const actorId = positionals[2];
            const role = positionals[3];
            if (!actorId || !role) {
              throw new Error("Usage: loredesk actor role grant <actor> <role>");
            }
            const validRole = parseRoleFlag(role);
            if (!validRole) {
              throw new Error("Usage: loredesk actor role grant <actor> <role>");
            }
            await runWithDesk(config, async (desk) => {
              const record = await desk.actors.grantRole(actorId, validRole);
              if (flags.json) {
                io.stdout(`${JSON.stringify(record, null, 2)}\n`);
                return;
              }
              io.stdout(`Granted role ${record.role} to ${record.actor}\n`);
            });
            return 0;
          }
          if (action === "revoke") {
            const actorId = positionals[2];
            const role = positionals[3];
            if (!actorId || !role) {
              throw new Error("Usage: loredesk actor role revoke <actor> <role>");
            }
            const validRole = parseRoleFlag(role);
            if (!validRole) {
              throw new Error("Usage: loredesk actor role revoke <actor> <role>");
            }
            await runWithDesk(config, async (desk) => {
              const normalizedActor = parseActorId(actorId).id;
              const revoked = await desk.actors.revokeRole(normalizedActor, validRole);
              if (flags.json) {
                io.stdout(
                  `${JSON.stringify({ actor: normalizedActor, role: validRole, revoked }, null, 2)}\n`,
                );
                return;
              }
              if (revoked) {
                io.stdout(`Revoked role ${validRole} from ${normalizedActor}\n`);
              } else {
                io.stdout(`Actor ${normalizedActor} did not hold role ${validRole}\n`);
              }
            });
            return 0;
          }
          if (action === "list") {
            const actorId = positionals[2];
            await runWithDesk(config, async (desk) => {
              if (actorId !== undefined) {
                const normalizedActor = parseActorId(actorId).id;
                const roles = await desk.actors.listRoles(normalizedActor);
                if (flags.json) {
                  io.stdout(`${JSON.stringify({ actor: normalizedActor, roles }, null, 2)}\n`);
                  return;
                }
                if (roles.length === 0) {
                  io.stdout(`No roles granted to ${normalizedActor}.\n`);
                  return;
                }
                for (const r of roles) {
                  io.stdout(`${r}\n`);
                }
                return;
              }
              const records = await desk.actors.listAllRoles();
              if (flags.json) {
                io.stdout(`${JSON.stringify({ roles: records }, null, 2)}\n`);
                return;
              }
              if (records.length === 0) {
                io.stdout("No actor roles granted.\n");
                return;
              }
              for (const record of records) {
                io.stdout(`${record.actor}\t${record.role}\t${record.granted_at}\n`);
              }
            });
            return 0;
          }
          throw new Error(
            "Usage: loredesk actor role grant <actor> <role> | revoke <actor> <role> | list [<actor>]",
          );
        }
        throw new Error(
          "Usage: loredesk actor add <id> [--name <display-name>] [--print-token] [--role <role>] | loredesk actor list | loredesk actor role grant|revoke|list",
        );
      }

      case "search": {
        const query = positionals.join(" ").trim();
        if (query === "") {
          throw new Error(
            "Usage: loredesk search <query> [--type <type>] [--limit <n>] [--as <actor>] [--db <path> | --url <url>] [--json]",
          );
        }
        const typeFilter = parseOptionalNonEmptyFlag("--type", flags.type);
        const input: SearchInput = {
          query,
          ...(typeFilter !== undefined ? { type: typeFilter } : {}),
          ...(flags.tags !== undefined && flags.tags.length > 0 ? { tags: flags.tags } : {}),
          ...(flags.includeDrafts ? { include_drafts: true } : {}),
          ...(flags.limit !== undefined ? { limit: flags.limit } : {}),
          ...(flags.asOf !== undefined ? { as_of: flags.asOf } : {}),
        };

        let result: ToolOutput<"search">;
        if (config.url !== undefined) {
          const client = createRemoteClient(config);
          result = await client.search(input);
        } else {
          const actor = parseActorId(defaultActor).id;
          let localResult: ToolOutput<"search"> | undefined;
          await runWithDesk(
            config,
            async (desk) => {
              const acl = await desk.acl.viewFor(actor);
              localResult = await desk.search.search(input, { acl });
            },
            io.env ?? process.env,
          );
          result = localResult ?? { hits: [] };
        }

        if (flags.json) {
          io.stdout(`${JSON.stringify(result, null, 2)}\n`);
          return 0;
        }
        io.stdout(formatSearchText(result));
        return 0;
      }

      case "write": {
        const id = positionals[0];
        if (!id || positionals.length > 1) {
          throw new Error(
            "Usage: loredesk write <id> [--title <title>] [--body <text> | --file <path>] [--type <type>] [--tags <t1,t2>] [--status <draft|published|archived>] [--as <actor>] [--db <path> | --url <url>] [--json]",
          );
        }
        validateConceptId(id);
        const explicitType = parseOptionalNonEmptyFlag("--type", flags.type);
        const body = await resolveWriteBody(flags, io);

        let result: ToolOutput<"write">;
        if (config.url !== undefined) {
          const client = createRemoteClient(config);
          let existing: { version: number; type: string } | undefined;
          try {
            const found = await client.readConcept(id);
            existing = { version: found.version, type: found.type };
          } catch (err) {
            if (
              !(
                err instanceof LoredeskClientError &&
                err.status === 404 &&
                err.code === "NOT_FOUND"
              )
            ) {
              throw err;
            }
          }
          const writeInput: WriteInput = {
            id,
            type: explicitType ?? existing?.type ?? DEFAULT_CONCEPT_TYPE,
            body,
            ...(flags.title !== undefined ? { title: flags.title } : {}),
            ...(flags.tags !== undefined ? { tags: flags.tags } : {}),
            ...(flags.conceptStatus !== undefined ? { status: flags.conceptStatus } : {}),
            ...(flags.log !== undefined ? { log: flags.log } : {}),
            ...(existing !== undefined ? { expected_version: existing.version } : {}),
          };
          result = await client.write(writeInput);
        } else {
          const actor = parseActorId(defaultActor).id;
          let localResult: ToolOutput<"write"> | undefined;
          await runWithDesk(
            config,
            async (desk) => {
              const acl = await desk.acl.viewFor(actor);
              const readRes = await desk.changes.read({ ids: [id] }, { acl });
              const existing = readRes.concepts[0];
              const writeInput: WriteInput = {
                id,
                type: explicitType ?? existing?.type ?? DEFAULT_CONCEPT_TYPE,
                body,
                ...(flags.title !== undefined ? { title: flags.title } : {}),
                ...(flags.tags !== undefined ? { tags: flags.tags } : {}),
                ...(flags.conceptStatus !== undefined ? { status: flags.conceptStatus } : {}),
                ...(flags.log !== undefined ? { log: flags.log } : {}),
                ...(existing !== undefined ? { expected_version: existing.version } : {}),
              };
              const written = await desk.changes.write(actor, writeInput, { acl });
              localResult = {
                id: written.id,
                version: written.version,
                status: written.status,
                broken_links: written.broken_links,
              };
            },
            io.env ?? process.env,
          );
          if (!localResult) {
            throw new Error("Write produced no result");
          }
          result = localResult;
        }

        if (flags.json) {
          io.stdout(`${JSON.stringify(result, null, 2)}\n`);
          return 0;
        }
        io.stdout(`Wrote ${result.id} v${result.version} (${result.status})\n`);
        if (result.broken_links.length > 0) {
          io.stderr(`warning: broken link(s): ${result.broken_links.join(", ")}\n`);
        }
        return 0;
      }

      case "acl": {
        if (config.url !== undefined) {
          throw new Error(
            "ACL rules can only be managed on the desk host with --db; --url is not supported",
          );
        }
        const action = positionals[0];
        if (action === "set") {
          const actorId = positionals[1];
          const prefix = positionals[2];
          const access = positionals[3];
          if (
            actorId === undefined ||
            actorId === "" ||
            prefix === undefined ||
            access === undefined ||
            access === "" ||
            positionals.length > 4
          ) {
            throw new Error(
              "Usage: loredesk acl set <actor> <prefix> <none|read|write> (use '' for root)",
            );
          }
          const validAccess = validateAclAccess(access);
          await runWithDesk(config, async (desk) => {
            const rule = await desk.acl.set(actorId, prefix, validAccess);
            if (flags.json) {
              io.stdout(`${JSON.stringify(rule, null, 2)}\n`);
              return;
            }
            const prefixLabel = rule.prefix === "" ? "''" : rule.prefix;
            io.stdout(`Set ACL ${rule.actor} ${prefixLabel} -> ${rule.access}\n`);
          });
          return 0;
        }
        if (action === "unset") {
          const actorId = positionals[1];
          const prefix = positionals[2];
          if (
            actorId === undefined ||
            actorId === "" ||
            prefix === undefined ||
            positionals.length > 3
          ) {
            throw new Error("Usage: loredesk acl unset <actor> <prefix> (use '' for root)");
          }
          await runWithDesk(config, async (desk) => {
            const removed = await desk.acl.unset(actorId, prefix);
            if (flags.json) {
              io.stdout(`${JSON.stringify(removed, null, 2)}\n`);
              return;
            }
            const prefixLabel = removed.prefix === "" ? "''" : removed.prefix;
            io.stdout(`Removed ACL ${removed.actor} ${prefixLabel}\n`);
          });
          return 0;
        }
        if (action === "list") {
          const actorId = positionals[1];
          if (positionals.length > 2) {
            throw new Error("Usage: loredesk acl list [<actor>]");
          }
          await runWithDesk(config, async (desk) => {
            if (actorId !== undefined) {
              const normalizedActor = parseActorId(actorId).id;
              const rules = await desk.acl.list(normalizedActor);
              if (flags.json) {
                io.stdout(`${JSON.stringify({ actor: normalizedActor, rules }, null, 2)}\n`);
                return;
              }
              if (rules.length === 0) {
                io.stdout(`No ACL rules for ${normalizedActor}.\n`);
                return;
              }
              for (const rule of rules) {
                const prefixLabel = rule.prefix === "" ? "''" : rule.prefix;
                io.stdout(`${rule.actor}\t${prefixLabel}\t${rule.access}\n`);
              }
              return;
            }
            const [rules, redactBodies] = await Promise.all([
              desk.acl.list(),
              desk.acl.getBodyRedaction(),
            ]);
            if (flags.json) {
              io.stdout(`${JSON.stringify({ rules }, null, 2)}\n`);
              return;
            }
            if (rules.length === 0) {
              io.stdout("No ACL rules configured.\n");
            } else {
              for (const rule of rules) {
                const prefixLabel = rule.prefix === "" ? "''" : rule.prefix;
                io.stdout(`${rule.actor}\t${prefixLabel}\t${rule.access}\n`);
              }
            }
            io.stdout(`Body redaction: ${redactBodies ? "on" : "off (default)"}\n`);
          });
          return 0;
        }
        if (action === "redact-bodies") {
          const mode = positionals[1];
          if (positionals.length > 2) {
            throw new Error("Usage: loredesk acl redact-bodies [on|off]");
          }
          if (mode === undefined) {
            await runWithDesk(config, async (desk) => {
              const enabled = await desk.acl.getBodyRedaction();
              if (flags.json) {
                io.stdout(`${JSON.stringify({ redact_bodies: enabled }, null, 2)}\n`);
                return;
              }
              io.stdout(`ACL body redaction: ${enabled ? "on" : "off (default)"}\n`);
            });
            return 0;
          }
          if (mode !== "on" && mode !== "off") {
            throw new Error(
              `Invalid redact-bodies value: '${mode}' (expected 'on' or 'off'). Usage: loredesk acl redact-bodies [on|off]`,
            );
          }
          await runWithDesk(config, async (desk) => {
            const enabled = await desk.acl.setBodyRedaction(mode === "on");
            if (flags.json) {
              io.stdout(`${JSON.stringify({ redact_bodies: enabled }, null, 2)}\n`);
              return;
            }
            io.stdout(`Set ACL body redaction to ${enabled ? "on" : "off"}\n`);
          });
          return 0;
        }
        throw new Error(
          "Usage: loredesk acl set <actor> <prefix> <none|read|write> | unset <actor> <prefix> | list [<actor>] | redact-bodies [on|off]",
        );
      }

      case "timezone": {
        if (config.url !== undefined) {
          throw new Error(
            "Desk timezone can only be managed on the desk host with --db; --url is not supported",
          );
        }
        const action = positionals[0];
        if (action === undefined) {
          await runWithDesk(config, async (desk) => {
            const timezone = await desk.getTimezone();
            if (flags.json) {
              io.stdout(
                `${JSON.stringify({ timezone: timezone ?? null, effective: timezone ?? "UTC" }, null, 2)}\n`,
              );
              return;
            }
            io.stdout(timezone !== undefined ? `${timezone}\n` : "UTC (default)\n");
          });
          return 0;
        }
        if (action === "set") {
          const rawZone = positionals[1];
          if (rawZone === undefined || rawZone === "" || positionals.length > 2) {
            throw new Error("Usage: loredesk timezone set <IANA> (e.g. Europe/Warsaw)");
          }
          const validZone = validateDeskTimezone(rawZone);
          await runWithDesk(config, async (desk) => {
            const timezone = await desk.setTimezone(validZone);
            if (flags.json) {
              io.stdout(`${JSON.stringify({ timezone, effective: timezone }, null, 2)}\n`);
              return;
            }
            io.stdout(`Set desk timezone to ${timezone}\n`);
          });
          return 0;
        }
        if (action === "unset") {
          if (positionals.length > 1) {
            throw new Error("Usage: loredesk timezone unset");
          }
          await runWithDesk(config, async (desk) => {
            const removed = await desk.unsetTimezone();
            if (flags.json) {
              io.stdout(
                `${JSON.stringify({ timezone: null, effective: "UTC", removed }, null, 2)}\n`,
              );
              return;
            }
            if (removed) {
              io.stdout("Unset desk timezone (reverted to UTC default)\n");
            } else {
              io.stdout("Desk timezone is already unset (UTC default).\n");
            }
          });
          return 0;
        }
        throw new Error("Usage: loredesk timezone [set <IANA> | unset]");
      }

      case "tasks": {
        await runWithDesk(config, async (desk) => {
          const orient = await desk.inbox.orient(defaultActor);
          const tasks = orient.my_open_tasks;
          const waitingOn = orient.waiting_on;
          if (flags.json) {
            io.stdout(
              `${JSON.stringify({ actor: orient.actor, tasks, waiting_on: waitingOn }, null, 2)}\n`,
            );
            return;
          }
          if (tasks.length === 0 && waitingOn.length === 0) {
            io.stdout(`No open tasks for ${orient.actor}.\n`);
            return;
          }
          for (const task of tasks) {
            const title = task.title ?? "(untitled)";
            const ready = task.ready ? "" : " [waiting]";
            const due = task.due ? ` due:${task.due}` : "";
            io.stdout(
              `${task.id}  [p${task.priority} ${task.state}]  ${task.kind}  ${title}${due}${ready}\n`,
            );
          }
          if (waitingOn.length > 0) {
            if (tasks.length > 0) io.stdout("\n");
            io.stdout("Waiting on:\n");
            for (const task of waitingOn) {
              const title = task.title ?? "(untitled)";
              const due = task.due ? ` due:${task.due}` : "";
              io.stdout(
                `${task.id}  [p${task.priority} ${task.state}]  ${task.kind}  ${title}${due}\n`,
              );
              for (const b of task.blockers) {
                const bTitle = b.title ?? "(untitled)";
                const assignee = b.assignee ? ` (assignee: ${b.assignee})` : "";
                const claimedBy = b.claimed_by ? ` (claimed by: ${b.claimed_by})` : "";
                io.stdout(`  <- ${b.id} [${b.state}] ${bTitle}${assignee}${claimedBy}\n`);
              }
            }
          }
        });
        return 0;
      }

      case "history": {
        const id = positionals[0];
        if (!id) throw new Error("Usage: loredesk history <id>");
        await runWithDesk(config, async (desk) => {
          const revisions = await desk.changes.history(id);
          if (flags.json) {
            io.stdout(`${JSON.stringify({ id, revisions }, null, 2)}\n`);
            return;
          }
          for (const rev of revisions) {
            const who = rev.actor ?? "system";
            const status = rev.deleted ? "deleted" : (rev.status ?? "");
            const msg = rev.message ? `  "${rev.message}"` : "";
            io.stdout(
              `v${rev.version}  ${rev.change}  ${rev.at}  ${who}  ${rev.kind}  ${status}${msg}\n`,
            );
          }
        });
        return 0;
      }

      case "diff": {
        const [id, rawV1, rawV2] = positionals;
        if (!id || !rawV1 || !rawV2) {
          throw new Error("Usage: loredesk diff <id> <v1> <v2>");
        }
        const from = parseVersionArg(rawV1, "v1");
        const to = parseVersionArg(rawV2, "v2");
        await runWithDesk(config, async (desk) => {
          const result = await desk.changes.diff(id, from, to);
          if (flags.json) {
            io.stdout(`${JSON.stringify(result, null, 2)}\n`);
            return;
          }
          if (result.frontmatter.length === 0 && result.patch === "") {
            io.stdout("No differences.\n");
            return;
          }
          for (const change of result.frontmatter) {
            io.stdout(
              `${change.field}: ${JSON.stringify(change.from)} -> ${JSON.stringify(change.to)}\n`,
            );
          }
          if (result.patch !== "") {
            io.stdout(`${result.patch}${result.patch.endsWith("\n") ? "" : "\n"}`);
          }
        });
        return 0;
      }

      case "revert": {
        const target = positionals[0];
        if (!target) throw new Error("Usage: loredesk revert <c-id|id@v>");
        await runWithDesk(config, async (desk) => {
          const result = await desk.changes.revert(
            defaultActor,
            target,
            flags.log !== undefined ? { log: flags.log } : {},
          );
          if (flags.json) {
            io.stdout(`${JSON.stringify(result, null, 2)}\n`);
            return;
          }
          if (!result.change) {
            io.stdout(`Nothing to revert for ${target}.\n`);
            return;
          }
          io.stdout(
            `Reverted ${target} as ${result.change} (${result.reverted.length} concept(s)).\n`,
          );
          if (result.overwritten.length > 0) {
            io.stderr(`note: overwrote later changes on: ${result.overwritten.join(", ")}\n`);
          }
        });
        return 0;
      }

      case "tag": {
        const name = positionals[0];
        if (!name) throw new Error("Usage: loredesk tag <name>");
        await runWithDesk(config, async (desk) => {
          const result = await desk.changes.tag(defaultActor, name);
          if (flags.json) {
            io.stdout(`${JSON.stringify(result, null, 2)}\n`);
            return;
          }
          io.stdout(`Tagged ${result.change} as ${result.name}\n`);
        });
        return 0;
      }

      case "sleep": {
        const subcommand = positionals[0];
        if (subcommand === "run") {
          if (positionals.length > 1 || flags.status) {
            throw new Error(
              "Usage: loredesk sleep run [--db <path> | --url/--desk <url>] [--actor/--as <actor>] [--token <token>] [--provider <name>] [--model <id>] [--base-url <url>] [--api-key <key>] [--focus <passes>] [--max-items <n>] [--max-cost <usd>] [--max-tokens <n>] [--timeout-ms <ms>] [--max-response-bytes <n>] [--rules <path>] [--sleep-reads-scratch] [--dry-run] [--once | --watch | --interval <dur>] [--json]",
            );
          }

          const remoteUrl = flags.desk ?? config.url;
          const sleeperSecrets = collectSleeperSecrets(
            {
              apiKey: flags.apiKey,
              token: config.token,
              baseUrl: flags.baseUrl,
              deskUrl: remoteUrl,
            },
            env,
          );

          const providerOptions = {
            provider: flags.provider,
            model: flags.model,
            baseUrl: flags.baseUrl,
            apiKey: flags.apiKey,
            timeoutMs: flags.timeoutMs,
            maxResponseBytes: flags.maxResponseBytes,
          };

          // Validate provider configuration BEFORE touching the desk or opening a sleep.
          resolveProviderConfig(providerOptions, env);

          const intervalMs =
            flags.interval !== undefined ? parseSleepDuration(flags.interval) : undefined;
          const rulesText =
            flags.rules !== undefined ? await readFile(flags.rules, "utf8") : undefined;

          const sleeperActor =
            flags.actor ??
            config.actor ??
            env.LOREDESK_ACTOR ??
            env.LOREDESK_AS ??
            "agent:loredesk-sleeper";

          const executeWithAdapter = async (
            adapter: ReturnType<typeof createLocalDeskAdapter>,
          ): Promise<number> => {
            const cycleOptions = {
              adapter,
              providerOptions,
              env,
              ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
              focus: flags.focus,
              maxItems: flags.maxItems,
              maxCostUsd: flags.maxCost,
              maxTokens: flags.maxTokens,
              maxOps: config.sleep.maxOps,
              dryRun: flags.dryRun,
              rulesText,
              signal: io.signal,
              extraSecrets: sleeperSecrets,
            };

            const isLoopMode = !flags.once && (flags.watch || intervalMs !== undefined);
            if (isLoopMode) {
              const handle = startSleeperLoop({
                ...cycleOptions,
                watch: flags.watch,
                intervalMs,
                onResult: (result) => {
                  if (flags.json) {
                    io.stdout(`${JSON.stringify(result)}\n`);
                  } else {
                    io.stdout(formatSleeperRunReport(result));
                  }
                },
                onError: (err) => {
                  io.stderr(`error: ${redactSleeperSecrets(err.message, sleeperSecrets)}\n`);
                },
              });
              await handle.done;
              return 0;
            }

            const result = await runSleepCycle(cycleOptions);
            if (flags.json) {
              io.stdout(`${JSON.stringify(result, null, 2)}\n`);
            } else {
              io.stdout(formatSleeperRunReport(result));
            }
            return 0;
          };

          if (remoteUrl !== undefined) {
            const client = createSleeperHttpClient({
              baseUrl: remoteUrl,
              token: config.token,
              actor: config.token === undefined ? sleeperActor : undefined,
              fetch: io.fetch,
              secrets: sleeperSecrets,
            });
            return await executeWithAdapter(createHttpDeskAdapter(client));
          }

          assertDbPathUsable(config.dbPath, { allowMissingParent: false });
          const embeddingProvider = createEmbeddingProviderFromEnv(env);
          const desk = await openDesk({
            path: config.dbPath,
            agentWrites: config.agentWrites,
            sleep: config.sleep,
            ...(embeddingProvider !== undefined ? { embeddingProvider } : {}),
          });
          try {
            const hasSleeperRole = await desk.actors.hasRole(sleeperActor, "sleeper");
            if (!hasSleeperRole) {
              throw new LoredeskError(
                "NOT_SLEEPER",
                `Actor '${sleeperActor}' does not have the 'sleeper' role. Grant it with:\n  loredesk actor add ${sleeperActor} --role sleeper\nor:\n  loredesk actor role grant ${sleeperActor} sleeper`,
                { actor: sleeperActor },
              );
            }
            return await executeWithAdapter(createLocalDeskAdapter(desk, sleeperActor));
          } finally {
            await desk.close();
          }
        }

        if (config.url !== undefined || flags.desk !== undefined) {
          throw new Error(
            "Sleep status can only be inspected on the desk host with --db; --url is not supported",
          );
        }
        if (!flags.status || positionals.length > 0) {
          throw new Error(
            "Usage: loredesk sleep --status [--db <path>] [--json] | loredesk sleep run [options]",
          );
        }
        await runWithDesk(config, async (desk) => {
          const status = await desk.sleep.getStatus();
          if (flags.json) {
            io.stdout(`${JSON.stringify(status, null, 2)}\n`);
            return;
          }
          io.stdout(formatSleepStatusText(status));
        });
        return 0;
      }

      case "retention": {
        if (config.url !== undefined) {
          throw new Error(
            "History retention can only be managed on the desk host with --db; --url is not supported",
          );
        }
        const action = positionals[0] ?? "status";
        if (action === "status") {
          if (positionals.length > 1) {
            throw new Error("Usage: loredesk retention [status] [--db <path>] [--json]");
          }
          await runWithDesk(config, async (desk) => {
            const status = await desk.retention.getStatus();
            if (flags.json) {
              io.stdout(`${JSON.stringify(status, null, 2)}\n`);
              return;
            }
            io.stdout(formatRetentionStatusText(status));
          });
          return 0;
        }
        if (action === "enable") {
          if (positionals.length > 1) {
            throw new Error(
              "Usage: loredesk retention enable [--version-days <n>] [--event-days <n>] [--archive-dir <dir>] [--db <path>] [--json]",
            );
          }
          if (flags.dryRun || flags.apply || flags.archiveFile !== undefined) {
            throw new Error(
              "Flags --dry-run, --apply, and --archive-file are only valid with 'loredesk retention run'",
            );
          }
          await runWithDesk(config, async (desk) => {
            const updated = await desk.retention.enable({
              ...(flags.versionDays !== undefined ? { version_days: flags.versionDays } : {}),
              ...(flags.eventDays !== undefined ? { event_days: flags.eventDays } : {}),
              ...(flags.archiveDir !== undefined ? { archive_dir: flags.archiveDir } : {}),
            });
            if (flags.json) {
              io.stdout(`${JSON.stringify(updated, null, 2)}\n`);
              return;
            }
            io.stdout(
              `Enabled history retention (version_days=${updated.version_days}, event_days=${updated.event_days}, archive_dir=${updated.archive_dir ?? "(not set)"}).\n`,
            );
          });
          return 0;
        }
        if (action === "disable") {
          if (positionals.length > 1) {
            throw new Error("Usage: loredesk retention disable [--db <path>] [--json]");
          }
          await runWithDesk(config, async (desk) => {
            const updated = await desk.retention.disable();
            if (flags.json) {
              io.stdout(`${JSON.stringify(updated, null, 2)}\n`);
              return;
            }
            io.stdout("Disabled history retention.\n");
          });
          return 0;
        }
        if (action === "run") {
          if (positionals.length > 1) {
            throw new Error(
              "Usage: loredesk retention run [--dry-run | --apply] [--version-days <n>] [--event-days <n>] [--archive-dir <dir>] [--archive-file <path>] [--db <path>] [--json]",
            );
          }
          if (flags.dryRun && flags.apply) {
            throw new Error(
              "Cannot combine --dry-run and --apply. Pass one or omit both for --dry-run.",
            );
          }
          await runWithDesk(config, async (desk) => {
            const summary = await desk.retention.run({
              apply: flags.apply,
              ...(flags.versionDays !== undefined ? { version_days: flags.versionDays } : {}),
              ...(flags.eventDays !== undefined ? { event_days: flags.eventDays } : {}),
              ...(flags.archiveDir !== undefined ? { archive_dir: flags.archiveDir } : {}),
              ...(flags.archiveFile !== undefined ? { archive_file: flags.archiveFile } : {}),
            });
            if (flags.json) {
              io.stdout(`${JSON.stringify(summary, null, 2)}\n`);
              return;
            }
            io.stdout(formatRetentionSummaryText(summary));
          });
          return 0;
        }
        throw new Error(
          "Usage: loredesk retention [status | enable | disable | run] [--db <path>] [--json]",
        );
      }

      case "webhooks": {
        const action = positionals[0];
        const actor = config.actor ?? DEFAULT_LOCAL_ACTOR;
        const makeRemoteClient = () => {
          if (config.url === undefined) return undefined;
          const baseUrl = normalizeBaseUrl(config.url);
          return createClient({
            baseUrl,
            ...(config.token !== undefined ? { token: config.token } : { actor }),
            ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
          });
        };

        if (action === "list") {
          if (positionals.length > 1) {
            throw new Error("Usage: loredesk webhooks list [--db <path> | --url <url>] [--json]");
          }
          const remote = makeRemoteClient();
          const renderList = (
            webhooks: readonly {
              id: string;
              url: string;
              kinds: readonly string[];
              channel: WebhookChannel;
              filter_mode: WebhookFilterMode;
              disabled: boolean;
            }[],
          ) => {
            if (flags.json) {
              io.stdout(`${JSON.stringify({ webhooks }, null, 2)}\n`);
              return;
            }
            if (webhooks.length === 0) {
              io.stdout("No webhooks registered.\n");
              return;
            }
            for (const wh of webhooks) {
              const statusLabel = wh.disabled ? "disabled" : "enabled";
              io.stdout(
                `${wh.id}\t${wh.channel}\t${wh.filter_mode}\t${statusLabel}\t${wh.url}\t${wh.kinds.join(",")}\n`,
              );
            }
          };
          if (remote !== undefined) {
            const res = await remote.listWebhooks();
            renderList(res.webhooks);
            return 0;
          }
          await runWithDesk(
            config,
            async (desk) => {
              renderList(await desk.webhooks.list(actor));
            },
            env,
          );
          return 0;
        }

        if (action === "add") {
          const rawUrl = positionals[1];
          if (rawUrl === undefined || rawUrl === "" || positionals.length > 2) {
            throw new Error(
              "Usage: loredesk webhooks add <url> [--channel generic|slack|discord|telegram|ntfy|email] [--filter all|blocking_human] [--kinds k1,k2] [--secret <secret>] [--json]",
            );
          }
          const channel: WebhookChannel = flags.channel ?? detectWebhookChannel(rawUrl);
          const filterMode: WebhookFilterMode =
            flags.filter ?? (channel === "generic" ? "all" : "blocking_human");
          const input = {
            url: rawUrl,
            channel,
            filter_mode: filterMode,
            ...(flags.kinds !== undefined && flags.kinds.length > 0
              ? { kinds: flags.kinds as WebhookKind[] }
              : {}),
            ...(flags.secret !== undefined ? { secret: flags.secret } : {}),
          };

          const renderCreated = (created: {
            id: string;
            url: string;
            channel: WebhookChannel;
            filter_mode: WebhookFilterMode;
            kinds: readonly string[];
            created_at: string;
            secret: string;
          }) => {
            if (flags.json) {
              io.stdout(`${JSON.stringify(created, null, 2)}\n`);
              return;
            }
            io.stdout(
              `Registered webhook ${created.id} (${created.channel}, filter=${created.filter_mode}) -> ${created.url}\n`,
            );
            io.stdout(`Kinds:  ${created.kinds.join(", ")}\n`);
            io.stdout(`Secret: ${created.secret} (save now; will not be shown again)\n`);
          };

          const remote = makeRemoteClient();
          if (remote !== undefined) {
            renderCreated(await remote.createWebhook(input));
            return 0;
          }
          await runWithDesk(
            config,
            async (desk) => {
              renderCreated(await desk.webhooks.register(actor, input));
            },
            env,
          );
          return 0;
        }

        if (action === "enable") {
          const id = positionals[1];
          if (id === undefined || id === "" || positionals.length > 2) {
            throw new Error("Usage: loredesk webhooks enable <id> [--json]");
          }
          const renderEnabled = (summary: { id: string; url: string; disabled: boolean }) => {
            if (flags.json) {
              io.stdout(`${JSON.stringify(summary, null, 2)}\n`);
              return;
            }
            io.stdout(`Enabled webhook ${summary.id} (${summary.url})\n`);
          };
          const remote = makeRemoteClient();
          if (remote !== undefined) {
            renderEnabled(await remote.enableWebhook(id));
            return 0;
          }
          await runWithDesk(
            config,
            async (desk) => {
              renderEnabled(await desk.webhooks.enable(actor, id));
            },
            env,
          );
          return 0;
        }

        if (action === "remove") {
          const id = positionals[1];
          if (id === undefined || id === "" || positionals.length > 2) {
            throw new Error("Usage: loredesk webhooks remove <id> [--json]");
          }
          const renderRemoved = (result: { id: string; deleted: true }) => {
            if (flags.json) {
              io.stdout(`${JSON.stringify(result, null, 2)}\n`);
              return;
            }
            io.stdout(`Removed webhook ${result.id}\n`);
          };
          const remote = makeRemoteClient();
          if (remote !== undefined) {
            renderRemoved(await remote.deleteWebhook(id));
            return 0;
          }
          await runWithDesk(
            config,
            async (desk) => {
              renderRemoved(await desk.webhooks.remove(actor, id));
            },
            env,
          );
          return 0;
        }

        if (action === "deliveries") {
          const id = positionals[1];
          if (id === undefined || id === "" || positionals.length > 2) {
            throw new Error("Usage: loredesk webhooks deliveries <id> [--limit <n>] [--json]");
          }
          const limit = flags.limit ?? 50;
          const renderDeliveries = (
            deliveries: readonly {
              id: string;
              event_seq: number;
              status: string;
              attempts: number;
              last_error?: string | undefined;
            }[],
          ) => {
            if (flags.json) {
              io.stdout(`${JSON.stringify({ deliveries }, null, 2)}\n`);
              return;
            }
            if (deliveries.length === 0) {
              io.stdout(`No deliveries for webhook ${id}.\n`);
              return;
            }
            for (const d of deliveries) {
              const err = d.last_error ? `\t${d.last_error}` : "";
              io.stdout(`${d.id}\tseq=${d.event_seq}\t${d.status}\tattempts=${d.attempts}${err}\n`);
            }
          };
          const remote = makeRemoteClient();
          if (remote !== undefined) {
            const res = await remote.listWebhookDeliveries(id, { limit });
            renderDeliveries(res.deliveries);
            return 0;
          }
          await runWithDesk(
            config,
            async (desk) => {
              renderDeliveries(await desk.webhooks.listDeliveriesForActor(actor, id, limit));
            },
            env,
          );
          return 0;
        }

        throw new Error(
          "Usage: loredesk webhooks list | add <url> [--channel generic|slack|discord|telegram|ntfy|email] [--filter all|blocking_human] [--kinds k1,k2] [--secret <secret>] | enable <id> | remove <id> | deliveries <id> [--limit N]",
        );
      }

      case "git-sync": {
        const action = positionals[0] ?? "status";
        const actor = config.actor ?? DEFAULT_LOCAL_ACTOR;
        const makeRemoteClient = () => {
          if (config.url === undefined) return undefined;
          const baseUrl = normalizeBaseUrl(config.url);
          // In `git-sync configure --url <server> --token <git-token>`, use LOREDESK_TOKEN
          // for server auth so --token can supply the Git HTTPS auth token without leaking it.
          const serverToken =
            action === "configure" && flags.explicitToken !== undefined
              ? env.LOREDESK_TOKEN
              : config.token;
          return createClient({
            baseUrl,
            ...(serverToken !== undefined && serverToken !== ""
              ? { token: serverToken }
              : { actor }),
            ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
          });
        };

        const renderSummary = (summary: GitSyncConfigSummary) => {
          if (flags.json) {
            io.stdout(`${JSON.stringify(summary, null, 2)}\n`);
            return;
          }
          io.stdout(`Status:        ${summary.enabled ? "enabled" : "disabled"}\n`);
          io.stdout(`Remote:        ${summary.remote_url || "(not configured)"}\n`);
          io.stdout(`Branch:        ${summary.branch}\n`);
          io.stdout(`Subdir:        ${summary.subdir || "(repo root)"}\n`);
          io.stdout(`Drafts:        ${summary.include_drafts ? "included" : "excluded"}\n`);
          io.stdout(`Auth token:    ${summary.has_auth_token ? "configured" : "not set"}\n`);
          io.stdout(`Local remote:  ${summary.allow_local_remote ? "allowed" : "disabled"}\n`);
          io.stdout(
            `Author:        ${summary.commit_author_name} <${summary.commit_author_email}>\n`,
          );
          io.stdout(`Last sync:     ${summary.last_sync_at ?? "never"}\n`);
          if (summary.last_sync_status !== null) {
            io.stdout(`Last status:   ${summary.last_sync_status}\n`);
          }
          if (summary.last_commit_sha !== null) {
            io.stdout(`Last commit:   ${summary.last_commit_sha}\n`);
          }
          if (summary.last_error !== null) {
            io.stdout(`Last error:    ${summary.last_error}\n`);
          }
        };

        const renderRunResult = (result: GitSyncRunResult) => {
          if (flags.json) {
            io.stdout(`${JSON.stringify(result, null, 2)}\n`);
            return;
          }
          if (result.status === "noop") {
            io.stdout(
              `Git sync noop (no changes; ${result.files_exported} files, commit ${result.commit_sha ?? "none"})\n`,
            );
            return;
          }
          io.stdout(
            `Git sync ok: commit ${result.commit_sha ?? "unknown"} (${result.files_exported} exported, ${result.files_removed} removed)\n`,
          );
        };

        if (action === "status") {
          if (positionals.length > 1) {
            throw new Error("Usage: loredesk git-sync status [--db <path> | --url <url>] [--json]");
          }
          const remote = makeRemoteClient();
          if (remote !== undefined) {
            renderSummary(await remote.getGitSync());
            return 0;
          }
          await runWithDesk(
            config,
            async (desk) => {
              renderSummary(await desk.gitSync.getConfig());
            },
            env,
          );
          return 0;
        }

        if (action === "configure") {
          if (positionals.length > 1) {
            throw new Error(
              "Usage: loredesk git-sync configure --remote <url> [--branch <branch>] [--subdir <path>] [--token <token>] [--clear-token] [--include-drafts] [--allow-local] [--enable|--disable] [--author-name <name>] [--author-email <email>] [--commit-message <msg>] [--json]",
            );
          }
          if (flags.enable && flags.disable) {
            throw new Error("Cannot pass both --enable and --disable to `git-sync configure`");
          }
          const input: GitSyncConfigInput = {};
          if (flags.remote !== undefined) input.remote_url = flags.remote;
          if (flags.branch !== undefined) input.branch = flags.branch;
          if (flags.subdir !== undefined) input.subdir = flags.subdir;
          if (flags.includeDrafts) input.include_drafts = true;
          if (flags.allowLocal) input.allow_local_remote = true;
          if (flags.clearToken) {
            input.clear_auth_token = true;
          } else if (flags.explicitToken !== undefined) {
            input.auth_token = flags.explicitToken;
          }
          if (flags.authorName !== undefined) input.commit_author_name = flags.authorName;
          if (flags.authorEmail !== undefined) input.commit_author_email = flags.authorEmail;
          if (flags.commitMessage !== undefined) input.commit_message = flags.commitMessage;
          if (flags.enable) {
            input.enabled = true;
          } else if (flags.disable) {
            input.enabled = false;
          } else if (flags.remote !== undefined) {
            input.enabled = true;
          }

          if (Object.keys(input).length === 0) {
            throw new Error(
              "Usage: loredesk git-sync configure --remote <url> [--branch <branch>] [--subdir <path>] [--token <token>] [--clear-token] [--include-drafts] [--allow-local] [--enable|--disable] [--author-name <name>] [--author-email <email>] [--commit-message <msg>] [--json]",
            );
          }

          const remote = makeRemoteClient();
          if (remote !== undefined) {
            renderSummary(await remote.updateGitSync(input));
            return 0;
          }
          await runWithDesk(
            config,
            async (desk) => {
              renderSummary(await desk.gitSync.configure(actor, input));
            },
            env,
          );
          return 0;
        }

        if (action === "run") {
          if (positionals.length > 1) {
            throw new Error("Usage: loredesk git-sync run [--db <path> | --url <url>] [--json]");
          }
          const remote = makeRemoteClient();
          if (remote !== undefined) {
            renderRunResult(await remote.runGitSync());
            return 0;
          }
          await runWithDesk(
            config,
            async (desk) => {
              renderRunResult(await desk.gitSync.syncNow({ actor }));
            },
            env,
          );
          return 0;
        }

        if (action === "disable") {
          if (positionals.length > 1) {
            throw new Error(
              "Usage: loredesk git-sync disable [--db <path> | --url <url>] [--json]",
            );
          }
          const remote = makeRemoteClient();
          if (remote !== undefined) {
            renderSummary(await remote.disableGitSync());
            return 0;
          }
          await runWithDesk(
            config,
            async (desk) => {
              renderSummary(await desk.gitSync.disable(actor));
            },
            env,
          );
          return 0;
        }

        throw new Error(
          "Usage: loredesk git-sync status | configure --remote <url> [--branch <branch>] [--subdir <path>] [--token <token>] [--clear-token] [--include-drafts] [--allow-local] [--enable|--disable] | run | disable",
        );
      }

      case "embed": {
        if (config.url !== undefined) {
          throw new Error(
            "Vector embeddings can only be reindexed on the desk host with --db; --url is not supported",
          );
        }
        if (positionals.length > 0) {
          throw new Error("Usage: loredesk embed [--force] [--limit <n>] [--db <path>] [--json]");
        }
        await runWithDesk(
          config,
          async (desk) => {
            if (!desk.embeddings.enabled) {
              throw new Error(
                "Vector embeddings are disabled (no provider configured). Set LOREDESK_EMBEDDING_API_KEY, or both LOREDESK_EMBEDDING_BASE_URL and LOREDESK_EMBEDDING_MODEL, to enable hybrid vector search.",
              );
            }
            const result = await desk.embeddings.reindex({
              ...(flags.force ? { force: true } : {}),
              ...(flags.limit !== undefined ? { limit: flags.limit } : {}),
            });
            if (flags.json) {
              io.stdout(`${JSON.stringify(result, null, 2)}\n`);
              return;
            }
            io.stdout(
              `Embedded ${result.embedded} concept(s) with ${result.model} (processed ${result.processed}, skipped ${result.skipped}, deleted ${result.deleted}, failed ${result.failed}).\n`,
            );
          },
          io.env ?? process.env,
        );
        return 0;
      }

      case "status": {
        if (positionals.length > 0) {
          throw new Error(
            "Usage: loredesk status [--db <path>] [--port <port>] [--host <host>] [--url <url>] [--token <token>] [--json]",
          );
        }
        const report = await runDeskStatus({
          config,
          explicitDb: flags.explicitDb,
          env,
          version: CLI_VERSION,
          ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
        });
        if (flags.json) {
          io.stdout(`${JSON.stringify(report, null, 2)}\n`);
        } else {
          io.stdout(formatDeskStatusText(report));
        }
        return 0;
      }

      case "doctor": {
        if (positionals.length > 0) {
          throw new Error(
            "Usage: loredesk doctor [--db <path>] [--port <port>] [--host <host>] [--url <url>] [--token <token>] [--json]",
          );
        }
        const report = await runDeskDoctor({
          config,
          explicitDb: flags.explicitDb,
          env,
          version: CLI_VERSION,
          ...(io.fetch !== undefined ? { fetch: io.fetch } : {}),
        });
        if (flags.json) {
          io.stdout(`${JSON.stringify(report, null, 2)}\n`);
        } else {
          io.stdout(formatDeskDoctorText(report));
        }
        return report.exit_code;
      }

      case "version": {
        if (positionals.length > 0) {
          throw new Error("Usage: loredesk version [--check] [--json]");
        }
        if (!flags.check) {
          if (flags.json) {
            io.stdout(`${JSON.stringify({ version: CLI_VERSION }, null, 2)}\n`);
          } else {
            io.stdout(`${CLI_VERSION}\n`);
          }
          return 0;
        }
        const updateSvc = new SystemUpdateService({
          currentVersion: CLI_VERSION,
          installMethod: detectInstallMethod({ env }),
          ...(io.fetch !== undefined ? { fetchImpl: io.fetch } : {}),
        });
        const info = await updateSvc.getUpdateInfo({ refresh: true });
        if (flags.json) {
          io.stdout(`${JSON.stringify(info, null, 2)}\n`);
          return 0;
        }
        io.stdout(`Current version:     v${info.current_version}\n`);
        io.stdout(
          `Latest version:      ${info.latest_version ? `v${info.latest_version}` : "unknown"}\n`,
        );
        io.stdout(`Install method:      ${info.install_method}\n`);
        io.stdout(`Update available:    ${info.update_available ? "yes" : "no"}\n`);
        if (info.recommended_command) {
          io.stdout(`Recommended command: ${info.recommended_command}\n`);
        }
        if (info.release_url) {
          io.stdout(`Release notes:       ${info.release_url}\n`);
        }
        if (info.error) {
          io.stdout(`Warning:             ${info.error}\n`);
        }
        return 0;
      }

      case "upgrade": {
        if (positionals.length > 1) {
          throw new Error(
            "Usage: loredesk upgrade [<version>] [--to <version> | --target <version> | --version <version>] [--yes] [--json]",
          );
        }
        const rawTarget = flags.target ?? flags.to ?? positionals[0];
        const targetVersion = rawTarget !== undefined ? rawTarget.trim() : undefined;
        if (targetVersion !== undefined && !isValidSemver(targetVersion)) {
          throw new LoredeskError("INVALID_INPUT", "Invalid semver target version");
        }

        const updateSvc = new SystemUpdateService({
          currentVersion: CLI_VERSION,
          installMethod: detectInstallMethod({ env }),
          ...(io.fetch !== undefined ? { fetchImpl: io.fetch } : {}),
          ...(io.execFile !== undefined ? { execFileImpl: io.execFile } : {}),
        });

        if (!updateSvc.canSelfUpgrade) {
          const info = await updateSvc.getUpdateInfo({ refresh: true });
          const cmd = info.recommended_command;
          if (flags.json) {
            io.stdout(
              `${JSON.stringify(
                {
                  ok: true,
                  upgraded: false,
                  reason: "manual_upgrade_required",
                  current_version: info.current_version,
                  latest_version: info.latest_version,
                  install_method: info.install_method,
                  can_self_upgrade: false,
                  recommended_command: cmd,
                },
                null,
                2,
              )}\n`,
            );
            return 0;
          }
          io.stdout(`Self-upgrade is disabled for install method '${info.install_method}'.\n`);
          if (cmd) {
            io.stdout(`Run manually: ${cmd}\n`);
          }
          return 0;
        }

        if (targetVersion === undefined) {
          const info = await updateSvc.getUpdateInfo({ refresh: true });
          if (info.error && !info.latest_version) {
            throw new Error(info.error);
          }
          if (!info.update_available) {
            if (flags.json) {
              io.stdout(
                `${JSON.stringify(
                  {
                    ok: true,
                    upgraded: false,
                    up_to_date: true,
                    current_version: info.current_version,
                    latest_version: info.latest_version,
                    install_method: info.install_method,
                  },
                  null,
                  2,
                )}\n`,
              );
              return 0;
            }
            io.stdout(`Already up to date (v${info.current_version}).\n`);
            return 0;
          }
        } else if (compareSemver(targetVersion, CLI_VERSION) <= 0) {
          if (flags.json) {
            io.stdout(
              `${JSON.stringify(
                {
                  ok: true,
                  upgraded: false,
                  up_to_date: true,
                  current_version: CLI_VERSION,
                  target_version: targetVersion,
                  install_method: updateSvc.installMethod,
                },
                null,
                2,
              )}\n`,
            );
            return 0;
          }
          io.stdout(`Already running v${CLI_VERSION} (target v${targetVersion} is not newer).\n`);
          return 0;
        }

        const result = await updateSvc.triggerUpgrade({
          ...(targetVersion !== undefined ? { targetVersion } : {}),
          waitForCompletion: true,
        });
        if (flags.json) {
          io.stdout(
            `${JSON.stringify(
              {
                ok: true,
                upgraded: true,
                from_version: result.from_version,
                target_version: result.target_version,
                install_method: result.install_method,
              },
              null,
              2,
            )}\n`,
          );
          return 0;
        }
        io.stdout(
          `Upgraded Loredesk from v${result.from_version} to v${result.target_version} via ${result.install_method}.\n`,
        );
        return 0;
      }

      case "push": {
        if (positionals.length > 0) {
          throw new Error(
            "Usage: loredesk push --remote <url> [--token <token> | LOREDESK_REMOTE_TOKEN] [--db <path>] [--mode merge|replace] [--dry-run] [--connect <tool>] [--json]",
          );
        }
        const pushToken = resolvePushToken(flags.explicitToken, env);
        const result = await runPush({
          remote: flags.remote,
          ...(pushToken !== undefined ? { token: pushToken } : {}),
          dbPath: config.dbPath,
          ...(flags.mode !== undefined ? { mode: flags.mode } : {}),
          dryRun: flags.dryRun,
          ...(flags.connect !== undefined ? { connect: flags.connect } : {}),
          env,
          ...(io.fetch !== undefined ? { fetchImpl: io.fetch } : {}),
        });
        if (flags.json) {
          io.stdout(redactToken(`${JSON.stringify(result, null, 2)}\n`, pushToken));
        } else {
          io.stdout(formatPushText(result, pushToken));
        }
        if (!result.dry_run && result.connect !== undefined && !result.connect.ok) {
          return 1;
        }
        return 0;
      }

      default:
        throw new Error(`Unknown command '${command}'. Run 'loredesk --help' for usage.`);
    }
  } catch (error) {
    const isDiagnostics =
      parsedCommand === "status" ||
      parsedCommand === "doctor" ||
      argv.includes("status") ||
      argv.includes("doctor");
    const isSleep = parsedCommand === "sleep" || argv.includes("sleep");
    const isPush = parsedCommand === "push" || argv.includes("push");
    const pushSecrets: string[] = [];
    if (isPush) {
      const envRemoteToken = env.LOREDESK_REMOTE_TOKEN?.trim();
      if (envRemoteToken) pushSecrets.push(envRemoteToken);
      for (let i = 0; i < argv.length; i++) {
        const arg = argv[i] ?? "";
        if (arg === "--token" && argv[i + 1]) {
          const val = argv[i + 1]?.trim();
          if (val) pushSecrets.push(val);
        } else if (arg.startsWith("--token=")) {
          const val = arg.slice("--token=".length).trim();
          if (val) pushSecrets.push(val);
        }
      }
    }
    const sleeperSecrets = isSleep
      ? collectSleeperSecrets(
          {
            token: parsedConfig?.token,
            url: parsedConfig?.url,
          },
          env,
        )
      : [];
    // Also grab raw --api-key / --base-url / --token / --desk values from argv in case parsing failed mid-way.
    if (isSleep) {
      for (let i = 0; i < argv.length; i++) {
        const arg = argv[i] ?? "";
        for (const flag of ["--api-key", "--base-url", "--token", "--desk", "--url"]) {
          if (arg === flag && argv[i + 1]) {
            sleeperSecrets.push(
              ...collectSleeperSecrets({ apiKey: argv[i + 1], baseUrl: argv[i + 1] }),
            );
          } else if (arg.startsWith(`${flag}=`)) {
            const val = arg.slice(flag.length + 1);
            sleeperSecrets.push(...collectSleeperSecrets({ apiKey: val, baseUrl: val }));
          }
        }
      }
    }
    const sanitize = (msg: string) => {
      let out = isDiagnostics
        ? redactDiagnosticSecrets(msg, collectDiagnosticSecrets(parsedConfig, env))
        : msg;
      if (isSleep) {
        out = redactSleeperSecrets(out, sleeperSecrets);
      }
      if (isPush) {
        for (const secret of pushSecrets) {
          out = redactToken(out, secret);
        }
      }
      return out;
    };
    if (
      isLoredeskError(error) ||
      error instanceof LoredeskClientError ||
      error instanceof SleeperConfigError ||
      error instanceof SleeperProviderError
    ) {
      io.stderr(`error [${error.code}]: ${sanitize(error.message)}\n`);
    } else if (error instanceof Error) {
      io.stderr(`error: ${sanitize(error.message)}\n`);
    } else {
      io.stderr(`error: ${sanitize(String(error))}\n`);
    }
    return 1;
  }
}
