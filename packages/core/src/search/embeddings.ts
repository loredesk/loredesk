import type { SqlValue, Storage } from "../storage/types.js";
import { decodeFloat32Embedding, encodeFloat32Embedding } from "./vector.js";

export const DEFAULT_EMBEDDING_MODEL = "text-embedding-3-small";
export const DEFAULT_EMBEDDING_BASE_URL = "https://api.openai.com/v1";
export const DEFAULT_EMBEDDING_TIMEOUT_MS = 15_000;

export interface ConceptEmbeddingRecord {
  conceptId: string;
  contentHash: string;
  model: string;
  dimensions: number;
  embedding: Float32Array;
  updatedAt: string;
}

export interface UpsertConceptEmbeddingInput {
  conceptId: string;
  contentHash: string;
  model: string;
  embedding: readonly number[] | Float32Array;
  updatedAt: string;
}

interface ConceptEmbeddingRow {
  concept_id: string;
  content_hash: string;
  model: string;
  dimensions: number;
  embedding: unknown;
  updated_at: string;
}

export function toEmbeddingBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) {
    return value;
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  throw new RangeError("Stored embedding value is not binary data");
}

function rowToRecord(row: ConceptEmbeddingRow): ConceptEmbeddingRecord {
  return {
    conceptId: row.concept_id,
    contentHash: row.content_hash,
    model: row.model,
    dimensions: row.dimensions,
    embedding: decodeFloat32Embedding(toEmbeddingBytes(row.embedding), row.dimensions),
    updatedAt: row.updated_at,
  };
}

/** Reads a single stored concept embedding, or null if none exists. */
export async function getConceptEmbedding(
  storage: Storage,
  conceptId: string,
): Promise<ConceptEmbeddingRecord | null> {
  const row = await storage.get<ConceptEmbeddingRow>(
    `SELECT concept_id, content_hash, model, dimensions, embedding, updated_at
     FROM concept_embeddings
     WHERE concept_id = ?`,
    [conceptId],
  );
  return row ? rowToRecord(row) : null;
}

/** Inserts or updates a concept's stored float32 embedding (portable SQLite + PostgreSQL). */
export async function upsertConceptEmbedding(
  storage: Storage,
  record: UpsertConceptEmbeddingInput,
): Promise<void> {
  const bytes = encodeFloat32Embedding(record.embedding);
  const dimensions = record.embedding.length;
  await storage.run(
    `INSERT INTO concept_embeddings (concept_id, content_hash, model, dimensions, embedding, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(concept_id) DO UPDATE SET
       content_hash = excluded.content_hash,
       model = excluded.model,
       dimensions = excluded.dimensions,
       embedding = excluded.embedding,
       updated_at = excluded.updated_at`,
    [record.conceptId, record.contentHash, record.model, dimensions, bytes, record.updatedAt],
  );
}

/** Deletes a concept's stored embedding if present. */
export async function deleteConceptEmbedding(storage: Storage, conceptId: string): Promise<void> {
  await storage.run("DELETE FROM concept_embeddings WHERE concept_id = ?", [conceptId]);
}

/** Lists stored concept embeddings filtered by model and optional dimensions, ordered by concept_id. */
export async function listConceptEmbeddings(
  storage: Storage,
  filter: { model: string; dimensions?: number },
): Promise<ConceptEmbeddingRecord[]> {
  const clauses = ["model = ?"];
  const params: SqlValue[] = [filter.model];
  if (filter.dimensions !== undefined) {
    clauses.push("dimensions = ?");
    params.push(filter.dimensions);
  }
  const rows = await storage.all<ConceptEmbeddingRow>(
    `SELECT concept_id, content_hash, model, dimensions, embedding, updated_at
     FROM concept_embeddings
     WHERE ${clauses.join(" AND ")}
     ORDER BY concept_id ASC`,
    params,
  );
  return rows.map(rowToRecord);
}

export interface EmbeddingProvider {
  readonly model: string;
  readonly dimensions?: number;
  embed(texts: readonly string[], options?: { signal?: AbortSignal }): Promise<number[][]>;
}

