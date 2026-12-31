import { parseArgs } from "node:util";
import {
  type AgentWriteMode,
  CONCEPT_STATUSES,
  type ConceptStatus,
  DEFAULT_SLEEP_MAX_OPS,
  DEFAULT_SLEEP_PROTECT,
  type GitHubIssueStateFilter,
  IMPORT_FROM_FORMATS,
  type ImportFromFormat,
  isImportFromFormat,
  LoredeskError,
  MAX_RETENTION_DAYS,
  MAX_SEARCH_LIMIT,
  MAX_SORT_ORDER,
  MIN_SORT_ORDER,
  parseSleepDuration,
  type SleepConfig,
  type SleepProtectMode,
  validateRetentionDays,
  validateSleepAfter,
  validateSleepMaxOps,
  validateSleepProtect,
  WEBHOOK_CHANNELS,
  WEBHOOK_FILTER_MODES,
  type WebhookChannel,
  type WebhookFilterMode,
} from "@loredesk/core";
import { DEFAULT_PUBLIC_RATE_LIMIT, normalizePublicUrl } from "@loredesk/server";

export interface CliSleepConfig extends SleepConfig {
  maxOps: number;
  protect: SleepProtectMode;
  readsScratch: boolean;
}

export interface CliConfig {
  dbPath: string;
  port: number;
  host: string;
  actor: string | undefined;
  agentWrites: AgentWriteMode;
  url: string | undefined;
  token: string | undefined;
  requireToken: boolean;
  publicRead: boolean;
  publicRateLimit: number;
  publicUrl: string | undefined;
  trustProxy: boolean;
  headless: boolean;
  noMcp: boolean;
  sleep: CliSleepConfig;
}

export interface ParsedCli {
  command: string;
  positionals: string[];
  config: CliConfig;
  flags: {
    help: boolean;
    version: boolean;
    json: boolean;
    printToken: boolean;
    rotate: boolean;
    mine: boolean;
    includeDrafts: boolean;
    status: boolean;
    conceptStatus: ConceptStatus | undefined;
    client: string | undefined;
    config: string | undefined;
    noVerify: boolean;
    print: boolean;
    rule: boolean;
    explicitDb: string | undefined;
    explicitToken: string | undefined;
    asOf: string | undefined;
    defaultType: string | undefined;
    from: ImportFromFormat | undefined;
    prefix: string | undefined;
    state: GitHubIssueStateFilter | undefined;
    githubToken: string | undefined;
    onConflict: string | undefined;
    onExisting: string | undefined;
    log: string | undefined;
    name: string | undefined;
    template: string | undefined;
    listTemplates: boolean;
    allowPrivate: boolean;
    role: string | undefined;
    limit: number | undefined;
    type: string | undefined;
    title: string | undefined;
    body: string | undefined;
    file: string | undefined;
    tags: string[] | undefined;
    dryRun: boolean;
    apply: boolean;
    force: boolean;
    versionDays: number | undefined;
    eventDays: number | undefined;
    archiveDir: string | undefined;
    archiveFile: string | undefined;
    actor: string | undefined;
    desk: string | undefined;
    provider: string | undefined;
    model: string | undefined;
    baseUrl: string | undefined;
    apiKey: string | undefined;
    focus: string | undefined;
    maxItems: number | undefined;
    maxCost: number | undefined;
    maxTokens: number | undefined;
    timeoutMs: number | undefined;
    maxResponseBytes: number | undefined;
    rules: string | undefined;
    interval: string | undefined;
    watch: boolean;
    once: boolean;
    channel: WebhookChannel | undefined;
    filter: WebhookFilterMode | undefined;
    kinds: string[] | undefined;
    secret: string | undefined;
    staleHours: number | undefined;
    project: string | undefined;
    to: string | undefined;
    release: boolean;
    note: string | undefined;
    result: string | undefined;
    reason: string | undefined;
    expectOwner: string | undefined;
    expectVersion: number | undefined;
    leaseSeconds: number | undefined;
    start: number | undefined;
    check: boolean;
    yes: boolean;
    target: string | undefined;
    remote: string | undefined;
    mode: string | undefined;
    connect: string | undefined;
    branch: string | undefined;
    subdir: string | undefined;
    clearToken: boolean;
    allowLocal: boolean;
    enable: boolean;
    disable: boolean;
    authorName: string | undefined;
    authorEmail: string | undefined;
    commitMessage: string | undefined;
  };
}

