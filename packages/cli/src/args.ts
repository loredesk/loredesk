import { parseArgs } from "node:util";
import {
  type AgentWriteMode,
  DEFAULT_SLEEP_MAX_OPS,
  DEFAULT_SLEEP_PROTECT,
  type ImportFromFormat,
  isImportFromFormat,
  LoredeskError,
  MAX_RETENTION_DAYS,
  parseSleepDuration,
  type SleepConfig,
  type SleepProtectMode,
  validateRetentionDays,
  validateSleepAfter,
  validateSleepMaxOps,
  validateSleepProtect,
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
    explicitDb: string | undefined;
    asOf: string | undefined;
    defaultType: string | undefined;
    from: ImportFromFormat | undefined;
    onExisting: string | undefined;
    log: string | undefined;
    name: string | undefined;
    template: string | undefined;
    role: string | undefined;
    dryRun: boolean;
    apply: boolean;
    versionDays: number | undefined;
    eventDays: number | undefined;
    archiveDir: string | undefined;
    archiveFile: string | undefined;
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
  throw new Error(`Invalid --from value: '${raw}' (expected okf, obsidian, notion, or confluence)`);
}

function invalidLeadingDashDbError(source: "--db" | "LOREDESK_DB", raw?: string): Error {
  const target = raw !== undefined ? `${source} value '${raw}'` : `${source} value`;
  const example = raw?.startsWith("-") ? `./${raw}` : "./-x";
  return new Error(
    `Invalid ${target}: database path must not start with '-' (use ${example} or a path containing a directory separator if a relative file name starts with a dash).`,
  );
}

function parseRawArgs(argv: readonly string[]) {
  try {
    return parseArgs({
      args: [...argv],
      allowPositionals: true,
      strict: true,
      options: {
        help: { type: "boolean", short: "h", default: false },
        version: { type: "boolean", short: "v", default: false },
        db: { type: "string" },
        port: { type: "string" },
        host: { type: "string" },
        as: { type: "string" },
        "agent-writes": { type: "string" },
        url: { type: "string" },
        token: { type: "string" },
        "require-token": { type: "boolean", default: false },
        "public-read": { type: "boolean", default: false },
        "public-rate-limit": { type: "string" },
        "public-url": { type: "string" },
        "trust-proxy": { type: "boolean", default: false },
        "sleep-every": { type: "string" },
        "sleep-after": { type: "string" },
        "sleep-max-ops": { type: "string" },
        "sleep-protect": { type: "string" },
        "sleep-reads-scratch": { type: "boolean", default: false },
        status: { type: "boolean", default: false },
        rotate: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        "print-token": { type: "boolean", default: false },
        mine: { type: "boolean", default: false },
        "include-drafts": { type: "boolean", default: false },
        "as-of": { type: "string" },
        "default-type": { type: "string" },
        from: { type: "string" },
        "on-existing": { type: "string" },
        log: { type: "string" },
        name: { type: "string" },
        template: { type: "string" },
        role: { type: "string" },
        "dry-run": { type: "boolean", default: false },
        apply: { type: "boolean", default: false },
        "version-days": { type: "string" },
        "event-days": { type: "string" },
        "archive-dir": { type: "string" },
        "archive-file": { type: "string" },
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
  const explicitDb = values.db ?? env.LOREDESK_DB;
  if (
    explicitDb !== undefined &&
    !values.help &&
    !values.version &&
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

  const config: CliConfig = {
    dbPath: explicitDb ?? "./lore.db",
    port: parsePort(values.port ?? env.LOREDESK_PORT, 4747),
    host: values.host ?? env.LOREDESK_HOST ?? "127.0.0.1",
    actor: values.as ?? env.LOREDESK_AS,
    agentWrites: parseAgentWrites(values["agent-writes"] ?? env.LOREDESK_AGENT_WRITES),
    url: values.url ?? env.LOREDESK_URL,
    token: values.token ?? env.LOREDESK_TOKEN,
    requireToken:
      values["require-token"] ||
      parseBooleanEnv("LOREDESK_REQUIRE_TOKEN", env.LOREDESK_REQUIRE_TOKEN),
    publicRead:
      values["public-read"] || parseBooleanEnv("LOREDESK_PUBLIC_READ", env.LOREDESK_PUBLIC_READ),
    publicRateLimit: parsePublicRateLimit(
      values["public-rate-limit"] ?? env.LOREDESK_PUBLIC_RATE_LIMIT,
      DEFAULT_PUBLIC_RATE_LIMIT,
    ),
    publicUrl: parseOptionalPublicUrl(values["public-url"], env.LOREDESK_PUBLIC_URL),
    trustProxy:
      values["trust-proxy"] || parseBooleanEnv("LOREDESK_TRUST_PROXY", env.LOREDESK_TRUST_PROXY),
    sleep: sleepConfig,
  };

  return {
    command,
    positionals: restPositionals,
    config,
    flags: {
      help: values.help,
      version: values.version,
      json: values.json,
      printToken: values["print-token"],
      rotate: values.rotate,
      mine: values.mine,
      includeDrafts: values["include-drafts"],
      status: values.status,
      explicitDb,
      asOf: values["as-of"],
      defaultType: values["default-type"],
      from: parseImportFromFlag(values.from),
      onExisting: values["on-existing"],
      log: values.log,
      name: values.name,
      template: values.template,
      role: values.role,
      dryRun: values["dry-run"],
      apply: values.apply,
      versionDays: parseStrictPositiveIntFlag("--version-days", values["version-days"]),
      eventDays: parseStrictPositiveIntFlag("--event-days", values["event-days"]),
      archiveDir: values["archive-dir"],
      archiveFile: values["archive-file"],
    },
  };
}
