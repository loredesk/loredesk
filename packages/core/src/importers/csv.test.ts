import { describe, expect, it } from "vitest";
import {
  escapeMarkdownTableCell,
  MAX_CSV_COLUMNS,
  parseCsv,
  parseCsvBounded,
  sanitizeCsvTableCell,
} from "./csv.js";
import { convertNotion } from "./notion.js";

const enc = new TextEncoder();

describe("RFC 4180 CSV parser", () => {
  it("parses quoted commas, escaped quotes, embedded newlines, CRLF, and BOM", () => {
    const csv =
      '\uFEFFName,Owner,Notes\r\n"Alpha, Inc.",Alex,"Line 1\nLine ""2"" | pipe"\r\nBeta,Sam,Simple\r\n';
    expect(parseCsv(csv)).toEqual([
      ["Name", "Owner", "Notes"],
      ["Alpha, Inc.", "Alex", 'Line 1\nLine "2" | pipe'],
      ["Beta", "Sam", "Simple"],
    ]);
  });

  it("returns empty array for empty input", () => {
    expect(parseCsv("")).toEqual([]);
  });

  it("escapes pipes and flattens newlines for GFM table cells", () => {
    expect(escapeMarkdownTableCell("a | b\r\nc | d")).toBe("a \\| b c \\| d");
  });

  it("sanitizes CSV table cells: escapes '\\' and '|', collapses newlines, neutralizes HTML and unsafe links", () => {
    expect(sanitizeCsvTableCell("C:\\Users\\a | b\\|c\r\nnext")).toBe(
      "C:\\\\Users\\\\a \\| b\\\\\\|c next",
    );
    expect(sanitizeCsvTableCell("<script>alert(1)</script>Safe")).toBe("Safe");
    expect(sanitizeCsvTableCell('<img src="x" onerror="alert(1)">')).toBe('&lt;img src="x"&gt;');
    expect(sanitizeCsvTableCell('<b onclick="evil()">Bold</b>')).toBe("&lt;b&gt;Bold&lt;/b&gt;");
    expect(sanitizeCsvTableCell('<a href="javascript:alert(1)">Click</a>')).toBe("Click");
    expect(sanitizeCsvTableCell('<a href="&#106avascript:alert(1)">Entity</a>')).toBe("Entity");
    expect(sanitizeCsvTableCell("[x](javascript:alert(1))")).toBe("x");
    expect(sanitizeCsvTableCell("[x](<javascript:alert(1)>)")).toBe("x");
    expect(sanitizeCsvTableCell("[x](//evil.example)")).toBe("x");
    expect(sanitizeCsvTableCell("[x](/\\evil.example)")).toBe("x");
    expect(sanitizeCsvTableCell("Auto <javascript:alert(1)> gone")).toBe("Auto gone");
    expect(sanitizeCsvTableCell("[Docs](https://example.com) and <https://example.com>")).toBe(
      "[Docs](https://example.com) and <https://example.com>",
    );
    expect(sanitizeCsvTableCell("3 < 5 && 5 > 3")).toBe("3 < 5 && 5 > 3");
  });

  it("enforces column, row, and cell limits in parseCsvBounded", () => {
    expect(parseCsvBounded("a,b,c,d\n", { maxColumns: 3 })).toEqual({
      ok: false,
      limit: "columns",
      reason: "CSV exceeds column limit (3)",
    });
    expect(parseCsvBounded("a\nb\nc\nd\n", { maxRows: 3 })).toEqual({
      ok: false,
      limit: "rows",
      reason: "CSV exceeds row limit (3)",
    });
    expect(parseCsvBounded("a,b\n1,2\n3,4\n", { maxCells: 5 })).toEqual({
      ok: false,
      limit: "cells",
      reason: "CSV exceeds cell limit (5)",
    });
  });

  it("skips wide, over-row, and over-cell Notion CSVs cleanly without aborting sibling files (B1)", () => {
    const t0 = performance.now();
    // 2,000 narrow rows + one 50,000-comma row (previously caused quadratic memory/CPU DoS).
    const wideCsv = `Name\n${"r\n".repeat(2_000)}${",".repeat(50_000)}\n`;
    const res = convertNotion([
      { path: "Good 0123456789abcdef0123456789abcdef.md", bytes: enc.encode("# Good\n\nBody.\n") },
      { path: "Wide 66666666666666666666666666666666.csv", bytes: enc.encode(wideCsv) },
      { path: "Small 77777777777777777777777777777777.csv", bytes: enc.encode("Name,Val\nA,1\n") },
    ]);
    expect(performance.now() - t0).toBeLessThan(10_000);
    expect(res.files.map((f) => f.path)).toEqual(["good.md", "small.md"]);
    expect(res.skipped).toEqual([
      {
        path: "Wide 66666666666666666666666666666666.csv",
        reason: `CSV exceeds column limit (${MAX_CSV_COLUMNS})`,
      },
    ]);

    // Custom row and cell limits (including wide-header padding amplification guard).
    const rowLimitRes = convertNotion(
      [
        { path: "Ok 0123456789abcdef0123456789abcdef.md", bytes: enc.encode("# Ok\n\nHi.\n") },
        { path: "Tall 11111111111111111111111111111111.csv", bytes: enc.encode("H\na\nb\nc\n") },
      ],
      { csvLimits: { maxRows: 3 } },
    );
    expect(rowLimitRes.files.map((f) => f.path)).toEqual(["ok.md"]);
    expect(rowLimitRes.skipped).toEqual([
      { path: "Tall 11111111111111111111111111111111.csv", reason: "CSV exceeds row limit (3)" },
    ]);

    const wideHeaderAmp = `${Array.from({ length: 20 }, (_, i) => `C${i}`).join(",")}\n${"r\n".repeat(10)}`;
    const cellLimitRes = convertNotion(
      [{ path: "Amp 22222222222222222222222222222222.csv", bytes: enc.encode(wideHeaderAmp) }],
      { csvLimits: { maxCells: 100 } },
    );
    expect(cellLimitRes.files).toEqual([]);
    expect(cellLimitRes.skipped).toEqual([
      { path: "Amp 22222222222222222222222222222222.csv", reason: "CSV exceeds cell limit (100)" },
    ]);
  });

  it("pads uneven Notion CSV rows to header width while preserving wider rows without quadratic expansion", () => {
    const csv = ["Name,Notes", "Short", "Normal,ok", "Wide,a,b,c,d"].join("\n");
    const res = convertNotion([
      { path: "Board 11111111111111111111111111111111.csv", bytes: enc.encode(csv) },
    ]);
    expect(res.skipped).toEqual([]);
    const content = res.files[0]?.content ?? "";
    expect(content).toContain("| Name | Notes |  |  |  |");
    expect(content).toContain("| --- | --- | --- | --- | --- |");
    expect(content).toContain("| Short |  |");
    expect(content).toContain("| Normal | ok |");
    expect(content).toContain("| Wide | a | b | c | d |");
  });

  it("handles 155,000-row Notion CSV without stack overflow (B2)", () => {
    const t0 = performance.now();
    const bigCsv = `Name\n${"r\n".repeat(155_000)}`;
    const res = convertNotion([
      { path: "DB 55555555555555555555555555555555.csv", bytes: enc.encode(bigCsv) },
    ]);
    expect(performance.now() - t0).toBeLessThan(10_000);
    expect(res.skipped).toEqual([]);
    expect(res.files).toHaveLength(1);
    expect(res.files[0]?.path).toBe("db.md");
    expect(res.files[0]?.content).toContain("| Name |\n| --- |\n| r |");
  });
});