function parsePort(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`Invalid port: '${raw}' (expected integer 0-65535)`);
  }
  const value = Number.parseInt(raw.trim(), 10);
  if (value < 0 || value > 65535) {
    throw new Error(`Invalid port: '${raw}' (expected integer 0-65535)`);
  }
  return value;
}

function parseAgentWrites(raw: string | undefined): AgentWriteMode {
  if (raw === undefined || raw.trim() === "") return "published";
  const normalized = raw.trim();
  if (normalized === "draft" || normalized === "published") return normalized;
  throw new Error(`Invalid --agent-writes value: '${raw}' (expected 'draft' or 'published')`);
}

function parseBooleanEnv(name: string, raw: string | undefined): boolean {
  if (raw === undefined || raw.trim() === "") return false;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "1" || normalized === "true" || normalized === "yes") return true;
  if (normalized === "0" || normalized === "false" || normalized === "no") return false;
  throw new Error(`Invalid ${name} value: '${raw}' (expected 1/true or 0/false)`);
}

function parsePublicRateLimit(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `Invalid --public-rate-limit value: '${raw}' (expected non-negative integer; 0 disables)`,
    );
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(
      `Invalid --public-rate-limit value: '${raw}' (expected non-negative integer; 0 disables)`,
    );
  }
  return value;
}

function parseOptionalPublicUrl(
  flagRaw: string | undefined,
  envRaw: string | undefined,
): string | undefined {
  if (flagRaw !== undefined) {
    return normalizePublicUrl(flagRaw);
  }
  if (envRaw === undefined || envRaw.trim() === "") return undefined;
  return normalizePublicUrl(envRaw);
}

function parseOptionalSleepEvery(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const trimmed = raw.trim();
  parseSleepDuration(trimmed);
  return trimmed;
}

function parsePositiveIntFlag(
  flagName: string,
  raw: string | undefined,
  validator: (value: number) => number,
): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Invalid ${flagName} value: '${raw}' (expected positive integer >= 1)`,
      { flag: flagName, value: raw },
    );
  }
  return validator(Number.parseInt(trimmed, 10));
}

function parseStrictPositiveIntFlag(flagName: string, raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Invalid ${flagName} value: '${raw}' (expected integer between 1 and ${MAX_RETENTION_DAYS})`,
      { flag: flagName, value: raw, max: MAX_RETENTION_DAYS },
    );
  }
  return validateRetentionDays(Number.parseInt(trimmed, 10), flagName);
}

function parseSleepProtectFlag(raw: string | undefined): SleepProtectMode {
  if (raw === undefined || raw.trim() === "") return DEFAULT_SLEEP_PROTECT;
  return validateSleepProtect(raw.trim());
}

function parseImportFromFlag(raw: string | undefined): ImportFromFormat | undefined {
  if (raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (isImportFromFormat(normalized)) return normalized;
  throw new Error(`Invalid --from value: '${raw}' (expected ${IMPORT_FROM_FORMATS.join(", ")})`);
}

function parseGitHubStateFlag(raw: string | undefined): GitHubIssueStateFilter | undefined {
  if (raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "open" || normalized === "closed" || normalized === "all") {
    return normalized;
  }
  throw new Error(`Invalid --state value: '${raw}' (expected 'open', 'closed', or 'all')`);
}

function parseSearchLimitFlag(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `Invalid --limit value: '${raw}' (expected integer between 1 and ${MAX_SEARCH_LIMIT})`,
    );
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_SEARCH_LIMIT) {
    throw new Error(
      `Invalid --limit value: '${raw}' (expected integer between 1 and ${MAX_SEARCH_LIMIT})`,
    );
  }
  return value;
}

function parseEmbedLimitFlag(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid --limit value: '${raw}' (expected positive integer >= 1)`);
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`Invalid --limit value: '${raw}' (expected positive integer >= 1)`);
  }
  return value;
}

function parseWebhookDeliveriesLimitFlag(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid --limit value: '${raw}' (expected integer between 1 and 200)`);
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value < 1 || value > 200) {
    throw new Error(`Invalid --limit value: '${raw}' (expected integer between 1 and 200)`);
  }
  return value;
}

