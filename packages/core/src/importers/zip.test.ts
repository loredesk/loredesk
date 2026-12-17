import { describe, expect, it } from "vitest";
import { errorCode } from "../testing.js";
import { decodeUtf8 } from "./common.js";
import { readZipWithOneNestedLevel } from "./source.js";
import { buildTestZip } from "./test-zip.js";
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
});
