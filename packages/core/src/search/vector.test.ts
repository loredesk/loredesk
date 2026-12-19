import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import {
  computeEmbeddingContentHash,
  cosineSimilarity,
  decodeFloat32Embedding,
  encodeFloat32Embedding,
  formatConceptEmbeddingText,
} from "./vector.js";

describe("vector math and content hashing", () => {
  describe("encodeFloat32Embedding / decodeFloat32Embedding", () => {
    it("round-trips number[] and Float32Array values in explicit little-endian float32", () => {
      const values = [0, 1, -1, 0.25, -3.5, 1.2345678, -0.000123];
      const encoded = encodeFloat32Embedding(values);
      expect(encoded).toBeInstanceOf(Uint8Array);
      expect(encoded.byteLength).toBe(values.length * 4);

      const decoded = decodeFloat32Embedding(encoded, values.length);
      expect(decoded).toBeInstanceOf(Float32Array);
      expect(decoded.length).toBe(values.length);
      for (let i = 0; i < values.length; i += 1) {
        expect(decoded[i]).toBeCloseTo(Math.fround(values[i] ?? 0), 6);
      }

      // Check explicit little-endian byte order for 1.0 (0x3f800000 -> [0x00, 0x00, 0x80, 0x3f]).
      const oneBytes = encodeFloat32Embedding(new Float32Array([1.0]));
      expect([...oneBytes]).toEqual([0x00, 0x00, 0x80, 0x3f]);
    });

    it("safely decodes Uint8Array/Buffer slices with non-zero byteOffset", () => {
      const raw = encodeFloat32Embedding([0.5, -2.25, 4.75]);
      // Prefix with 3 arbitrary bytes (unaligned byteOffset!) and suffix with 5 bytes.
      const backing = Buffer.concat([
        Buffer.from([0xaa, 0xbb, 0xcc]),
        raw,
        Buffer.from([1, 2, 3, 4, 5]),
      ]);
      const sliced = backing.subarray(3, 3 + raw.byteLength);
      expect(sliced.byteOffset).toBeGreaterThan(0);
      expect(sliced.byteOffset % 4).toBe(3);

      const decoded = decodeFloat32Embedding(sliced, 3);
      expect([...decoded]).toEqual([0.5, -2.25, 4.75]);
    });

    it("rejects empty arrays and non-finite values on encode", () => {
      expect(() => encodeFloat32Embedding([])).toThrow(RangeError);
      expect(() => encodeFloat32Embedding(new Float32Array([]))).toThrow(RangeError);
      expect(() => encodeFloat32Embedding([1, Number.NaN, 2])).toThrow(RangeError);
      expect(() => encodeFloat32Embedding([1, Number.POSITIVE_INFINITY])).toThrow(RangeError);
      expect(() => encodeFloat32Embedding([Number.NEGATIVE_INFINITY])).toThrow(RangeError);
      expect(() => encodeFloat32Embedding([1e300])).toThrow(RangeError);
    });

    it("rejects empty, misaligned, or dimension-mismatched buffers on decode", () => {
      expect(() => decodeFloat32Embedding(new Uint8Array(0))).toThrow(RangeError);
      expect(() => decodeFloat32Embedding(new Uint8Array(3))).toThrow(RangeError);
      expect(() => decodeFloat32Embedding(new Uint8Array(5))).toThrow(RangeError);

      const encoded = encodeFloat32Embedding([1, 2, 3]);
      expect(() => decodeFloat32Embedding(encoded, 2)).toThrow(RangeError);
      expect(() => decodeFloat32Embedding(encoded, 4)).toThrow(RangeError);
      expect(() => decodeFloat32Embedding(encoded, 0)).toThrow(RangeError);
    });
  });

  describe("cosineSimilarity", () => {
    it("computes expected similarities for identical, orthogonal, opposite, and scaled vectors", () => {
      expect(cosineSimilarity([1, 2, 3], [1, 2, 3])).toBeCloseTo(1, 6);
      expect(
        cosineSimilarity(new Float32Array([1, 2, 3]), new Float32Array([2, 4, 6])),
      ).toBeCloseTo(1, 6);
      expect(cosineSimilarity([1, 0, 0], [0, 1, 0])).toBeCloseTo(0, 6);
      expect(cosineSimilarity([1, -2, 3], [-1, 2, -3])).toBeCloseTo(-1, 6);
      expect(cosineSimilarity([1, 1], [1, 0])).toBeCloseTo(Math.SQRT1_2, 6);
    });

    it("returns 0 for empty, mismatched, zero-norm, or non-finite vectors", () => {
      expect(cosineSimilarity([], [])).toBe(0);
      expect(cosineSimilarity([1, 2], [1, 2, 3])).toBe(0);
      expect(cosineSimilarity([0, 0, 0], [1, 2, 3])).toBe(0);
      expect(cosineSimilarity([1, 2, 3], [0, 0, 0])).toBe(0);
      expect(cosineSimilarity([Number.NaN, 1], [1, 1])).toBe(0);
      expect(cosineSimilarity([1, 1], [Number.POSITIVE_INFINITY, 1])).toBe(0);
    });

    it("clamps floating-point overshoot strictly into [-1, 1]", () => {
      const a = [Math.SQRT1_2, Math.SQRT1_2];
      const sim = cosineSimilarity(a, a);
      expect(sim).toBeLessThanOrEqual(1);
      expect(sim).toBeGreaterThanOrEqual(-1);
    });
  });

  describe("formatConceptEmbeddingText / computeEmbeddingContentHash", () => {
    it("is deterministic and normalizes tag order and duplicates", () => {
      const a = {
        id: "company/pricing",
        title: "Pricing Policy",
        description: "Enterprise tiers",
        tags: ["sales", "billing", "sales"],
        body: "Discounts are capped at 15%.",
      };
      const b = {
        id: "company/pricing",
        title: "Pricing Policy",
        description: "Enterprise tiers",
        tags: ["billing", "sales"],
        body: "Discounts are capped at 15%.",
      };

      expect(formatConceptEmbeddingText(a)).toBe(formatConceptEmbeddingText(b));
      expect(computeEmbeddingContentHash(a)).toBe(computeEmbeddingContentHash(b));
      expect(computeEmbeddingContentHash(a)).toMatch(/^[0-9a-f]{64}$/);
    });

    it("changes hash when title, description, tags, or body change", () => {
      const base = {
        id: "company/pricing",
        title: "Pricing",
        description: "How we price",
        tags: ["sales"],
        body: "Base body",
      };
      const baseHash = computeEmbeddingContentHash(base);

      expect(computeEmbeddingContentHash({ ...base, title: "Updated Pricing" })).not.toBe(baseHash);
      expect(computeEmbeddingContentHash({ ...base, description: "New desc" })).not.toBe(baseHash);
      expect(computeEmbeddingContentHash({ ...base, tags: ["sales", "vip"] })).not.toBe(baseHash);
      expect(computeEmbeddingContentHash({ ...base, body: "Changed body" })).not.toBe(baseHash);
      expect(computeEmbeddingContentHash({ ...base, id: "company/other" })).not.toBe(baseHash);
    });
  });
});