function parseWebhookChannelFlag(raw: string | undefined): WebhookChannel | undefined {
  if (raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase();
  if ((WEBHOOK_CHANNELS as readonly string[]).includes(normalized)) {
    return normalized as WebhookChannel;
  }
  throw new Error(`Invalid --channel value: '${raw}' (expected ${WEBHOOK_CHANNELS.join(", ")})`);
}

function parseWebhookFilterFlag(raw: string | undefined): WebhookFilterMode | undefined {
  if (raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase();
  if ((WEBHOOK_FILTER_MODES as readonly string[]).includes(normalized)) {
    return normalized as WebhookFilterMode;
  }
  throw new Error(`Invalid --filter value: '${raw}' (expected ${WEBHOOK_FILTER_MODES.join(", ")})`);
}

function parseCommaListFlag(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const seen = new Set<string>();
  const items: string[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed !== "" && !seen.has(trimmed)) {
      seen.add(trimmed);
      items.push(trimmed);
    }
  }
  return items;
}

function parseConceptStatusFlag(raw: string | undefined): ConceptStatus | undefined {
  if (raw === undefined) return undefined;
  const normalized = raw.trim();
  if ((CONCEPT_STATUSES as readonly string[]).includes(normalized)) {
    return normalized as ConceptStatus;
  }
  throw new Error(
    `Invalid --status value: '${raw}' (expected 'draft', 'published', or 'archived')`,
  );
}

function parseCommaTagsFlag(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed !== "" && !seen.has(trimmed)) {
      seen.add(trimmed);
      tags.push(trimmed);
    }
  }
  return tags;
}

function parseOptionalSignedIntFlag(flagName: string, raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Invalid ${flagName} value: '${raw}' (expected signed 32-bit integer between ${MIN_SORT_ORDER} and ${MAX_SORT_ORDER})`,
      { flag: flagName, value: raw, min: MIN_SORT_ORDER, max: MAX_SORT_ORDER },
    );
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value < MIN_SORT_ORDER || value > MAX_SORT_ORDER) {
    throw new LoredeskError(
      "INVALID_INPUT",
      `Invalid ${flagName} value: '${raw}' (expected signed 32-bit integer between ${MIN_SORT_ORDER} and ${MAX_SORT_ORDER})`,
      { flag: flagName, value: raw, min: MIN_SORT_ORDER, max: MAX_SORT_ORDER },
    );
  }
  return value;
}

function parseOptionalSleeperIntFlag(
  flagName: string,
  raw: string | undefined,
): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${flagName} value: '${raw}' (expected positive integer >= 1)`);
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`Invalid ${flagName} value: '${raw}' (expected positive integer >= 1)`);
  }
  return value;
}

function parseOptionalSleeperNumberFlag(
  flagName: string,
  raw: string | undefined,
): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  const value = Number(trimmed);
  if (trimmed === "" || !Number.isFinite(value) || value < 0) {
    throw new Error(`Invalid ${flagName} value: '${raw}' (expected non-negative number)`);
  }
  return value;
}

function parseAuthFlag(raw: string | undefined): "local" | "token" | "public-read" | undefined {
  if (raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "local" || normalized === "token" || normalized === "public-read") {
    return normalized;
  }
  throw new Error(`Invalid --auth value: '${raw}' (expected 'local', 'token', or 'public-read')`);
}

const STRING_OPTION_NAMES = new Set([
  "db",
  "port",
  "host",
  "as",
  "agent-writes",
  "url",
  "token",
  "auth",
  "public-rate-limit",
  "public-url",
  "sleep-every",
  "sleep-after",
  "sleep-max-ops",
  "sleep-protect",
  "as-of",
  "default-type",
  "from",
  "prefix",
  "state",
  "github-token",
  "on-conflict",
  "on-existing",
  "log",
  "name",
  "template",
  "role",
  "limit",
  "type",
  "title",
  "body",
  "file",
  "tags",
  "version-days",
  "event-days",
  "archive-dir",
  "archive-file",
  "client",
  "config",
  "actor",
  "desk",
  "provider",
  "model",
  "base-url",
  "api-key",
  "focus",
  "max-items",
  "max-cost",
  "max-tokens",
  "timeout-ms",
  "max-response-bytes",
  "rules",
  "interval",
  "channel",
  "filter",
  "kinds",
  "secret",
  "stale-hours",
  "project",
  "to",
  "note",
  "result",
  "reason",
  "expect-owner",
  "expect-version",
  "lease-seconds",
  "start",
  "target",
  "remote",
  "mode",
  "connect",
  "branch",
  "subdir",
  "author-name",
  "author-email",
  "commit-message",
]);

function detectCommand(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === "--") {
      return argv[i + 1];
    }
    if (arg.startsWith("--")) {
      if (arg.includes("=")) continue;
      if (STRING_OPTION_NAMES.has(arg.slice(2))) {
        i += 1;
      }
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") {
      continue;
    }
    return arg;
  }
  return undefined;
}

