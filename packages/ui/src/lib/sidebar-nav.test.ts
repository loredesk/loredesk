import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SIDEBAR_NAV_ORDER } from "./sidebar-nav.js";

describe("sidebar-nav", () => {
  it("exports the expected primary navigation href order", () => {
    expect(SIDEBAR_NAV_ORDER).toEqual([
      "/tasks",
      "/projects",
      "/",
      "/graph",
      "/agents",
      "/sleep",
      "/history",
    ]);
  });

  it("renders primary navigation links in App.tsx in SIDEBAR_NAV_ORDER", () => {
    const appSource = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
    const navMatch = appSource.match(
      /<nav\s+class="sidebar-nav"\s+aria-label="Primary navigation">([\s\S]*?)<\/nav>/,
    );
    expect(navMatch).not.toBeNull();

    const navBlock = navMatch?.[1] ?? "";
    const hrefs = [...navBlock.matchAll(/<Link[\s\S]*?href="([^"]+)"/g)].map((m) => m[1]);
    expect(hrefs).toEqual([...SIDEBAR_NAV_ORDER]);
  });
});
