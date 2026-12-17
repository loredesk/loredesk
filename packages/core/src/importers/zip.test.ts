import { Buffer } from "node:buffer";
import { crc32, deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { errorCode } from "../testing.js";
import { decodeUtf8 } from "./common.js";
import { readZipWithOneNestedLevel } from "./source.js";
import { buildTestZip, type TestZipEntry } from "./test-zip.js";
import { readZipBytes } from "./zip.js";

describe("ZIP reader", () => {
  it("reads stored and deflated entries, handles EOCD comments, and ignores directories/hidden entries", () => {
    const zip = buildTestZip(
      [
        { name: "docs/", data: "", method: 0, externalAttrs: 0o040755 << 16 },
        { name: "docs/hello.md", data: "\uFEFF# Hello\n", method: 8 },
        { name: "plain.md", data: "Stored content", method: 0 },
        { name: ".obsidian/workspace.json", data: "{}", method: 8 },
        { name: "__MACOSX/._plain.md", data: "junk", method: 0 },
      ],
      "Loredesk test archive comment",
    );

    const res = readZipBytes(zip);
    expect(res.skipped).toEqual([]);
    expect(res.files.map((f) => f.path)).toEqual(["docs/hello.md", "plain.md"]);
    expect(decodeUtf8(res.files[0]?.bytes ?? new Uint8Array())).toBe("# Hello\n");
    expect(decodeUtf8(res.files[1]?.bytes ?? new Uint8Array())).toBe("Stored content");
  });

  it("blocks zip-slip, absolute paths, Windows drives, NUL bytes, and symlink entries", () => {
    const zip = buildTestZip([
      { name: "../evil.md", data: "escaped" },
      { name: "sub/../../evil2.md", data: "escaped" },
      { name: "/abs.md", data: "absolute" },
      { name: "C:\\win.md", data: "windows backslash" },
      { name: "D:/win2.md", data: "windows slash" },
      { name: "bad\0name.md", data: "nul byte" },
      { name: "link.md", data: "/etc/passwd", externalAttrs: 0o120777 << 16 },
      { name: "safe.md", data: "ok" },
    ]);

    const res = readZipBytes(zip);
    expect(res.files.map((f) => f.path)).toEqual(["safe.md"]);
    expect(res.skipped).toHaveLength(7);
    for (const item of res.skipped) {
      expect(item.reason).toContain("unsafe path");
    }
  });

  it("skips encrypted entries and unsupported compression methods", () => {
    const zip = buildTestZip([
      { name: "secret.md", data: "encrypted", flags: 0x0001 },
      { name: "bzip.md", data: "compressed", method: 12 },
      { name: "ok.md", data: "readable" },
    ]);

    const res = readZipBytes(zip);
    expect(res.files.map((f) => f.path)).toEqual(["ok.md"]);
    expect(res.skipped).toEqual([
      { path: "secret.md", reason: "encrypted entry is not supported" },
      { path: "bzip.md", reason: "unsupported compression method (12)" },
    ]);
  });

  it("stops declared oversized entries and deflate zip bombs", () => {
    const bombPayload = "A".repeat(100_000);
    const zip = buildTestZip([
      { name: "huge-declared.md", data: "small", overrideUncompressedSize: 50_000 },
      // Lies about uncompressed size (claims 100 bytes) while inflating to 100,000 bytes.
      { name: "real-bomb.md", data: bombPayload, method: 8, overrideUncompressedSize: 100 },
      { name: "tiny.md", data: "ok", method: 8 },
    ]);

    const res = readZipBytes(zip, { maxFileBytes: 4096, maxTotalBytes: 8192 });
    expect(res.files.map((f) => f.path)).toEqual(["tiny.md"]);
    expect(res.skipped.map((s) => s.path)).toEqual(["huge-declared.md", "real-bomb.md"]);
    expect(res.skipped[1]?.reason).toContain("zip bomb");
  });

  it("enforces file count limit", () => {
    const zip = buildTestZip([
      { name: "a.md", data: "1" },
      { name: "b.md", data: "2" },
      { name: "c.md", data: "3" },
    ]);
    const res = readZipBytes(zip, { maxFiles: 2 });
    expect(res.files).toHaveLength(2);
    expect(res.skipped).toHaveLength(1);
    expect(res.skipped[0]?.reason).toContain("file count limit");
  });

  it("unpacks exactly one level of nested Notion Part zips (no deeper recursion)", () => {
    const deepZip = buildTestZip([{ name: "deep.md", data: "should stay raw" }]);
    const part1 = buildTestZip([
      { name: "Home 0123456789abcdef0123456789abcdef.md", data: "# Home" },
      { name: "nested-again.zip", data: deepZip, method: 0 },
    ]);
    const part2 = buildTestZip([
      { name: "Notes 11111111111111111111111111111111.md", data: "# Notes" },
      { name: "../slip.md", data: "bad" },
    ]);
    const outer = buildTestZip([
      { name: "Export-abc-Part-1.zip", data: part1, method: 0 },
      { name: "Export-abc-Part-2.zip", data: part2, method: 0 },
    ]);

    const res = readZipWithOneNestedLevel(outer, "Export-abc");
    expect(res.files.map((f) => f.path)).toEqual([
      "Home 0123456789abcdef0123456789abcdef.md",
      "Notes 11111111111111111111111111111111.md",
      "nested-again.zip",
    ]);
    expect(res.skipped).toEqual([{ path: "../slip.md", reason: "unsafe path" }]);
  });

  it("rejects non-zip and corrupt files with INVALID_INPUT", async () => {
    const notZip = new TextEncoder().encode("not a zip archive at all");
    expect(await errorCode(async () => readZipBytes(notZip))).toBe("INVALID_INPUT");

    const badCrc = buildTestZip([{ name: "a.md", data: "hello", overrideCrc: 0xdeadbeef }]);
    expect(await errorCode(async () => readZipBytes(badCrc))).toBe("INVALID_INPUT");
  });

  it("deduplicates normalized ZIP paths (dup.md, ./dup.md, a//dup.md, a\\dup.md) keeping the first copy", () => {
    const zip = buildTestZip([
      { name: "dup.md", data: "first root copy" },
      { name: "./dup.md", data: "second root copy" },
      { name: "a/dup.md", data: "first nested copy" },
      { name: "a//dup.md", data: "double slash copy" },
      { name: "a\\dup.md", data: "backslash copy" },
      { name: "unique.md", data: "unique" },
    ]);

    const res = readZipBytes(zip);
    expect(res.files.map((f) => f.path)).toEqual(["a/dup.md", "dup.md", "unique.md"]);
    const byPath = new Map(res.files.map((f) => [f.path, decodeUtf8(f.bytes)]));
    expect(byPath.get("dup.md")).toBe("first root copy");
    expect(byPath.get("a/dup.md")).toBe("first nested copy");
    expect(res.skipped).toEqual([
      { path: "dup.md", reason: 'duplicate path "./dup.md" (same as "dup.md")' },
      { path: "a/dup.md", reason: 'duplicate path "a//dup.md" (same as "a/dup.md")' },
      { path: "a/dup.md", reason: 'duplicate path "a\\dup.md" (same as "a/dup.md")' },
    ]);
  });

  it("deduplicates normalized paths across nested multi-part Notion ZIPs", () => {
    const part1 = buildTestZip([{ name: "Note.md", data: "part 1 copy" }]);
    const part2 = buildTestZip([{ name: "./Note.md", data: "part 2 duplicate" }]);
    const outer = buildTestZip([
      { name: "Export-Part-1.zip", data: part1, method: 0 },
      { name: "Export-Part-2.zip", data: part2, method: 0 },
    ]);

    const res = readZipWithOneNestedLevel(outer, "Export");
    expect(res.files.map((f) => f.path)).toEqual(["Note.md"]);
    expect(decodeUtf8(res.files[0]?.bytes ?? new Uint8Array())).toBe("part 1 copy");
    expect(res.skipped).toEqual([
      { path: "Note.md", reason: 'duplicate path "./Note.md" (same as "Note.md")' },
    ]);
  });

  it("charges aborted/skipped bomb inflations against the global budget and stops inflating once exhausted (B4a)", () => {
    const bombData = Buffer.alloc(64 * 1024, 0x41);
    const bombComp = deflateRawSync(bombData);
    const bombCrc = crc32(bombData) >>> 0;

    // Bomb 1 declares 2048 bytes (aborts and charges 2049); Bomb 2 declares 2047 bytes (aborts and
    // exhausts the remaining 2047 bytes of the 4096-byte budget); Bomb 3 & after.md must be skipped
    // without inflating once the budget is exhausted.
    const zip = buildTestZip([
      {
        name: "bomb1.md",
        data: "",
        compressedData: bombComp,
        overrideCrc: bombCrc,
        overrideUncompressedSize: 2048,
      },
      {
        name: "bomb2.md",
        data: "",
        compressedData: bombComp,
        overrideCrc: bombCrc,
        overrideUncompressedSize: 2047,
      },
      {
        name: "bomb3.md",
        data: "",
        compressedData: bombComp,
        overrideCrc: bombCrc,
        overrideUncompressedSize: 10,
      },
      { name: "after.md", data: "hi", method: 8 },
    ]);

    const res = readZipBytes(zip, { maxFileBytes: 2048, maxTotalBytes: 4096 });
    expect(res.files).toEqual([]);
    expect(res.totalBytes).toBe(4096);
    expect(res.skipped).toHaveLength(4);
    expect(res.skipped[0]?.reason).toContain("zip bomb");
    expect(res.skipped[1]?.reason).toContain("source exceeds max total size");
    expect(res.skipped[2]?.reason).toContain("source exceeds max total size");
    expect(res.skipped[3]?.reason).toContain("source exceeds max total size");
  });

  it("counts every processed central-directory entry (dirs, hidden, unsafe, skipped) against maxEntries (B4b)", () => {
    const entries: TestZipEntry[] = [
      { name: "dir/", data: "", method: 0, externalAttrs: 0o040755 << 16 },
      { name: ".hidden/a.md", data: "x", method: 0 },
      { name: "../slip.md", data: "x", method: 0 },
      { name: "ok1.md", data: "1", method: 0 },
      { name: "ok2.md", data: "2", method: 0 },
      { name: "ok3.md", data: "3", method: 0 },
      { name: "ok4.md", data: "4", method: 0 },
    ];
    const zip = buildTestZip(entries);

    // maxEntries = 5: processes dir/, .hidden/a.md, ../slip.md, ok1.md, ok2.md, then stops before ok3.md/ok4.md.
    const res = readZipBytes(zip, { maxFiles: 10, maxEntries: 5 });
    expect(res.files.map((f) => f.path)).toEqual(["ok1.md", "ok2.md"]);
    expect(res.skipped).toEqual([
      { path: "../slip.md", reason: "unsafe path" },
      {
        path: "<archive>",
        reason:
          "archive entry limit exceeded (max 5 processed entries; 2 remaining entries skipped)",
      },
    ]);
  });

  it("skips duplicate local-header offsets (including overlapping bomb entries) in linear time (B4c)", () => {
    const okData = Buffer.from("# ok\n");
    const okComp = deflateRawSync(okData);
    const bombData = Buffer.alloc(1024 * 1024); // 1 MiB zeros
    const bombComp = deflateRawSync(bombData);
    const bombCrc = crc32(bombData) >>> 0;
    const offBomb = 30 + Buffer.byteLength("ok.md") + okComp.byteLength;

    const entries: TestZipEntry[] = [
      { name: "ok.md", data: okData, compressedData: okComp },
      {
        name: "bomb0.md",
        data: "",
        compressedData: bombComp,
        overrideCrc: bombCrc,
        overrideUncompressedSize: 10,
      },
    ];
    for (let k = 1; k < 5_000; k++) {
      entries.push({
        name: `bomb${k}.md`,
        data: "",
        compressedData: bombComp,
        overrideCrc: bombCrc,
        overrideUncompressedSize: 10,
        overrideLocalHeaderOffset: offBomb,
      });
    }

    const zip = buildTestZip(entries);
    const t0 = performance.now();
    const res = readZipBytes(zip);
    expect(performance.now() - t0).toBeLessThan(10_000);
    expect(res.files.map((f) => f.path)).toEqual(["ok.md"]);
    expect(res.skipped).toHaveLength(5_000);
    expect(res.skipped[0]).toEqual({
      path: "bomb0.md",
      reason: "declared size mismatch (exceeds declared uncompressed size, possible zip bomb)",
    });
    expect(res.skipped[1]).toEqual({
      path: "bomb1.md",
      reason: 'duplicate local header offset (same as "bomb0.md")',
    });
    expect(res.skipped[4_999]).toEqual({
      path: "bomb4999.md",
      reason: 'duplicate local header offset (same as "bomb0.md")',
    });
  });

  it("enforces declared uncompressedSize for deflated and stored entries while keeping CRC checks (B4d)", async () => {
    const zip = buildTestZip([
      // Under-declared deflate (actual > declared)
      {
        name: "under-deflate.md",
        data: "x".repeat(5_000),
        method: 8,
        overrideUncompressedSize: 10,
      },
      // Over-declared deflate (actual < declared)
      { name: "over-deflate.md", data: "short", method: 8, overrideUncompressedSize: 500 },
      // Declared size mismatch on stored entry
      { name: "bad-stored.md", data: "hello", method: 0, overrideUncompressedSize: 99 },
      // Legitimately empty deflated file (0 bytes declared, 0 actual)
      { name: "empty.md", data: "", method: 8 },
      // Valid file
      { name: "good.md", data: "valid", method: 8 },
    ]);

    const res = readZipBytes(zip);
    expect(res.files.map((f) => f.path)).toEqual(["empty.md", "good.md"]);
    expect(res.skipped).toEqual([
      {
        path: "under-deflate.md",
        reason: "declared size mismatch (exceeds declared uncompressed size, possible zip bomb)",
      },
      {
        path: "over-deflate.md",
        reason: "declared size mismatch (expected 500 bytes, got 5)",
      },
      {
        path: "bad-stored.md",
        reason: "declared size mismatch (expected 99 bytes, got 5)",
      },
    ]);

    // CRC check still rejects matching-size corrupted data.
    const badCrc = buildTestZip([{ name: "corrupt.md", data: "hello", overrideCrc: 0x12345678 }]);
    expect(await errorCode(async () => readZipBytes(badCrc))).toBe("INVALID_INPUT");
  });

  it("shares ONE cumulative budget (files, bytes, processed entries) across outer and nested Notion part zips (B4e)", () => {
    const part1 = buildTestZip([
      { name: "a.md", data: "A".repeat(200), method: 0 },
      { name: "b.md", data: "B".repeat(200), method: 0 },
    ]);
    const part2 = buildTestZip([{ name: "c.md", data: "C".repeat(200), method: 0 }]);
    const outer = buildTestZip([
      { name: "Export-Part-1.zip", data: part1, method: 0 },
      { name: "Export-Part-2.zip", data: part2, method: 0 },
    ]);

    // 1. Shared totalBytes: outer consumes part1.byteLength + part2.byteLength, so total budget
    // of outerBytes + 250 allows only a.md (200 bytes) and skips b.md & c.md.
    const outerBytes = part1.byteLength + part2.byteLength;
    const byteRes = readZipWithOneNestedLevel(outer, "Export", {
      maxTotalBytes: outerBytes + 250,
    });
    expect(byteRes.files.map((f) => f.path)).toEqual(["a.md"]);
    expect(byteRes.skipped.map((s) => s.path)).toEqual(["b.md", "c.md"]);
    for (const s of byteRes.skipped) {
      expect(s.reason).toContain("source exceeds max total size");
    }

    // 2. Shared fileCount: outer uses 2 files (Part-1 & Part-2), so maxFiles: 3 allows only 1 inner file.
    const fileRes = readZipWithOneNestedLevel(outer, "Export", { maxFiles: 3 });
    expect(fileRes.files.map((f) => f.path)).toEqual(["a.md"]);
    expect(fileRes.skipped.map((s) => s.path)).toEqual(["b.md", "c.md"]);
    for (const s of fileRes.skipped) {
      expect(s.reason).toContain("file count limit exceeded");
    }

    // 3. Shared processedEntries: outer processes 2 entries, so maxEntries: 3 allows only 1 inner entry.
    const entryRes = readZipWithOneNestedLevel(outer, "Export", { maxFiles: 10, maxEntries: 3 });
    expect(entryRes.files.map((f) => f.path)).toEqual(["a.md"]);
    expect(entryRes.skipped.some((s) => s.reason.includes("archive entry limit exceeded"))).toBe(
      true,
    );
  });
});
