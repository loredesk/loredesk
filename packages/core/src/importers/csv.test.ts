import { describe, expect, it } from "vitest";
import { escapeMarkdownTableCell, parseCsv, sanitizeCsvTableCell } from "./csv.js";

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
});