function invalidLeadingDashDbError(source: "--db" | "LOREDESK_DB", raw?: string): Error {
  const target = raw !== undefined ? `${source} value '${raw}'` : `${source} value`;
  const example = raw?.startsWith("-") ? `./${raw}` : "./-x";
  return new Error(
    `Invalid ${target}: database path must not start with '-' (use ${example} or a path containing a directory separator if a relative file name starts with a dash).`,
  );
}

function parseRawArgs(argv: readonly string[]) {
  const detectedCommand = detectCommand(argv);
  const isBooleanStatusCommand = detectedCommand === "sleep" || detectedCommand === "connect";
  const isUpgradeCommand = detectedCommand === "upgrade";
  try {
    return parseArgs({
      args: [...argv],
      allowPositionals: true,
      strict: true,
      options: {
        help: { type: "boolean", short: "h", default: false },
        version: isUpgradeCommand
          ? { type: "string" }
          : { type: "boolean", short: "v", default: false },
        check: { type: "boolean", default: false },
        yes: { type: "boolean", short: "y", default: false },
        target: { type: "string" },
        db: { type: "string" },
        port: { type: "string" },
        host: { type: "string" },
        as: { type: "string" },
        "agent-writes": { type: "string" },
        url: { type: "string" },
        token: { type: "string" },
        auth: { type: "string" },
        "require-token": { type: "boolean", default: false },
        "public-read": { type: "boolean", default: false },
        "public-rate-limit": { type: "string" },
        "public-url": { type: "string" },
        "trust-proxy": { type: "boolean", default: false },
        headless: { type: "boolean", default: false },
        "no-mcp": { type: "boolean", default: false },
        "sleep-every": { type: "string" },
        "sleep-after": { type: "string" },
        "sleep-max-ops": { type: "string" },
        "sleep-protect": { type: "string" },
        "sleep-reads-scratch": { type: "boolean", default: false },
        // `sleep --status` and `connect --status` are boolean switches while `write --status <status>` takes a value.
        status: isBooleanStatusCommand ? { type: "boolean", default: false } : { type: "string" },
        client: { type: "string" },
        config: { type: "string" },
        "no-verify": { type: "boolean", default: false },
        print: { type: "boolean", default: false },
        rule: { type: "boolean", default: false },
        rotate: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        "print-token": { type: "boolean", default: false },
        mine: { type: "boolean", default: false },
        "include-drafts": { type: "boolean", default: false },
        "as-of": { type: "string" },
        "default-type": { type: "string" },
        from: { type: "string" },
        prefix: { type: "string" },
        state: { type: "string" },
        "github-token": { type: "string" },
        "on-conflict": { type: "string" },
        "on-existing": { type: "string" },
        log: { type: "string" },
        name: { type: "string" },
        template: { type: "string" },
        "list-templates": { type: "boolean", default: false },
        "allow-private": { type: "boolean", default: false },
        role: { type: "string" },
        limit: { type: "string" },
        type: { type: "string" },
        title: { type: "string" },
        body: { type: "string" },
        file: { type: "string" },
        tags: { type: "string" },
        "dry-run": { type: "boolean", default: false },
        apply: { type: "boolean", default: false },
        force: { type: "boolean", default: false },
        "version-days": { type: "string" },
        "event-days": { type: "string" },
        "archive-dir": { type: "string" },
        "archive-file": { type: "string" },
        actor: { type: "string" },
        desk: { type: "string" },
        provider: { type: "string" },
        model: { type: "string" },
        "base-url": { type: "string" },
        "api-key": { type: "string" },
        focus: { type: "string" },
        "max-items": { type: "string" },
        "max-cost": { type: "string" },
        "max-tokens": { type: "string" },
        "timeout-ms": { type: "string" },
        "max-response-bytes": { type: "string" },
        rules: { type: "string" },
        interval: { type: "string" },
        watch: { type: "boolean", default: false },
        once: { type: "boolean", default: false },
        channel: { type: "string" },
        filter: { type: "string" },
        kinds: { type: "string" },
        secret: { type: "string" },
        "stale-hours": { type: "string" },
        project: { type: "string" },
        to: { type: "string" },
        release: { type: "boolean", default: false },
        note: { type: "string" },
        result: { type: "string" },
        reason: { type: "string" },
        "expect-owner": { type: "string" },
        "expect-version": { type: "string" },
        "lease-seconds": { type: "string" },
        start: { type: "string" },
        remote: { type: "string" },
        mode: { type: "string" },
        connect: { type: "string" },
        branch: { type: "string" },
        subdir: { type: "string" },
        "clear-token": { type: "boolean", default: false },
        "allow-local": { type: "boolean", default: false },
        enable: { type: "boolean", default: false },
        disable: { type: "boolean", default: false },
        "author-name": { type: "string" },
        "author-email": { type: "string" },
        "commit-message": { type: "string" },
      },
    });
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      error.code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE" &&
      error.message.includes("Option '--db' argument is ambiguous")
    ) {
      throw invalidLeadingDashDbError("--db");
    }
    throw error;
  }
}