export interface OpenAiCompatibleEmbeddingProviderOptions {
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  dimensions?: number;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

/**
 * Validates and normalizes an OpenAI-compatible embeddings base URL.
 * Requires `https:`, except `http:` is permitted strictly for loopback hosts
 * (`localhost`, `127.0.0.1`, `::1`) to support local Ollama / vLLM / LM Studio.
 * Rejects embedded credentials and strips trailing slashes.
 */
export function validateEmbeddingBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed === "") {
    throw new Error("Embedding base URL must not be empty");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid embedding base URL '${rawUrl}'`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("Embedding base URL must not include embedded credentials");
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new Error("Embedding base URL must not include a query string or fragment");
  }
  if (parsed.protocol === "http:") {
    const normalizedHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (!LOOPBACK_HOSTS.has(normalizedHost)) {
      throw new Error(
        `Insecure http:// embedding base URL is only allowed for loopback hosts (localhost, 127.0.0.1, ::1), got '${parsed.hostname}'`,
      );
    }
  } else if (parsed.protocol !== "https:") {
    throw new Error(
      `Unsupported embedding base URL protocol '${parsed.protocol}' (expected https: or loopback http:)`,
    );
  }
  const pathname = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${pathname}`;
}

/** Redacts an explicit secret as well as common Bearer and `sk-` API key patterns. */
export function redactEmbeddingSecret(text: string, secret?: string): string {
  let out = text;
  if (secret !== undefined && secret !== "") {
    out = out.split(secret).join("[REDACTED]");
    const trimmed = secret.trim();
    if (trimmed !== "" && trimmed !== secret) {
      out = out.split(trimmed).join("[REDACTED]");
    }
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]");
  out = out.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]");
  return out;
}

function parsePositiveIntOption(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer, got ${String(value)}`);
  }
  return value;
}

function parseEnvPositiveInt(name: string, raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${name} value '${raw}': expected a positive integer`);
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Invalid ${name} value '${raw}': expected a positive integer`);
  }
  return value;
}

interface RawEmbeddingDataItem {
  index?: unknown;
  embedding?: unknown;
}

/**
 * Zero-dependency OpenAI-compatible `/embeddings` HTTP client using native `fetch`.
 * Works with OpenAI, OpenRouter, Ollama (`/v1`), vLLM, and LM Studio.
 */
export class OpenAiCompatibleEmbeddingProvider implements EmbeddingProvider {
  readonly model: string;
  readonly dimensions?: number;
  readonly #apiKey: string | undefined;
  readonly #baseUrl: string;
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;

  constructor(options: OpenAiCompatibleEmbeddingProviderOptions = {}) {
    const model = (options.model ?? DEFAULT_EMBEDDING_MODEL).trim();
    if (model === "") {
      throw new Error("Embedding model must not be empty");
    }
    this.model = model;
    if (options.dimensions !== undefined) {
      this.dimensions = parsePositiveIntOption("dimensions", options.dimensions);
    }
    const trimmedKey = options.apiKey?.trim();
    this.#apiKey = trimmedKey && trimmedKey !== "" ? trimmedKey : undefined;
    this.#baseUrl = validateEmbeddingBaseUrl(options.baseUrl ?? DEFAULT_EMBEDDING_BASE_URL);
    this.#timeoutMs =
      options.timeoutMs !== undefined
        ? parsePositiveIntOption("timeoutMs", options.timeoutMs)
        : DEFAULT_EMBEDDING_TIMEOUT_MS;
    this.#fetch = options.fetch ?? globalThis.fetch;
  }

