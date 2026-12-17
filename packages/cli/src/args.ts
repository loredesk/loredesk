import { parseArgs } from "node:util";
import type { AgentWriteMode } from "@loredesk/core";
import { DEFAULT_PUBLIC_RATE_LIMIT } from "@loredesk/server";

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
  trustProxy: boolean;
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
    explicitDb: string | undefined;
    asOf: string | undefined;
    defaultType: string | undefined;
    onExisting: string | undefined;
    log: string | undefined;
    name: string | undefined;
    template: string | undefined;
    role: string | undefined;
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

/**
 * Parses CLI argv with `LOREDESK_*` environment variable fallbacks.
 * Flags always override environment variables.
 */
export function parseCliArgs(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): ParsedCli {
  const { values, positionals } = parseArgs({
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
      "trust-proxy": { type: "boolean", default: false },
      rotate: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      "print-token": { type: "boolean", default: false },
      mine: { type: "boolean", default: false },
      "include-drafts": { type: "boolean", default: false },
      "as-of": { type: "string" },
      "default-type": { type: "string" },
      "on-existing": { type: "string" },
      log: { type: "string" },
      name: { type: "string" },
      template: { type: "string" },
      role: { type: "string" },
    },
  });

  const command = positionals[0] ?? "serve";
  const restPositionals = positionals.length > 0 ? positionals.slice(1) : [];
  const explicitDb = values.db ?? env.LOREDESK_DB;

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
    trustProxy:
      values["trust-proxy"] || parseBooleanEnv("LOREDESK_TRUST_PROXY", env.LOREDESK_TRUST_PROXY),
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
      explicitDb,
      asOf: values["as-of"],
      defaultType: values["default-type"],
      onExisting: values["on-existing"],
      log: values.log,
      name: values.name,
      template: values.template,
      role: values.role,
    },
  };
}
