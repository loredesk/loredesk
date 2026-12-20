import { createHash } from "node:crypto";
import type { ImportProvenance, ImportSourceFormat } from "./types.js";

const SECRET_TOKEN_RE = /\b(?:ghp|github_pat|gho|ghu|ghs)_[A-Za-z0-9_]+\b|\bld_[A-Za-z0-9_-]+\b/g;
const BEARER_HEADER_RE = /\b(Bearer)[ \t]+([^\s"'`,;]+)/gi;

/** Computes a `sha256:<64-hex>` content hash for provenance tracking. */
export function sha256Prefixed(input: Uint8Array | string): string {
  const hash = createHash("sha256");
  if (typeof input === "string") {
    hash.update(input, "utf8");
  } else {
    hash.update(input);
  }
  return `sha256:${hash.digest("hex")}`;
}

export interface BuildProvenanceParams {
  source: ImportSourceFormat;
  sourceKey: string;
  sourcePath?: string;
  sourceUrl?: string;
  importedAt: string;
  sourceHash: string;
}

/** Builds a clean `ImportProvenance` record without undefined optional keys. */
export function buildProvenance(params: BuildProvenanceParams): ImportProvenance {
  const out: ImportProvenance = {
    source: params.source,
    source_key: params.sourceKey,
    imported_at: params.importedAt,
    source_hash: params.sourceHash,
  };
  if (params.sourcePath !== undefined) out.source_path = params.sourcePath;
  if (params.sourceUrl !== undefined) out.source_url = params.sourceUrl;
  return out;
}

/**
 * Redacts GitHub tokens (`ghp_*`, `github_pat_*`, `gho_*`, `ghu_*`, `ghs_*`),
 * Loredesk tokens (`ld_*`), `Bearer <token>` values, and any explicit secret strings.
 */
export function redactSecrets(text: string, extraSecrets?: readonly string[]): string {
  let out = text;
  if (extraSecrets && extraSecrets.length > 0) {
    const unique = [...new Set(extraSecrets.filter((s) => s !== ""))].sort(
      (a, b) => b.length - a.length,
    );
    for (const secret of unique) {
      if (out.includes(secret)) {
        out = out.replaceAll(secret, "[REDACTED]");
      }
    }
  }
  out = out.replace(BEARER_HEADER_RE, "$1 [REDACTED]");
  out = out.replace(SECRET_TOKEN_RE, "[REDACTED]");
  return out;
}
