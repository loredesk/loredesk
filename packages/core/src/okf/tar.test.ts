import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { LoredeskError } from "../errors.js";
import { createTarGz, extractTarGz, stripSingleTopLevelDir } from "./tar.js";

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

  it("stripSingleTopLevelDir strips a single common wrapper dir while ignoring OS junk", () => {
    const entries = [
      { path: "my-plan/index.md", content: "# Index", extra: 1 },
      { path: "my-plan/tasks/e01.md", content: "# E01", extra: 2 },
      { path: "__MACOSX/my-plan/._index.md", content: "junk", extra: 3 },
      { path: ".DS_Store", content: "junk", extra: 4 },
      { path: "my-plan/.DS_Store", content: "junk", extra: 5 },
      { path: "my-plan/tasks/._e01.md", content: "junk", extra: 6 },
    ];

    expect(stripSingleTopLevelDir(entries)).toEqual([
      { path: "index.md", content: "# Index", extra: 1 },
      { path: "tasks/e01.md", content: "# E01", extra: 2 },
    ]);
  });

  it("stripSingleTopLevelDir preserves paths when files exist at depth 0, multiple top-level dirs exist, or only junk exists", () => {
    const withRootFile = [
      { path: "my-plan/tasks/e01.md", content: "a" },
      { path: "readme.md", content: "b" },
    ];
    expect(stripSingleTopLevelDir(withRootFile)).toEqual(withRootFile);

    const multiRoot = [
      { path: "tasks/e01.md", content: "a" },
      { path: "concepts/arch.md", content: "b" },
    ];
    expect(stripSingleTopLevelDir(multiRoot)).toEqual(multiRoot);

    const onlyJunk = [
      { path: "__MACOSX/._a.md", content: "j1" },
      { path: ".DS_Store", content: "j2" },
    ];
    expect(stripSingleTopLevelDir(onlyJunk)).toEqual(onlyJunk);
    expect(stripSingleTopLevelDir([])).toEqual([]);
  });

  it("stripSingleTopLevelDir does not strip a single concept folder without markers or nested subdirs", () => {
    const singleConcept = [{ path: "company/pricing.md", content: "# Pricing" }];
    expect(stripSingleTopLevelDir(singleConcept)).toEqual(singleConcept);

    const flatConceptFolderWithJunk = [
      { path: "company/pricing.md", content: "# Pricing" },
      { path: "company/about.md", content: "# About" },
      { path: "company/.DS_Store", content: "junk" },
    ];
    expect(stripSingleTopLevelDir(flatConceptFolderWithJunk)).toEqual(flatConceptFolderWithJunk);

    const singleArchive = createTarGz(
      new Map([["company/pricing.md", "# Pricing\n"]]),
      "2026-12-16T10:00:00.000Z",
    );
    expect(extractTarGz(singleArchive, { stripSingleRootDir: true })).toEqual([
      { path: "company/pricing.md", content: "# Pricing\n" },
    ]);
  });

  it("stripSingleTopLevelDir does not strip reserved Loredesk namespaces (tasks, projects)", () => {
    const tasksArchiveEntries = [
      { path: "tasks/e01.md", content: "# E01" },
      { path: "tasks/sub/e02.md", content: "# E02" },
    ];
    expect(stripSingleTopLevelDir(tasksArchiveEntries)).toEqual(tasksArchiveEntries);

    const tasksWithIndex = [
      { path: "Tasks/index.md", content: "# Tasks" },
      { path: "Tasks/e01.md", content: "# E01" },
    ];
    expect(stripSingleTopLevelDir(tasksWithIndex)).toEqual(tasksWithIndex);

    const projectsArchiveEntries = [
      { path: "projects/alpha/spec.md", content: "# Alpha" },
      { path: "projects/beta.md", content: "# Beta" },
    ];
    expect(stripSingleTopLevelDir(projectsArchiveEntries)).toEqual(projectsArchiveEntries);

    const tasksTar = createTarGz(
      new Map([
        ["tasks/e01.md", "# E01\n"],
        ["tasks/sub/e02.md", "# E02\n"],
      ]),
      "2026-12-16T10:00:00.000Z",
    );
    expect(extractTarGz(tasksTar, { stripSingleRootDir: true })).toEqual([
      { path: "tasks/e01.md", content: "# E01\n" },
      { path: "tasks/sub/e02.md", content: "# E02\n" },
    ]);
  });

  it("stripSingleTopLevelDir strips wrapped bundles with index.md/log.md or nested subdirs", () => {
    const wrappedWithIndex = [
      { path: "my-plan/index.md", content: "# Index" },
      { path: "my-plan/pricing.md", content: "# Pricing" },
    ];
    expect(stripSingleTopLevelDir(wrappedWithIndex)).toEqual([
      { path: "index.md", content: "# Index" },
      { path: "pricing.md", content: "# Pricing" },
    ]);

    const wrappedWithLog = [
      { path: "my-plan/LOG.MD", content: "# Log" },
      { path: "my-plan/pricing.md", content: "# Pricing" },
    ];
    expect(stripSingleTopLevelDir(wrappedWithLog)).toEqual([
      { path: "LOG.MD", content: "# Log" },
      { path: "pricing.md", content: "# Pricing" },
    ]);

    const wrappedWithNestedDirs = [
      { path: "my-plan/tasks/e01.md", content: "# E01" },
      { path: "my-plan/concepts/arch.md", content: "# Arch" },
    ];
    expect(stripSingleTopLevelDir(wrappedWithNestedDirs)).toEqual([
      { path: "tasks/e01.md", content: "# E01" },
      { path: "concepts/arch.md", content: "# Arch" },
    ]);
  });

  it("extractTarGz strips single common top-level wrapper dir only when stripSingleRootDir is true", () => {
    const wrapped = createTarGz(
      new Map([
        ["my-plan/index.md", "# Index\n"],
        ["my-plan/tasks/e01.md", "# Task E01\n"],
        ["my-plan/concepts/arch.md", "# Arch\n"],
        ["__MACOSX/my-plan/._index.md", "mac junk"],
        [".DS_Store", "ds store"],
      ]),
      "2026-12-16T10:00:00.000Z",
    );

    // Default remains lossless
    expect(extractTarGz(wrapped).map((f) => f.path)).toEqual([
      ".DS_Store",
      "__MACOSX/my-plan/._index.md",
      "my-plan/concepts/arch.md",
      "my-plan/index.md",
      "my-plan/tasks/e01.md",
    ]);

    // Opt-in strips wrapper and drops OS junk
    expect(extractTarGz(wrapped, { stripSingleRootDir: true })).toEqual([
      { path: "concepts/arch.md", content: "# Arch\n" },
      { path: "index.md", content: "# Index\n" },
      { path: "tasks/e01.md", content: "# Task E01\n" },
    ]);

    // Does NOT strip when a non-junk file is at depth 0
    const withDepthZero = createTarGz(
      new Map([
        ["my-plan/tasks/e01.md", "# Task E01\n"],
        ["index.md", "# Root Index\n"],
      ]),
      "2026-12-16T10:00:00.000Z",
    );
    expect(extractTarGz(withDepthZero, { stripSingleRootDir: true }).map((f) => f.path)).toEqual([
      "index.md",
      "my-plan/tasks/e01.md",
    ]);

    // Does NOT strip when multiple distinct top-level directories exist
    const multiTop = createTarGz(
      new Map([
        ["tasks/e01.md", "# Task E01\n"],
        ["concepts/arch.md", "# Arch\n"],
      ]),
      "2026-12-16T10:00:00.000Z",
    );
    expect(extractTarGz(multiTop, { stripSingleRootDir: true }).map((f) => f.path)).toEqual([
      "concepts/arch.md",
      "tasks/e01.md",
    ]);
  });
});