  async embed(texts: readonly string[], options?: { signal?: AbortSignal }): Promise<number[][]> {
    if (texts.length === 0) return [];

    const headers: Record<string, string> = {
      "content-type": "application/json",
    };
    if (this.#apiKey !== undefined) {
      headers.authorization = `Bearer ${this.#apiKey}`;
    }

    const payload: { model: string; input: readonly string[]; dimensions?: number } = {
      model: this.model,
      input: texts,
    };
    if (this.dimensions !== undefined) {
      payload.dimensions = this.dimensions;
    }

    const timeoutSignal = AbortSignal.timeout(this.#timeoutMs);
    const signal = options?.signal
      ? AbortSignal.any([options.signal, timeoutSignal])
      : timeoutSignal;

    let response: Response;
    try {
      response = await this.#fetch(`${this.#baseUrl}/embeddings`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Embedding request failed: ${redactEmbeddingSecret(reason, this.#apiKey)}`);
    }

    if (!response.ok) {
      let bodySnippet = "";
      try {
        const rawText = await response.text();
        bodySnippet = rawText.slice(0, 500).trim();
      } catch {
        bodySnippet = "";
      }
      const redactedBody = redactEmbeddingSecret(bodySnippet, this.#apiKey);
      const suffix = redactedBody !== "" ? `: ${redactedBody}` : "";
      throw new Error(`Embedding request failed with HTTP ${response.status}${suffix}`);
    }

    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Invalid JSON from embedding provider: ${redactEmbeddingSecret(reason, this.#apiKey)}`,
      );
    }

    if (typeof parsed !== "object" || parsed === null || !("data" in parsed)) {
      throw new Error("Invalid embedding response: missing 'data' array");
    }
    const data = (parsed as { data: unknown }).data;
    if (!Array.isArray(data) || data.length !== texts.length) {
      throw new Error(
        `Invalid embedding response: expected ${texts.length} item(s), got ${Array.isArray(data) ? data.length : "non-array"}`,
      );
    }

    const items = data as RawEmbeddingDataItem[];
    const hasAnyIndex = items.some(
      (item) => item !== null && typeof item === "object" && item.index !== undefined,
    );
    const ordered: (number[] | undefined)[] = new Array<number[] | undefined>(texts.length);
    let expectedDim: number | undefined = this.dimensions;

    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (typeof item !== "object" || item === null) {
        throw new Error(`Invalid embedding response: item ${i} is not an object`);
      }

      let targetIndex: number;
      if (hasAnyIndex) {
        if (
          typeof item.index !== "number" ||
          !Number.isInteger(item.index) ||
          item.index < 0 ||
          item.index >= texts.length
        ) {
          throw new Error(`Invalid embedding response: item ${i} has invalid index`);
        }
        targetIndex = item.index;
      } else {
        targetIndex = i;
      }

      if (ordered[targetIndex] !== undefined) {
        throw new Error(`Invalid embedding response: duplicate index ${targetIndex}`);
      }

      if (!Array.isArray(item.embedding) || item.embedding.length === 0) {
        throw new Error(`Invalid embedding response: item ${targetIndex} has empty embedding`);
      }

      const vec: number[] = [];
      for (let j = 0; j < item.embedding.length; j += 1) {
        const val = item.embedding[j];
        if (typeof val !== "number" || !Number.isFinite(val)) {
          throw new Error(
            `Invalid embedding response: non-finite number at item ${targetIndex}, index ${j}`,
          );
        }
        vec.push(val);
      }

      if (expectedDim === undefined) {
        expectedDim = vec.length;
      } else if (vec.length !== expectedDim) {
        throw new Error(
          `Invalid embedding response: inconsistent dimensions (expected ${expectedDim}, got ${vec.length})`,
        );
      }

      ordered[targetIndex] = vec;
    }

    const result: number[][] = [];
    for (let i = 0; i < ordered.length; i += 1) {
      const vec = ordered[i];
      if (!vec) {
        throw new Error(`Invalid embedding response: missing item for index ${i}`);
      }
      result.push(vec);
    }
    return result;
  }
}

/**
 * Builds an embedding provider from `LOREDESK_EMBEDDING_*` environment variables.
 * Off by default: returns `undefined` unless `LOREDESK_EMBEDDING_API_KEY` is set
 * or BOTH `LOREDESK_EMBEDDING_BASE_URL` and `LOREDESK_EMBEDDING_MODEL` are set.
 */
export function createEmbeddingProviderFromEnv(
  env: Record<string, string | undefined> = process.env,
): EmbeddingProvider | undefined {
  const apiKey = env.LOREDESK_EMBEDDING_API_KEY?.trim() || undefined;
  const baseUrl = env.LOREDESK_EMBEDDING_BASE_URL?.trim() || undefined;
  const model = env.LOREDESK_EMBEDDING_MODEL?.trim() || undefined;

  if (apiKey === undefined && (baseUrl === undefined || model === undefined)) {
    return undefined;
  }

  const dimensions = parseEnvPositiveInt(
    "LOREDESK_EMBEDDING_DIMENSIONS",
    env.LOREDESK_EMBEDDING_DIMENSIONS,
  );
  const timeoutMs = parseEnvPositiveInt(
    "LOREDESK_EMBEDDING_TIMEOUT_MS",
    env.LOREDESK_EMBEDDING_TIMEOUT_MS,
  );

  const options: OpenAiCompatibleEmbeddingProviderOptions = {};
  if (apiKey !== undefined) options.apiKey = apiKey;
  if (model !== undefined) options.model = model;
  if (baseUrl !== undefined) options.baseUrl = baseUrl;
  if (dimensions !== undefined) options.dimensions = dimensions;
  if (timeoutMs !== undefined) options.timeoutMs = timeoutMs;
  return new OpenAiCompatibleEmbeddingProvider(options);
}