/**
 * Parses CLI argv with `LOREDESK_*` environment variable fallbacks.
 * Flags always override environment variables.
 */
export function parseCliArgs(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): ParsedCli {
  const { values, positionals } = parseRawArgs(argv);

  const command = positionals[0] ?? "serve";
  const restPositionals = positionals.length > 0 ? positionals.slice(1) : [];
  const isVersionFlag = typeof values.version === "boolean" && values.version;
  const targetVersionFlag =
    values.target ?? (typeof values.version === "string" ? values.version : undefined);
  const explicitDb = values.db ?? env.LOREDESK_DB;
  if (
    explicitDb !== undefined &&
    !values.help &&
    !isVersionFlag &&
    command !== "help" &&
    explicitDb.startsWith("-") &&
    !explicitDb.includes("/") &&
    !explicitDb.includes("\\")
  ) {
    throw invalidLeadingDashDbError(values.db !== undefined ? "--db" : "LOREDESK_DB", explicitDb);
  }

  const sleepEvery = parseOptionalSleepEvery(values["sleep-every"] ?? env.LOREDESK_SLEEP_EVERY);
  const sleepAfter = parsePositiveIntFlag(
    "--sleep-after",
    values["sleep-after"] ?? env.LOREDESK_SLEEP_AFTER,
    validateSleepAfter,
  );
  const sleepMaxOps =
    parsePositiveIntFlag(
      "--sleep-max-ops",
      values["sleep-max-ops"] ?? env.LOREDESK_SLEEP_MAX_OPS,
      validateSleepMaxOps,
    ) ?? DEFAULT_SLEEP_MAX_OPS;
  const sleepProtect = parseSleepProtectFlag(values["sleep-protect"] ?? env.LOREDESK_SLEEP_PROTECT);
  const sleepReadsScratch =
    values["sleep-reads-scratch"] ||
    parseBooleanEnv("LOREDESK_SLEEP_READS_SCRATCH", env.LOREDESK_SLEEP_READS_SCRATCH);

  const sleepConfig: CliSleepConfig = {
    maxOps: sleepMaxOps,
    protect: sleepProtect,
    readsScratch: sleepReadsScratch,
  };
  if (sleepEvery !== undefined) sleepConfig.every = sleepEvery;
  if (sleepAfter !== undefined) sleepConfig.after = sleepAfter;

  const authFlag = parseAuthFlag(values.auth);

  const config: CliConfig = {
    dbPath: explicitDb ?? "./lore.db",
    port: parsePort(values.port ?? env.LOREDESK_PORT, 4747),
    host: values.host ?? env.LOREDESK_HOST ?? "127.0.0.1",
    actor: values.as ?? env.LOREDESK_AS,
    agentWrites: parseAgentWrites(values["agent-writes"] ?? env.LOREDESK_AGENT_WRITES),
    url: values.url ?? env.LOREDESK_URL,
    token: values.token ?? env.LOREDESK_TOKEN,
    requireToken:
      authFlag === "token" ||
      values["require-token"] ||
      parseBooleanEnv("LOREDESK_REQUIRE_TOKEN", env.LOREDESK_REQUIRE_TOKEN),
    publicRead:
      authFlag === "public-read" ||
      values["public-read"] ||
      parseBooleanEnv("LOREDESK_PUBLIC_READ", env.LOREDESK_PUBLIC_READ),
    publicRateLimit: parsePublicRateLimit(
      values["public-rate-limit"] ?? env.LOREDESK_PUBLIC_RATE_LIMIT,
      DEFAULT_PUBLIC_RATE_LIMIT,
    ),
    publicUrl: parseOptionalPublicUrl(values["public-url"], env.LOREDESK_PUBLIC_URL),
    trustProxy:
      values["trust-proxy"] || parseBooleanEnv("LOREDESK_TRUST_PROXY", env.LOREDESK_TRUST_PROXY),
    headless: values.headless || parseBooleanEnv("LOREDESK_HEADLESS", env.LOREDESK_HEADLESS),
    noMcp: values["no-mcp"] || parseBooleanEnv("LOREDESK_NO_MCP", env.LOREDESK_NO_MCP),
    sleep: sleepConfig,
  };

  return {
    command,
    positionals: restPositionals,
    config,
    flags: {
      help: values.help,
      version: isVersionFlag,
      json: values.json,
      printToken: values["print-token"],
      rotate: values.rotate,
      mine: values.mine,
      includeDrafts: values["include-drafts"],
      status: typeof values.status === "boolean" ? values.status : false,
      conceptStatus:
        typeof values.status === "string" ? parseConceptStatusFlag(values.status) : undefined,
      client: values.client,
      config: values.config,
      noVerify: values["no-verify"],
      print: values.print,
      rule: values.rule,
      explicitDb,
      explicitToken: values.token,
      asOf: values["as-of"],
      defaultType: values["default-type"],
      from: parseImportFromFlag(values.from),
      prefix: values.prefix,
      state: parseGitHubStateFlag(values.state),
      githubToken: values["github-token"],
      onConflict: values["on-conflict"],
      onExisting: values["on-existing"],
      log: values.log,
      name: values.name,
      template: values.template,
      listTemplates: values["list-templates"],
      allowPrivate:
        values["allow-private"] ||
        parseBooleanEnv("LOREDESK_CLONE_ALLOW_PRIVATE", env.LOREDESK_CLONE_ALLOW_PRIVATE),
      role: values.role,
      limit:
        command === "embed"
          ? parseEmbedLimitFlag(values.limit)
          : command === "webhooks"
            ? parseWebhookDeliveriesLimitFlag(values.limit)
            : parseSearchLimitFlag(values.limit),
      type: values.type,
      title: values.title,
      body: values.body,
      file: values.file,
      tags: parseCommaTagsFlag(values.tags),
      dryRun: values["dry-run"],
      apply: values.apply,
      force: values.force,
      versionDays: parseStrictPositiveIntFlag("--version-days", values["version-days"]),
      eventDays: parseStrictPositiveIntFlag("--event-days", values["event-days"]),
      archiveDir: values["archive-dir"],
      archiveFile: values["archive-file"],
      actor: values.actor,
      desk: values.desk,
      provider: values.provider,
      model: values.model,
      baseUrl: values["base-url"],
      apiKey: values["api-key"],
      focus: values.focus,
      maxItems: parseOptionalSleeperIntFlag("--max-items", values["max-items"]),
      maxCost: parseOptionalSleeperNumberFlag("--max-cost", values["max-cost"]),
      maxTokens: parseOptionalSleeperIntFlag("--max-tokens", values["max-tokens"]),
      timeoutMs: parseOptionalSleeperIntFlag("--timeout-ms", values["timeout-ms"]),
      maxResponseBytes: parseOptionalSleeperIntFlag(
        "--max-response-bytes",
        values["max-response-bytes"],
      ),
      rules: values.rules,
      interval: values.interval,
      watch: values.watch,
      once: values.once,
      channel: parseWebhookChannelFlag(values.channel),
      filter: parseWebhookFilterFlag(values.filter),
      kinds: parseCommaListFlag(values.kinds),
      secret: values.secret,
      staleHours: parseOptionalSleeperNumberFlag("--stale-hours", values["stale-hours"]),
      project: values.project,
      to: values.to,
      release: values.release,
      note: values.note,
      result: values.result,
      reason: values.reason,
      expectOwner: values["expect-owner"],
      expectVersion: parseOptionalSleeperIntFlag("--expect-version", values["expect-version"]),
      leaseSeconds: parseOptionalSleeperIntFlag("--lease-seconds", values["lease-seconds"]),
      start: parseOptionalSignedIntFlag("--start", values.start),
      check: values.check,
      yes: values.yes,
      target: targetVersionFlag,
      remote: values.remote,
      mode: values.mode,
      connect: values.connect,
      branch: values.branch,
      subdir: values.subdir,
      clearToken: values["clear-token"],
      allowLocal: values["allow-local"],
      enable: values.enable,
      disable: values.disable,
      authorName: values["author-name"],
      authorEmail: values["author-email"],
      commitMessage: values["commit-message"],
    },
  };
}
