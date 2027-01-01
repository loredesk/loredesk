/**
 * Allowlist for link targets that may be rendered as clickable `href` values (#003).
 *
 * Allowed:
 * - absolute `http:`, `https:` and `mailto:` URLs (scheme compared case-insensitively),
 * - fragment-only links starting with `#`,
 * - root-relative paths starting with a single `/` (never protocol-relative `//`).
 *
 * Everything else (`javascript:`, `data:`, `vbscript:`, `file:`, `blob:`, relative
 * paths without a leading slash, backslash tricks, ...) returns `undefined`. Any ASCII
 * whitespace or control character (U+0000-U+0020, U+007F) anywhere in the value, or any
 * Unicode whitespace, also rejects it, so variants such as `" \tjava\nscript:"` or
 * `"JaVaScRiPt:"` never pass.
 */
export function safeHref(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length === 0) return undefined;
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return undefined;
  }
  if (/\s/u.test(raw)) return undefined;
  if (raw.includes("\\")) return undefined;
  if (raw.startsWith("#")) return raw;
  if (raw.startsWith("/")) return raw.startsWith("//") ? undefined : raw;
  const lower = raw.toLowerCase();
  if (lower.startsWith("http://") || lower.startsWith("https://") || lower.startsWith("mailto:")) {
    return raw;
  }
  return undefined;
}

/** True when {@link safeHref} accepts the value. */
export function isSafeHref(raw: unknown): boolean {
  return safeHref(raw) !== undefined;
}
