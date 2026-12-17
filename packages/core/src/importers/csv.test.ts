import { describe, expect, it } from "vitest";
import { escapeMarkdownTableCell, parseCsv } from "./csv.js";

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
});
