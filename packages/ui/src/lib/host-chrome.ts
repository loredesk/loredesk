const HOST_CHROME_META_SELECTOR = 'meta[name="loredesk-host-chrome"]';

let cachedExternalHostChrome: boolean | null = null;

/**
 * Returns true when an external host declares via
 * `<meta name="loredesk-host-chrome" content="external">` that it renders
 * outer shell chrome (such as actor controls, sign-out, version badge, and onboarding).
 * Lazily read once and cached.
 */
export function isExternalHostChrome(): boolean {
  if (cachedExternalHostChrome !== null) return cachedExternalHostChrome;
  if (typeof document === "undefined" || typeof document.querySelector !== "function") {
    return false;
  }
  const meta = document.querySelector(HOST_CHROME_META_SELECTOR);
  const value = (meta?.getAttribute("content") ?? "").trim().toLowerCase();
  cachedExternalHostChrome = value === "external";
  return cachedExternalHostChrome;
}

/** Resets the cached host-chrome flag (for tests). */
export function resetHostChromeCache(): void {
  cachedExternalHostChrome = null;
}
