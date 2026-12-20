const SENSITIVE_QUERY_PARAM_NAMES = new Set([
  "access_token",
  "refresh_token",
  "id_token",
  "client_secret",
  "token",
  "password",
  "secret",
  "api_key",
  "apikey",
  "key",
]);

const URL_USERINFO_RE = /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s@"'<>]+)@/gi;
const SENSITIVE_QUERY_PARAM_RE =
  /([?&])(access_token|refresh_token|id_token|client_secret|token|password|secret|api_key|apikey|key)=([^&#\s"'<>]*)/gi;
const BEARER_RE = /\b(Bearer)\s+(?!\[REDACTED\])([^\s"',;}\]]+)/gi;
const X_API_KEY_HEADER_RE = /\b(x-api-key\s*[:=]\s*)(?!\[REDACTED\])([^\s"',;}\]]+)/gi;
const AUTH_HEADER_RE = /\b(authorization\s*[:=]\s*)(?!Bearer\b|\[REDACTED\])([^\s"',;}\]]+)/gi;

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

export interface SleeperSecretConfig {
  apiKey?: string | undefined;
  token?: string | undefined;
  baseUrl?: string | undefined;
  deskUrl?: string | undefined;
  url?: string | undefined;
}

function addSecretIfPresent(target: Set<string>, value: string | undefined, minLength = 4): void {
  if (value === undefined) return;
  const trimmed = value.trim();
  if (trimmed.length >= minLength) {
    target.add(trimmed);
  }
}

function extractUrlSecrets(target: Set<string>, rawUrl: string | undefined): void {
  if (rawUrl === undefined || rawUrl.trim() === "") return;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.username !== "") {
      addSecretIfPresent(target, parsed.username);
      try {
        addSecretIfPresent(target, decodeURIComponent(parsed.username));
      } catch {
        // Ignore malformed percent encoding.
      }
    }
    if (parsed.password !== "") {
      addSecretIfPresent(target, parsed.password);
      try {
        addSecretIfPresent(target, decodeURIComponent(parsed.password));
      } catch {
        // Ignore malformed percent encoding.
      }
    }
    for (const [key, val] of parsed.searchParams.entries()) {
      if (SENSITIVE_QUERY_PARAM_NAMES.has(key.toLowerCase())) {
        addSecretIfPresent(target, val);
      }
    }
  } catch {
    // Non-URL strings are still covered by regex redaction below.
  }
}

/**
 * Collects known API keys, desk tokens, URL userinfo, and sensitive query parameter
 * values from sleeper config and environment variables for exact-match redaction.
 */
export function collectSleeperSecrets(
  config: SleeperSecretConfig = {},
  env: Record<string, string | undefined> = {},
): string[] {
  const secrets = new Set<string>();

  addSecretIfPresent(secrets, config.apiKey, 3);
  addSecretIfPresent(secrets, config.token, 3);

  addSecretIfPresent(secrets, env.OPENAI_API_KEY, 3);
  addSecretIfPresent(secrets, env.ANTHROPIC_API_KEY, 3);
  addSecretIfPresent(secrets, env.GEMINI_API_KEY, 3);
  addSecretIfPresent(secrets, env.LOREDESK_LLM_API_KEY, 3);
  addSecretIfPresent(secrets, env.LOREDESK_TOKEN, 3);

  extractUrlSecrets(secrets, config.baseUrl);
  extractUrlSecrets(secrets, config.deskUrl);
  extractUrlSecrets(secrets, config.url);
  extractUrlSecrets(secrets, env.LOREDESK_LLM_BASE_URL);
  extractUrlSecrets(secrets, env.LOREDESK_URL);
  extractUrlSecrets(secrets, env.OLLAMA_HOST);

  return [...secrets].sort((a, b) => b.length - a.length);
}

/**
 * Redacts API keys, desk tokens, authorization headers, URL userinfo, and sensitive
 * query parameters from any text before emitting logs, errors, reports, or DB records.
 */
export function redactSleeperSecrets(text: string, extraSecrets: readonly string[] = []): string {
  if (text === "") return text;

  let out = text;

  // 1. Exact secret matches (longest-first so partial prefixes don't leave tails behind).
  const uniqueSecrets = [
    ...new Set(extraSecrets.map((s) => s.trim()).filter((s) => s.length >= 3)),
  ].sort((a, b) => b.length - a.length);
  for (const secret of uniqueSecrets) {
    if (out.includes(secret)) {
      out = out.replaceAll(secret, "[REDACTED]");
    }
  }

  // 2. URL userinfo: scheme://user:pass@host -> scheme://[REDACTED]@host
  out = out.replace(URL_USERINFO_RE, "$1[REDACTED]@");

  // 3. Sensitive query params
  out = out.replace(SENSITIVE_QUERY_PARAM_RE, "$1$2=[REDACTED]");

  // 4. Auth headers / Bearer tokens
  out = out.replace(BEARER_RE, "$1 [REDACTED]");
  out = out.replace(X_API_KEY_HEADER_RE, "$1[REDACTED]");
  out = out.replace(AUTH_HEADER_RE, "$1[REDACTED]");

  // 5. Well-known provider/desk API key prefixes
  for (const pattern of TOKEN_PREFIX_PATTERNS) {
    out = out.replace(pattern, "[REDACTED]");
  }

  return out;
}

/**
 * Recursively scrubs every string inside an arbitrary JSON-like value using
 * `redactSleeperSecrets`.
 */
export function redactSleeperValue<T>(value: T, extraSecrets: readonly string[] = []): T {
  if (typeof value === "string") {
    return redactSleeperSecrets(value, extraSecrets) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSleeperValue(item, extraSecrets)) as T;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = redactSleeperValue(v, extraSecrets);
      }
    }
    return out as T;
  }
  return value;
}
