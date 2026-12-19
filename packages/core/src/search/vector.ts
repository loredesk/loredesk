import { createHash } from "node:crypto";

export interface EmbeddingConceptInput {
  id: string;
  title?: string | null;
  description?: string | null;
  tags?: readonly string[];
  body: string;
}

/**
 * Encodes a vector of finite numbers as little-endian IEEE 754 float32 bytes.
 * Rejects empty vectors and non-finite (or float32-overflowing) values.
 */
export function encodeFloat32Embedding(values: readonly number[] | Float32Array): Uint8Array {
  if (values.length === 0) {
    throw new RangeError("Embedding vector must not be empty");
  }
  const bytes = new Uint8Array(values.length * 4);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i];
    if (value === undefined || !Number.isFinite(value) || !Number.isFinite(Math.fround(value))) {
      throw new RangeError(
        `Embedding value at index ${i} must be a finite float32 number, got ${String(value)}`,
      );
    }
    view.setFloat32(i * 4, value, true);
  }
  return bytes;
}

/**
 * Decodes little-endian IEEE 754 float32 bytes into a Float32Array.
 * Safe for Uint8Array/Buffer views with a non-zero byteOffset.
 */
export function decodeFloat32Embedding(
  bytes: Uint8Array,
  expectedDimensions?: number,
): Float32Array {
  if (bytes.byteLength === 0 || bytes.byteLength % 4 !== 0) {
    throw new RangeError(
      `Invalid float32 embedding byte length: ${bytes.byteLength} (must be a positive multiple of 4)`,
    );
  }
  const dimensions = bytes.byteLength / 4;
  if (
    expectedDimensions !== undefined &&
    (!Number.isInteger(expectedDimensions) ||
      expectedDimensions <= 0 ||
      dimensions !== expectedDimensions)
  ) {
    throw new RangeError(
      `Embedding dimension mismatch: expected ${expectedDimensions}, got ${dimensions}`,
    );
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Float32Array(dimensions);
  for (let i = 0; i < dimensions; i += 1) {
    out[i] = view.getFloat32(i * 4, true);
  }
  return out;
}

/**
 * Computes cosine similarity between two vectors, clamped to [-1, 1].
 * Returns 0 for empty, mismatched, zero-norm, or non-finite inputs.
 */
export function cosineSimilarity(
  a: Float32Array | readonly number[],
  b: Float32Array | readonly number[],
): number {
  if (a.length === 0 || a.length !== b.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const va = a[i] ?? Number.NaN;
    const vb = b[i] ?? Number.NaN;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  if (!Number.isFinite(dot) || !Number.isFinite(normA) || !Number.isFinite(normB)) {
    return 0;
  }
  if (normA <= 0 || normB <= 0) {
    return 0;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (!Number.isFinite(denom) || denom <= 0) {
    return 0;
  }
  const sim = dot / denom;
  if (!Number.isFinite(sim)) {
    return 0;
  }
  if (sim > 1) return 1;
  if (sim < -1) return -1;
  return sim;
}

/**
 * Formats a concept into a deterministic plain-text representation for embedding
 * and SHA-256 content-hash deduplication.
 */
export function formatConceptEmbeddingText(concept: EmbeddingConceptInput): string {
  const lines: string[] = [`id: ${concept.id}`];
  if (concept.title !== undefined && concept.title !== null && concept.title !== "") {
    lines.push(`title: ${concept.title}`);
  }
  if (
    concept.description !== undefined &&
    concept.description !== null &&
    concept.description !== ""
  ) {
    lines.push(`description: ${concept.description}`);
  }
  if (concept.tags !== undefined && concept.tags.length > 0) {
    // Code-unit sort guarantees locale-independent determinism across environments.
    const uniqueSorted = [...new Set(concept.tags)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    lines.push(`tags: ${uniqueSorted.join(", ")}`);
  }
  if (concept.body !== "") {
    lines.push("", concept.body);
  }
  return lines.join("\n");
}

/** Computes a deterministic SHA-256 hex digest of a concept's embedding text. */
export function computeEmbeddingContentHash(concept: EmbeddingConceptInput): string {
  return createHash("sha256").update(formatConceptEmbeddingText(concept), "utf8").digest("hex");
}
