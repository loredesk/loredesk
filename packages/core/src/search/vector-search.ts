import { type Clock, systemClock } from "../clock.js";
import type { ConceptStatus } from "../frontmatter.js";
import type { SqlValue, Storage } from "../storage/types.js";
import {
  deleteConceptEmbedding,
  type EmbeddingProvider,
  toEmbeddingBytes,
  upsertConceptEmbedding,
} from "./embeddings.js";
import { filterSql, type RetrievalRequest, type Retriever } from "./search-service.js";
import {
  computeEmbeddingContentHash,
  cosineSimilarity,
  decodeFloat32Embedding,
  type EmbeddingConceptInput,
  encodeFloat32Embedding,
  formatConceptEmbeddingText,
} from "./vector.js";

const DEFAULT_REINDEX_BATCH_SIZE = 32;

export interface VectorEmbeddingServiceOptions {
  storage: Storage;
  clock?: Clock;
  provider?: EmbeddingProvider;
  autoSync?: boolean;
  minSimilarity?: number;
  onError?: (error: unknown, conceptId: string) => void;
}

export interface ReindexEmbeddingsOptions {
  limit?: number;
  force?: boolean;
  batchSize?: number;
  signal?: AbortSignal;
}

export interface ReindexEmbeddingsResult {
  enabled: boolean;
  model?: string;
  processed: number;
  embedded: number;
  skipped: number;
  deleted: number;
  failed: number;
}

interface ConceptForEmbeddingRow {
  id: string;
  title: string | null;
  description: string | null;
  tags: string;
  body: string;
  status: ConceptStatus;
}

interface ExistingHashRow {
  concept_id: string;
  content_hash: string;
  model: string;
  dimensions: number;
}

interface VectorCandidateRow {
  concept_id: string;
  dimensions: number;
  embedding: unknown;
}

function rowToEmbeddingInput(row: ConceptForEmbeddingRow): EmbeddingConceptInput {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    tags: JSON.parse(row.tags) as string[],
    body: row.body,
  };
}

/**
 * Manages optional pure-TypeScript concept embeddings and provides a fail-open
 * cosine-similarity Retriever for SearchService's Reciprocal Rank Fusion.
 */
export class VectorEmbeddingService {
  readonly enabled: boolean;
  readonly model: string | undefined;
  readonly autoSync: boolean;

  readonly #storage: Storage;
  readonly #clock: Clock;
  readonly #provider: EmbeddingProvider | undefined;
  readonly #minSimilarity: number;
  readonly #onError: ((error: unknown, conceptId: string) => void) | undefined;

  #pendingQueue: string[] = [];
  #pendingSet = new Set<string>();
  #draining: Promise<void> | undefined;
  #closed = false;

  constructor(options: VectorEmbeddingServiceOptions) {
    this.#storage = options.storage;
    this.#clock = options.clock ?? systemClock;
    this.#provider = options.provider;
    this.enabled = options.provider !== undefined;
    this.model = options.provider?.model;
    this.autoSync = options.provider !== undefined ? (options.autoSync ?? true) : false;
    this.#minSimilarity = options.minSimilarity ?? 0;
    this.#onError = options.onError;
  }

  #reportError(error: unknown, conceptId: string): void {
    if (!this.#onError) return;
    try {
      this.#onError(error, conceptId);
    } catch {
      // Never allow an error callback to break callers or background sync.
    }
  }

  /**
   * Synchronizes the stored embedding for a single concept.
   * Skips calling the provider if the SHA-256 content hash and model already match.
   * Deletes the stored embedding if the concept is missing or archived.
   */
  async syncConcept(
    conceptId: string,
    options?: { force?: boolean; signal?: AbortSignal },
  ): Promise<"embedded" | "skipped" | "deleted" | "disabled"> {
    const provider = this.#provider;
    if (!provider) return "disabled";

    const row = await this.#storage.get<ConceptForEmbeddingRow>(
      "SELECT id, title, description, tags, body, status FROM concepts WHERE id = ?",
      [conceptId],
    );
    if (!row || row.status === "archived") {
      await deleteConceptEmbedding(this.#storage, conceptId);
      return "deleted";
    }

    const input = rowToEmbeddingInput(row);
    const contentHash = computeEmbeddingContentHash(input);

    if (!options?.force) {
      const existing = await this.#storage.get<ExistingHashRow>(
        "SELECT concept_id, content_hash, model, dimensions FROM concept_embeddings WHERE concept_id = ?",
        [conceptId],
      );
      if (
        existing &&
        existing.content_hash === contentHash &&
        existing.model === provider.model &&
        (provider.dimensions === undefined || existing.dimensions === provider.dimensions)
      ) {
        return "skipped";
      }
    }

