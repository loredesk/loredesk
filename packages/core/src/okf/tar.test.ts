import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { LoredeskError } from "../errors.js";
import { createTarGz, extractTarGz } from "./tar.js";

const BLOCK_SIZE = 512;

function buildRawTarHeader(options: {
  name: string;
  prefix?: string;
  size?: number;
  typeflag?: string;
  corruptChecksum?: boolean;
  embedNulInName?: string;
}): Uint8Array {
  const header = new Uint8Array(BLOCK_SIZE);
  if (options.embedNulInName !== undefined) {
    const raw = Buffer.from(options.embedNulInName, "utf8");
    header.set(raw.subarray(0, Math.min(raw.length, 100)), 0);
  } else {
    const nameBytes = Buffer.from(options.name, "utf8");
    header.set(nameBytes.subarray(0, Math.min(nameBytes.length, 100)), 0);
  }
  const writeOct = (off: number, len: number, val: number) => {
    const s = Math.max(0, val)
      .toString(8)
      .padStart(len - 1, "0");
    header.set(Buffer.from(s, "ascii"), off);
    header[off + len - 1] = 0;
  };
  writeOct(100, 8, 0o644);
  writeOct(108, 8, 0);
  writeOct(116, 8, 0);
  writeOct(124, 12, options.size ?? 0);
  writeOct(136, 12, 1_700_000_000);
  header.fill(0x20, 148, 156);
  const tf = options.typeflag ?? "0";
  header[156] = tf === "\0" ? 0 : tf.charCodeAt(0);
  header.set(Buffer.from("ustar\0", "ascii"), 257);
  header.set(Buffer.from("00", "ascii"), 263);
  if (options.prefix) {
    const prefixBytes = Buffer.from(options.prefix, "utf8");
    header.set(prefixBytes.subarray(0, Math.min(prefixBytes.length, 155)), 345);
  }
  let sum = 0;
  for (let i = 0; i < BLOCK_SIZE; i++) sum += header[i] ?? 0;
  if (options.corruptChecksum) sum += 1;
  const sumStr = sum.toString(8).padStart(6, "0");
  header.set(Buffer.from(sumStr, "ascii"), 148);
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function packRawTarEntries(
  entries: {
    name: string;
    prefix?: string;
    content?: string | Uint8Array;
    typeflag?: string;
    corruptChecksum?: boolean;
    embedNulInName?: string;
  }[],
): Uint8Array {
  const chunks: Uint8Array[] = [];
  for (const entry of entries) {
    const data =
      entry.content === undefined
        ? new Uint8Array(0)
        : typeof entry.content === "string"
          ? Buffer.from(entry.content, "utf8")
          : entry.content;
    chunks.push(
      buildRawTarHeader({
        name: entry.name,
        ...(entry.prefix !== undefined ? { prefix: entry.prefix } : {}),
        size: data.byteLength,
        ...(entry.typeflag !== undefined ? { typeflag: entry.typeflag } : {}),
        ...(entry.corruptChecksum ? { corruptChecksum: true } : {}),
        ...(entry.embedNulInName !== undefined ? { embedNulInName: entry.embedNulInName } : {}),
      }),
    );
    if (data.byteLength > 0) {
      chunks.push(data);
      const rem = data.byteLength % BLOCK_SIZE;
      if (rem !== 0) chunks.push(new Uint8Array(BLOCK_SIZE - rem));
    }
  }
  chunks.push(new Uint8Array(BLOCK_SIZE * 2));
  return gzipSync(Buffer.concat(chunks));
}

function expectInvalidInput(fn: () => unknown, pattern?: RegExp): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(LoredeskError);
  expect((caught as LoredeskError).code).toBe("INVALID_INPUT");
  if (pattern) {
    expect((caught as LoredeskError).message).toMatch(pattern);
  }
}

