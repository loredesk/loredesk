import type { Desk } from "@loredesk/core";

export interface SleepRunnerContext {
  desk: Desk;
  actor: string;
  dryRun?: boolean;
  focus?: string[];
  maxItems?: number;
}

export interface SleepRunnerResult {
  status: "completed" | "dry_run" | "nothing_to_do";
  sleep_id?: number;
  change_id?: string;
  report_id?: string;
  applied: number;
  proposals_created: number;
  summary: string;
}

export interface SleepRunner {
  isConfigured(): boolean | Promise<boolean>;
  run(ctx: SleepRunnerContext): Promise<SleepRunnerResult>;
}

const SENSITIVE_QUERY_PARAM_NAMES = new Set([
  "access_token",
  "refresh_token",
  "id_token",
  "client_secret",
  "token",
  "password",
  "passwd",
  "pwd",
  "secret",
  "api_key",
  "apikey",
  "key",
]);

const URL_USERINFO_RE = /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s@"'<>]+)@/gi;
const SENSITIVE_QUERY_PARAM_RE =
  /([?&])(access_token|refresh_token|id_token|client_secret|token|password|passwd|pwd|secret|api_key|apikey|key)=([^&#\s"'<>]*)/gi;
const BEARER_RE = /\b(Bearer)\s+(?!\[REDACTED\])([^\s"',;}\]]+)/gi;
const X_API_KEY_HEADER_RE = /\b(x-api-key\s*[:=]\s*)(?!\[REDACTED\])([^\s"',;}\]]+)/gi;
const AUTH_HEADER_RE = /\b(authorization\s*[:=]\s*)(?!Bearer\b|\[REDACTED\])([^\s"',;}\]]+)/gi;
const KV_SECRET_RE =
  /\b(access_token|refresh_token|id_token|client_secret|api_key|apikey|secret|password|token)(\s*[:=]\s*["']?)(?!\[REDACTED\])([^\s"',;}\]]+)/gi;

const TOKEN_PREFIX_PATTERNS: readonly RegExp[] = [
  /\bsk-ant-[A-Za-z0-9_-]{4,}\b/g,
  /\bsk-proj-[A-Za-z0-9_-]{4,}\b/g,
  /\bsk-[A-Za-z0-9_-]{6,}\b/g,
  /\bAIza[A-Za-z0-9_-]{6,}\b/g,
  /\bxai-[A-Za-z0-9_-]{6,}\b/g,
  /\bld_[A-Za-z0-9_-]{6,}\b/g,
  /\bghp_[A-Za-z0-9_]{6,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{6,}\b/g,
];

function addSecret(target: Set<string>, value: string | undefined, minLength = 4): void {
  if (value === undefined) return;
  const trimmed = value.trim();
  if (trimmed.length >= minLength) {
    target.add(trimmed);
  }
}

function extractUrlSecrets(target: Set<string>, rawUrl: string | undefined): void {
  if (!rawUrl || rawUrl.trim() === "") return;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.username !== "") {
      addSecret(target, parsed.username);
      try {
        addSecret(target, decodeURIComponent(parsed.username));
      } catch {
        // Ignore malformed percent encoding
      }
    }
    if (parsed.password !== "") {
      addSecret(target, parsed.password);
      try {
        addSecret(target, decodeURIComponent(parsed.password));
      } catch {
        // Ignore malformed percent encoding
      }
    }
    for (const [k, v] of parsed.searchParams.entries()) {
      if (SENSITIVE_QUERY_PARAM_NAMES.has(k.toLowerCase())) {
        addSecret(target, v);
      }
    }
  } catch {
    // Non-URL strings are still covered by regex redaction
  }
}

/**
 * Collects known API keys, tokens, URL userinfo, and sensitive query param values
 * from environment variables for exact-match redaction on `/api/v1/sleep/run`.
 */
export function collectServerSleepSecrets(
  env: Record<string, string | undefined> = typeof process !== "undefined" ? process.env : {},
  extraSecrets: readonly string[] = [],
): string[] {
  const secrets = new Set<string>();
  const directVars = [
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "GEMINI_API_KEY",
    "XAI_API_KEY",
    "LOREDESK_LLM_API_KEY",
    "LOREDESK_SLEEP_API_KEY",
    "LOREDESK_EMBEDDING_API_KEY",
    "LOREDESK_EMBEDDINGS_API_KEY",
    "LOREDESK_VAULT_KEY",
    "LOREDESK_TOKEN",
    "LOREDESK_ADMIN_TOKEN",
    "GITHUB_TOKEN",
  ];
  for (const name of directVars) {
    addSecret(secrets, env[name], 3);
  }

  const urlVars = [
    "LOREDESK_SLEEP_BASE_URL",
    "LOREDESK_LLM_BASE_URL",
    "LOREDESK_EMBEDDING_BASE_URL",
    "LOREDESK_URL",
    "OLLAMA_HOST",
  ];
  for (const name of urlVars) {
    extractUrlSecrets(secrets, env[name]);
  }

  for (const secret of extraSecrets) {
    addSecret(secrets, secret, 3);
    extractUrlSecrets(secrets, secret);
  }

  return [...secrets].sort((a, b) => b.length - a.length);
}

/**
 * Strictly redacts API keys, tokens, Bearer/Authorization headers, URL userinfo,
 * sensitive query parameters, and key-value secrets from text.
 */
export function redactSleepSecrets(text: string, extraSecrets: readonly string[] = []): string {
  if (text === "") return text;
  let out = text;

  const uniqueSecrets = [
    ...new Set(extraSecrets.map((s) => s.trim()).filter((s) => s.length >= 3)),
  ].sort((a, b) => b.length - a.length);
  for (const secret of uniqueSecrets) {
    if (out.includes(secret)) {
      out = out.replaceAll(secret, "[REDACTED]");
    }
  }

  out = out.replace(URL_USERINFO_RE, "$1[REDACTED]@");
  out = out.replace(SENSITIVE_QUERY_PARAM_RE, "$1$2=[REDACTED]");
  out = out.replace(BEARER_RE, "$1 [REDACTED]");
  out = out.replace(X_API_KEY_HEADER_RE, "$1[REDACTED]");
  out = out.replace(AUTH_HEADER_RE, "$1[REDACTED]");
  out = out.replace(KV_SECRET_RE, "$1$2[REDACTED]");

  for (const pattern of TOKEN_PREFIX_PATTERNS) {
    out = out.replace(pattern, "[REDACTED]");
  }

  return out;
}

/** Recursively scrubs all string values in an arbitrary JSON-like payload. */
export function redactSleepValue<T>(value: T, extraSecrets: readonly string[] = []): T {
  if (typeof value === "string") {
    return redactSleepSecrets(value, extraSecrets) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSleepValue(item, extraSecrets)) as T;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = redactSleepValue(v, extraSecrets);
      }
    }
    return out as T;
  }
  return value;
}