    const vectors = await provider.embed(
      [formatConceptEmbeddingText(input)],
      options?.signal ? { signal: options.signal } : undefined,
    );
    const vec = vectors[0];
    if (vectors.length !== 1 || !vec) {
      throw new Error(
        `Embedding provider returned ${vectors.length} vector(s) for concept '${conceptId}'`,
      );
    }

    // Re-check live status after async network call so a concurrent delete/archive
    // does not trigger a foreign-key error or resurrect an archived concept's vector.
    const latest = await this.#storage.get<{ status: ConceptStatus }>(
      "SELECT status FROM concepts WHERE id = ?",
      [conceptId],
    );
    if (!latest || latest.status === "archived") {
      await deleteConceptEmbedding(this.#storage, conceptId);
      return "deleted";
    }

    await upsertConceptEmbedding(this.#storage, {
      conceptId: row.id,
      contentHash,
      model: provider.model,
      embedding: vec,
      updatedAt: this.#clock.now(),
    });
    return "embedded";
  }

  /**
   * Reindexes embeddings for non-archived concepts in batches, pruning archived
   * embeddings and skipping unchanged concepts unless `force` is set.
   */
  async reindex(options: ReindexEmbeddingsOptions = {}): Promise<ReindexEmbeddingsResult> {
    const provider = this.#provider;
    if (!provider) {
      return {
        enabled: false,
        processed: 0,
        embedded: 0,
        skipped: 0,
        deleted: 0,
        failed: 0,
      };
    }

    const batchSize = options.batchSize ?? DEFAULT_REINDEX_BATCH_SIZE;
    if (!Number.isSafeInteger(batchSize) || batchSize <= 0) {
      throw new RangeError(`batchSize must be a positive integer, got ${String(batchSize)}`);
    }
    if (
      options.limit !== undefined &&
      (!Number.isSafeInteger(options.limit) || options.limit <= 0)
    ) {
      throw new RangeError(`limit must be a positive integer, got ${String(options.limit)}`);
    }

    const deletedRes = await this.#storage.run(
      "DELETE FROM concept_embeddings WHERE concept_id IN (SELECT id FROM concepts WHERE status = 'archived')",
    );
    const deleted = deletedRes.changes;

    const conceptSql =
      options.limit !== undefined
        ? `SELECT id, title, description, tags, body, status
           FROM concepts
           WHERE status IN ('published', 'draft')
           ORDER BY id ASC
           LIMIT ?`
        : `SELECT id, title, description, tags, body, status
           FROM concepts
           WHERE status IN ('published', 'draft')
           ORDER BY id ASC`;
    const concepts = await this.#storage.all<ConceptForEmbeddingRow>(
      conceptSql,
      options.limit !== undefined ? [options.limit] : [],
    );

    const existingRows = await this.#storage.all<ExistingHashRow>(
      "SELECT concept_id, content_hash, model, dimensions FROM concept_embeddings",
    );
    const existingById = new Map(existingRows.map((r) => [r.concept_id, r]));

    let skipped = 0;
    let embedded = 0;
    let failed = 0;
    const toEmbed: { id: string; contentHash: string; text: string }[] = [];

    for (const row of concepts) {
      const input = rowToEmbeddingInput(row);
      const contentHash = computeEmbeddingContentHash(input);
      const existing = existingById.get(row.id);
      if (
        !options.force &&
        existing &&
        existing.content_hash === contentHash &&
        existing.model === provider.model &&
        (provider.dimensions === undefined || existing.dimensions === provider.dimensions)
      ) {
        skipped += 1;
        continue;
      }
      toEmbed.push({
        id: row.id,
        contentHash,
        text: formatConceptEmbeddingText(input),
      });
    }

    for (let offset = 0; offset < toEmbed.length; offset += batchSize) {
      const batch = toEmbed.slice(offset, offset + batchSize);
      try {
        const vectors = await provider.embed(
          batch.map((item) => item.text),
          options.signal ? { signal: options.signal } : undefined,
        );
        if (vectors.length !== batch.length) {
          throw new Error(
            `Embedding provider returned ${vectors.length} vector(s) for batch of ${batch.length}`,
          );
        }
        const updatedAt = this.#clock.now();
        for (let i = 0; i < batch.length; i += 1) {
          const item = batch[i];
          const vec = vectors[i];
          if (!item || !vec) continue;
          try {
            await upsertConceptEmbedding(this.#storage, {
              conceptId: item.id,
              contentHash: item.contentHash,
              model: provider.model,
              embedding: vec,
              updatedAt,
            });
            embedded += 1;
          } catch (error) {
            failed += 1;
            this.#reportError(error, item.id);
          }
        }
      } catch (error) {
        failed += batch.length;
        for (const item of batch) {
          this.#reportError(error, item.id);
        }
      }
    }

    return {
      enabled: true,
      model: provider.model,
      processed: concepts.length,
      embedded,
      skipped,
      deleted,
      failed,
    };
  }

  /**
   * Queues concept ids for non-blocking background embedding synchronization.
   * Deduplicates pending ids and swallows errors (forwarding them to `onError`).
   */
  enqueue(conceptIds: readonly string[]): void {
    if (!this.enabled || !this.autoSync || this.#closed || conceptIds.length === 0) {
      return;
    }
    for (const id of conceptIds) {
      if (!this.#pendingSet.has(id)) {
        this.#pendingSet.add(id);
        this.#pendingQueue.push(id);
      }
    }
    if (!this.#draining && this.#pendingQueue.length > 0) {
      const run = this.#drain().finally(() => {
        if (this.#draining === run) {
          this.#draining = undefined;
        }
      });
      this.#draining = run;
    }
  }

  async #drain(): Promise<void> {
    while (!this.#closed && this.#pendingQueue.length > 0) {
      const conceptId = this.#pendingQueue.shift();
      if (conceptId === undefined) break;
      this.#pendingSet.delete(conceptId);
      try {
        await this.syncConcept(conceptId);
      } catch (error) {
        this.#reportError(error, conceptId);
      }
    }
  }

  /** Awaits all currently queued background embedding work to finish. */
  async flush(): Promise<void> {
    while (this.#draining) {
      await this.#draining;
    }
  }

  /** Stops new background work from starting and awaits any in-flight sync cleanly. */
  async close(): Promise<void> {
    this.#closed = true;
    this.#pendingQueue.length = 0;
    this.#pendingSet.clear();
    if (this.#draining) {
      await this.#draining;
    }
  }

  /**
   * Creates a fail-open cosine-similarity Retriever for SearchService's RRF fusion.
   * Applies identical SQL filters and ACL visibility checks before scoring or calling the provider.
   */
  createRetriever(): Retriever {
    return {
      name: "vector",
      retrieve: async (request: RetrievalRequest): Promise<string[]> => {
        const provider = this.#provider;
        if (!provider) return [];

        const where = filterSql(this.#storage.dialect, request.filters);
        const aclClause = request.aclSql ? ` AND (${request.aclSql.sql})` : "";
        const dimClause = provider.dimensions !== undefined ? " AND e.dimensions = ?" : "";
        const params: SqlValue[] = [
          ...where.params,
          ...(request.aclSql ? request.aclSql.params : []),
          provider.model,
          ...(provider.dimensions !== undefined ? [provider.dimensions] : []),
        ];

        const rows = await this.#storage.all<VectorCandidateRow>(
          `SELECT e.concept_id, e.dimensions, e.embedding
           FROM concept_embeddings e
           JOIN concepts c ON c.id = e.concept_id
           WHERE ${where.sql}${aclClause} AND e.model = ?${dimClause}`,
          params,
        );

        const eligible = request.isVisible
          ? rows.filter((row) => request.isVisible?.(row.concept_id) ?? true)
          : rows;
        if (eligible.length === 0) return [];

        let queryVec: Float32Array;
        try {
          const vectors = await provider.embed([request.query]);
          const raw = vectors[0];
          if (!raw || raw.length === 0) return [];
          const encoded = encodeFloat32Embedding(raw);
          queryVec = decodeFloat32Embedding(encoded, raw.length);
          if (provider.dimensions !== undefined && queryVec.length !== provider.dimensions) {
            return [];
          }
        } catch (error) {
          this.#reportError(error, "__query__");
          return [];
        }

        const scored: { id: string; similarity: number }[] = [];
        for (const row of eligible) {
          if (row.dimensions !== queryVec.length) continue;
          try {
            const candidateVec = decodeFloat32Embedding(
              toEmbeddingBytes(row.embedding),
              row.dimensions,
            );
            const similarity = cosineSimilarity(queryVec, candidateVec);
            if (similarity > this.#minSimilarity) {
              scored.push({ id: row.concept_id, similarity });
            }
          } catch {
            // Skip malformed stored vectors instead of failing search.
          }
        }

        scored.sort((a, b) => b.similarity - a.similarity || a.id.localeCompare(b.id));
        return scored.slice(0, request.limit).map((item) => item.id);
      },
    };
  }
}
