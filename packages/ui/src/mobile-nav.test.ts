import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  MOBILE_NAV_BREAKPOINT_PX,
  MOBILE_NAV_DRAWER_ID,
  MOBILE_NAV_MEDIA_QUERY,
  nextMobileNavState,
} from "./components/MobileNavContext.js";

const stylesPath = join(dirname(fileURLToPath(import.meta.url)), "styles.css");

function extractMediaBlock(css: string, mediaQuery: string): string {
  const marker = `@media ${mediaQuery}`;
  const startIdx = css.indexOf(marker);
  if (startIdx === -1) return "";
  const openBrace = css.indexOf("{", startIdx);
  if (openBrace === -1) return "";

  let depth = 0;
  for (let i = openBrace; i < css.length; i++) {
    const ch = css[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return css.slice(openBrace + 1, i);
      }
    }
  }
  return "";
}

describe("mobile navigation state transitions", () => {
  it("exports the expected breakpoint constants and drawer id", () => {
    expect(MOBILE_NAV_BREAKPOINT_PX).toBe(860);
    expect(MOBILE_NAV_MEDIA_QUERY).toBe("(max-width: 860px)");
    expect(MOBILE_NAV_DRAWER_ID).toBe("sidebar-drawer");
  });

  it("handles toggle, open, and close transitions", () => {
    expect(nextMobileNavState(false, { type: "toggle" })).toBe(true);
    expect(nextMobileNavState(true, { type: "toggle" })).toBe(false);
    expect(nextMobileNavState(false, { type: "open" })).toBe(true);
    expect(nextMobileNavState(true, { type: "open" })).toBe(true);
    expect(nextMobileNavState(true, { type: "close" })).toBe(false);
    expect(nextMobileNavState(false, { type: "close" })).toBe(false);
  });

  it("closes drawer on route change, escape, backdrop click, nav click, and search submit", () => {
    expect(nextMobileNavState(true, { type: "route_change" })).toBe(false);
    expect(nextMobileNavState(false, { type: "route_change" })).toBe(false);
    expect(nextMobileNavState(true, { type: "escape" })).toBe(false);
    expect(nextMobileNavState(true, { type: "backdrop_click" })).toBe(false);
    expect(nextMobileNavState(true, { type: "nav_click" })).toBe(false);
    expect(nextMobileNavState(true, { type: "search_submit" })).toBe(false);
  });

  it("closes drawer only when viewport crosses above 860px", () => {
    expect(nextMobileNavState(true, { type: "viewport_change", viewportWidth: 390 })).toBe(true);
    expect(nextMobileNavState(true, { type: "viewport_change", viewportWidth: 860 })).toBe(true);
    expect(nextMobileNavState(true, { type: "viewport_change", viewportWidth: 861 })).toBe(false);
    expect(nextMobileNavState(true, { type: "viewport_change", viewportWidth: 1440 })).toBe(false);
    expect(nextMobileNavState(false, { type: "viewport_change", viewportWidth: 390 })).toBe(false);
  });
});

describe("mobile responsive CSS contract", () => {
  const css = readFileSync(stylesPath, "utf8");
  const mobileBlock = extractMediaBlock(css, MOBILE_NAV_MEDIA_QUERY);

  it("defines desktop defaults hiding mobile drawer controls", () => {
    expect(css).toMatch(/\.topbar-menu-btn\s*\{\s*display:\s*none;/);
    expect(css).toMatch(/\.sidebar-close-btn\s*\{\s*display:\s*none;/);
    expect(css).toMatch(/\.sidebar-backdrop\s*\{\s*display:\s*none;/);
    expect(css).toMatch(/\.page-topbar-left\s*\{[^}]*display:\s*flex;/s);
  });

  it("includes required @media (max-width: 860px) responsive rules", () => {
    expect(mobileBlock.length).toBeGreaterThan(0);

    // Main content clears fixed sidebar margin and clips horizontal overflow
    expect(mobileBlock).toMatch(/\.shell-main\s*\{[^}]*margin-left:\s*0;/s);
    expect(mobileBlock).toMatch(/\.shell-main\s*\{[^}]*overflow-x:\s*clip;/s);

    // Off-canvas drawer hidden by default and revealed with .sidebar-open
    expect(mobileBlock).toMatch(/\.sidebar\s*\{[^}]*transform:\s*translateX\(-100%\);/s);
    expect(mobileBlock).toMatch(/\.sidebar\s*\{[^}]*visibility:\s*hidden;/s);
    expect(mobileBlock).toMatch(/\.sidebar\.sidebar-open\s*\{[^}]*transform:\s*translateX\(0\);/s);
    expect(mobileBlock).toMatch(/\.sidebar\.sidebar-open\s*\{[^}]*visibility:\s*visible;/s);

    // TopBar hamburger trigger visible on mobile
    expect(mobileBlock).toMatch(/\.topbar-menu-btn\s*\{[^}]*display:\s*inline-flex;/s);

    // Explore graph shell stacks to single column
    expect(mobileBlock).toMatch(
      /\.explore-shell,\s*\.explore-shell\.no-inspector\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\);/s,
    );
  });

  it("follows design system: no box-shadow or gradients in mobile drawer styles", () => {
    expect(mobileBlock).not.toMatch(/box-shadow\s*:/i);
    expect(mobileBlock).not.toMatch(/linear-gradient\s*\(/i);
    expect(mobileBlock).not.toMatch(/radial-gradient\s*\(/i);
  });
});
