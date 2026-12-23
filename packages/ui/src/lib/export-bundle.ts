export const GENERIC_EXPORT_FILENAME = "loredesk-export.tar.gz";

/**
 * Builds a dated OKF export archive filename using the caller's local calendar date:
 * `loredesk-export-YYYY-MM-DD.tar.gz`.
 */
export function buildExportFilename(date: Date = new Date()): string {
  const year = String(date.getFullYear()).padStart(4, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `loredesk-export-${year}-${month}-${day}.tar.gz`;
}

function sanitizeFilename(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lastSegment = trimmed.split(/[/\\]/).pop() ?? "";
  let cleaned = "";
  for (let i = 0; i < lastSegment.length; i += 1) {
    const code = lastSegment.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) {
      cleaned += lastSegment[i];
    }
  }
  cleaned = cleaned.trim();
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return null;
  }
  return cleaned;
}

/**
 * Parses a filename from an HTTP `Content-Disposition` header, supporting both
 * RFC 5987 (`filename*=charset'lang'value`) and classic `filename=` parameters.
 * `filename*` takes precedence when both are present.
 */
export function parseContentDispositionFilename(header: string | null | undefined): string | null {
  if (!header) return null;

  // Prefer RFC 5987 extended filename* parameter
  const extMatch = /;\s*filename\*\s*=\s*([^;]+)/i.exec(header);
  if (extMatch?.[1]) {
    let rawExt = extMatch[1].trim();
    if (rawExt.startsWith('"') && rawExt.endsWith('"') && rawExt.length >= 2) {
      rawExt = rawExt.slice(1, -1);
    }
    const rfc5987 = /^[^']*'[^']*'(.*)$/.exec(rawExt);
    const encoded = rfc5987?.[1] ?? rawExt;
    try {
      const decoded = decodeURIComponent(encoded);
      const sanitized = sanitizeFilename(decoded);
      if (sanitized) return sanitized;
    } catch {
      const sanitized = sanitizeFilename(encoded);
      if (sanitized) return sanitized;
    }
  }

  // Fallback to classic filename= parameter (quoted or unquoted token)
  const quotedMatch = /;\s*filename\s*=\s*"((?:\\.|[^"\\])*)"/i.exec(header);
  if (quotedMatch?.[1] !== undefined) {
    const unescaped = quotedMatch[1].replace(/\\(.)/g, "$1");
    const sanitized = sanitizeFilename(unescaped);
    if (sanitized) return sanitized;
  }

  const tokenMatch = /;\s*filename\s*=\s*([^;\s"]+)/i.exec(header);
  if (tokenMatch?.[1]) {
    const sanitized = sanitizeFilename(tokenMatch[1]);
    if (sanitized) return sanitized;
  }

  return null;
}

/**
 * Resolves the download filename for an export response: uses the server-supplied
 * `Content-Disposition` filename when it is non-generic, otherwise falls back to
 * the local dated filename (`loredesk-export-YYYY-MM-DD.tar.gz`).
 */
export function resolveExportFilename(
  contentDisposition: string | null | undefined,
  date: Date = new Date(),
): string {
  const parsed = parseContentDispositionFilename(contentDisposition);
  if (parsed && parsed.toLowerCase() !== GENERIC_EXPORT_FILENAME) {
    return parsed;
  }
  return buildExportFilename(date);
}

/**
 * Maps an export request error into a user-facing alert message.
 */
export function formatExportError(error: unknown): string {
  const status =
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    typeof (error as { status?: unknown }).status === "number"
      ? (error as { status: number }).status
      : undefined;

  if (status === 401) {
    return "Sign in with a token to export this desk.";
  }
  if (status === 403) {
    return "Export is not available for read-only viewers.";
  }
  if (status !== undefined && status >= 500 && status <= 599) {
    return `Export failed on the server (HTTP ${status}). Try again.`;
  }
  if (status !== undefined) {
    const message =
      error instanceof Error
        ? error.message.trim()
        : typeof (error as { message?: unknown }).message === "string"
          ? (error as { message: string }).message.trim()
          : "";
    if (message && !message.startsWith(`HTTP ${status}`)) {
      return `Export failed (HTTP ${status}): ${message}`;
    }
    return `Export failed (HTTP ${status}).`;
  }
  return "Export failed: network error.";
}

/**
 * Triggers a browser file download for a Blob via an object URL and temporary `<a download>`.
 */
export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    // Defer revocation so browsers finish reading the object URL for the download
    globalThis.setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 1000);
  }
}
