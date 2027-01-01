import { describe, expect, it } from "vitest";
import { safeHref } from "./lib/safe-href.js";

describe("UI safeHref (#003)", () => {
  it("allows only http, https, mailto, fragments and single-slash relative paths", () => {
    expect(safeHref("https://example.com")).toBe("https://example.com");
    expect(safeHref("http://example.com")).toBe("http://example.com");
    expect(safeHref("mailto:a@b.c")).toBe("mailto:a@b.c");
    expect(safeHref("#top")).toBe("#top");
    expect(safeHref("/concepts/a")).toBe("/concepts/a");
    for (const bad of [
      "javascript:alert(1)",
      "JaVaScRiPt:alert(1)",
      "\t\nJaVaScRiPt:alert(1)",
      " javascript:alert(1)",
      "data:text/html,x",
      "vbscript:x",
      "//evil.com",
      "/\\evil.com",
    ]) {
      expect(safeHref(bad), JSON.stringify(bad)).toBeUndefined();
    }
  });
});