describe("OKF tar.gz createTarGz & extractTarGz", () => {
  it("round-trips UTF-8 files, nested folders, empty files, and returns sorted paths", () => {
    const files = new Map<string, string>([
      ["zeta/note.md", "---\ntype: Note\n---\n\nZażółć gęślą jaźń 🚀\n"],
      ["alpha.md", "Hello world"],
      ["empty.md", ""],
      ["company/pricing.md", "Standard discount cap is 10%."],
    ]);

    const archive = createTarGz(files, "2026-12-16T10:00:00.000Z");
    const extracted = extractTarGz(archive);

    expect(extracted).toEqual([
      { path: "alpha.md", content: "Hello world" },
      { path: "company/pricing.md", content: "Standard discount cap is 10%." },
      { path: "empty.md", content: "" },
      { path: "zeta/note.md", content: "---\ntype: Note\n---\n\nZażółć gęślą jaźń 🚀\n" },
    ]);
  });

  it("round-trips long paths (>100 bytes) using USTAR prefix + name", () => {
    const longFolder = `${"segment/".repeat(12)}deep-section`;
    const longPath = `${longFolder}/very-long-concept-name-with-details.md`;
    expect(Buffer.byteLength(longPath, "utf8")).toBeGreaterThan(100);

    const archive = createTarGz(new Map([[longPath, "Long path body"]]), "2026-12-16T10:00:00Z");
    const extracted = extractTarGz(archive);
    expect(extracted).toEqual([{ path: longPath, content: "Long path body" }]);
  });

  it("normalizes leading ./ and safely skips directory ('5') and PAX ('x'/'g') entries", () => {
    const archive = packRawTarEntries([
      { name: "pax_global_header", typeflag: "g", content: "18 comment=ignored\n" },
      { name: "./company/", typeflag: "5" },
      { name: "PaxHeader/pricing.md", typeflag: "x", content: "20 mtime=1700000000\n" },
      { name: "././company/pricing.md", typeflag: "0", content: "Pricing content" },
      { name: "./legacy.md", typeflag: "\0", content: "Old-style regular file" },
    ]);

    const extracted = extractTarGz(archive);
    expect(extracted).toEqual([
      { path: "company/pricing.md", content: "Pricing content" },
      { path: "legacy.md", content: "Old-style regular file" },
    ]);
  });

  it("rejects path traversal, absolute paths, backslashes, NUL bytes, and duplicate paths", () => {
    expectInvalidInput(
      () => extractTarGz(packRawTarEntries([{ name: "../escape.md", content: "x" }])),
      /traversal/i,
    );
    expectInvalidInput(
      () => extractTarGz(packRawTarEntries([{ name: "a/../../escape.md", content: "x" }])),
      /traversal/i,
    );
    expectInvalidInput(
      () => extractTarGz(packRawTarEntries([{ name: "/etc/passwd", content: "x" }])),
      /absolute/i,
    );
    expectInvalidInput(
      () => extractTarGz(packRawTarEntries([{ name: "C:/windows.md", content: "x" }])),
      /absolute/i,
    );
    expectInvalidInput(
      () => extractTarGz(packRawTarEntries([{ name: "a\\b.md", content: "x" }])),
      /backslash/i,
    );
    expectInvalidInput(
      () =>
        extractTarGz(
          packRawTarEntries([{ name: "ignored", embedNulInName: "a.md\0evil", content: "x" }]),
        ),
      /NUL/i,
    );
    expectInvalidInput(
      () =>
        extractTarGz(
          packRawTarEntries([
            { name: "./company/pricing.md", content: "first" },
            { name: "company/pricing.md", content: "second" },
          ]),
        ),
      /Duplicate path/i,
    );
  });

  it("rejects symlinks, hardlinks, device nodes, FIFOs, and unknown entry types", () => {
    for (const typeflag of ["1", "2", "3", "4", "6", "L"]) {
      const archive = packRawTarEntries([{ name: "company/bad.md", typeflag, content: "" }]);
      expectInvalidInput(() => extractTarGz(archive), /Unsupported tar entry type/i);
    }
  });

  it("rejects empty input, invalid gzip, corrupted header checksums, and truncated archives", () => {
    expectInvalidInput(() => extractTarGz(new Uint8Array(0)), /empty/i);
    expectInvalidInput(() => extractTarGz(Buffer.from("not a gzip file")), /Invalid gzip/i);
    expectInvalidInput(
      () =>
        extractTarGz(packRawTarEntries([{ name: "a.md", content: "hi", corruptChecksum: true }])),
      /checksum/i,
    );

    // Truncated payload
    const validHeader = buildRawTarHeader({ name: "cut.md", size: 100 });
    const truncated = gzipSync(Buffer.concat([validHeader, Buffer.from("short")]));
    expectInvalidInput(() => extractTarGz(truncated), /Truncated/i);
  });

  it("enforces maxArchiveBytes, maxFileBytes, maxFiles, and maxTotalBytes / gzip bomb limits", () => {
    const smallArchive = createTarGz(
      new Map([
        ["a.md", "1234567890"],
        ["b.md", "abcdefghij"],
      ]),
      "2026-12-16T00:00:00Z",
    );

    // maxArchiveBytes
    expectInvalidInput(
      () => extractTarGz(smallArchive, { maxArchiveBytes: smallArchive.byteLength - 1 }),
      /compressed size/i,
    );

    // maxFileBytes
    expectInvalidInput(() => extractTarGz(smallArchive, { maxFileBytes: 5 }), /maximum file size/i);

    // maxFiles
    expectInvalidInput(() => extractTarGz(smallArchive, { maxFiles: 1 }), /maximum file count/i);

    // maxTotalBytes (content total)
    expectInvalidInput(
      () => extractTarGz(smallArchive, { maxTotalBytes: 15 }),
      /total extracted size/i,
    );

    // Gzip bomb (highly compressible zeros exceeding decompressed limit)
    const bomb = gzipSync(new Uint8Array(2 * 1024 * 1024));
    expectInvalidInput(
      () => extractTarGz(bomb, { maxTotalBytes: 4096, maxFiles: 10 }),
      /maximum decompressed size/i,
    );
  });
});
