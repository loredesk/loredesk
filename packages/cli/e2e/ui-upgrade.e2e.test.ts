import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createDesk, openDatabase } from "@loredesk/core";
import { SystemUpdateService, startNodeServer } from "@loredesk/server";
import { type Browser, chromium } from "playwright-core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { REPO_ROOT } from "./helpers.js";

const CHROME_CANDIDATES = [
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
] as const;

const CHROME_LAUNCH_ARGS = [
  "--no-sandbox",
  "--use-angle=swiftshader",
  "--enable-unsafe-swiftshader",
  "--ignore-gpu-blocklist",
];

function findChromeExecutable(): string | undefined {
  const fromEnv = process.env.LOREDESK_E2E_CHROME?.trim();
  if (fromEnv) {
    if (!existsSync(fromEnv)) {
      throw new Error(`LOREDESK_E2E_CHROME points to a non-existent executable: ${fromEnv}`);
    }
    return fromEnv;
  }
  for (const candidate of CHROME_CANDIDATES) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

const chromeExecutable = findChromeExecutable();
const skipBrowserSuite =
  chromeExecutable === undefined && process.env.LOREDESK_E2E_SKIP_BROWSER === "1";

const describeUpgradeUi = skipBrowserSuite ? describe.skip : describe;

describeUpgradeUi("loredesk Web UI self-upgrade e2e", () => {
  const uiDistDir = resolve(REPO_ROOT, "packages/ui/dist");
  let browser: Browser | undefined;
  const cleanups: (() => Promise<void>)[] = [];

  beforeAll(async () => {
    if (!chromeExecutable) {
      throw new Error(
        `No system Chrome/Chromium binary found (checked LOREDESK_E2E_CHROME and ${CHROME_CANDIDATES.join(", ")}).`,
      );
    }
    if (!existsSync(resolve(uiDistDir, "index.html"))) {
      execFileSync("pnpm", ["build:ui"], { cwd: REPO_ROOT, stdio: "inherit" });
    }
    browser = await chromium.launch({
      executablePath: chromeExecutable,
      headless: true,
      args: CHROME_LAUNCH_ARGS,
    });
  }, 120_000);

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  afterAll(async () => {
    await browser?.close();
  });

  it("renders sidebar update pill with dismiss persistence, inline confirm bar, manual fallback, Light & Dark flat invariants, and 390px mobile responsiveness", async () => {
    if (!browser) throw new Error("Browser not initialized");

    const storage = await openDatabase({ path: ":memory:" });
    const desk = createDesk({ storage });
    cleanups.push(() => desk.close());

    const systemUpdate = new SystemUpdateService({
      currentVersion: "0.5.0",
      installMethod: "npm-global",
      fetchImpl: async () =>
        new Response(JSON.stringify({ version: "0.6.0" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });

    const server = await startNodeServer({
      desk,
      host: "127.0.0.1",
      port: 0,
      uiDir: uiDistDir,
      writeDiscovery: false,
      allowSelfUpgrade: true,
      systemUpdate,
    });
    cleanups.push(() => server.close());

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    cleanups.push(() => context.close());
    const page = await context.newPage();

    // 1. Desktop Dark mode: verify sidebar version badge, update pill + settings gear dot
    await page.goto(`${server.url}/?theme=dark`, { waitUntil: "domcontentloaded" });
    const pill = page.locator('[data-testid="sidebar-update-pill"]');
    await pill.waitFor({ state: "visible", timeout: 10_000 });
    expect(await pill.textContent()).toContain("v0.6.0");
    expect(await page.locator('[data-testid="sidebar-settings-dot"]').isVisible()).toBe(true);

    // Persistent sidebar version badge links to /settings when self-upgrade UI is enabled
    const versionBadge = page.locator('[data-testid="sidebar-version-badge"]');
    await versionBadge.waitFor({ state: "visible", timeout: 10_000 });
    expect((await versionBadge.textContent())?.trim()).toMatch(/^v\d+\.\d+\.\d+/);
    expect(await versionBadge.evaluate((el) => el.tagName)).toBe("A");
    expect(await versionBadge.getAttribute("href")).toBe("/settings");

    await versionBadge.click();
    await page.locator('[data-testid="update-card"]').waitFor({ state: "visible" });
    expect(new URL(page.url()).pathname).toBe("/settings");

    // Navigate back to / and verify navigating to /settings via sidebar pill
    await page.locator(".sidebar-brand").click();
    await page.waitForFunction(
      () => (globalThis as unknown as { location: { pathname: string } }).location.pathname === "/",
    );
    await pill.locator(".sidebar-update-link").click();
    await page.locator('[data-testid="update-card"]').waitFor({ state: "visible" });
    expect(new URL(page.url()).pathname).toBe("/settings");
    expect(await page.locator('[data-testid="update-status-pill"]').textContent()).toContain(
      "Update available",
    );

    // 2. Click "Upgrade & restart" -> flat inline confirmation bar appears (0 modals)
    await page.locator('[data-testid="upgrade-restart-btn"]').click();
    const confirmBar = page.locator('[data-testid="update-confirm-bar"]');
    await confirmBar.waitFor({ state: "visible" });
    expect(await confirmBar.textContent()).toContain("Restart local Loredesk server?");
    expect(await page.locator(".modal-backdrop").count()).toBe(0);

    // Check flat design invariants (0 box-shadow, 0 CSS gradients) in Dark mode
    const checkFlatDesign = async () => {
      return page.evaluate(() => {
        interface BrowserDom {
          document: {
            querySelectorAll(sel: string): Iterable<unknown>;
          };
          getComputedStyle(el: unknown): { boxShadow?: string; backgroundImage?: string };
        }
        const dom = globalThis as unknown as BrowserDom;
        const selectors = [
          ".sidebar-version-badge",
          ".sidebar-update-pill",
          ".update-card",
          ".update-confirm-bar",
          ".update-pill",
          ".update-ver-chip",
          ".btn",
        ];
        const violations: string[] = [];
        for (const sel of selectors) {
          for (const el of dom.document.querySelectorAll(sel)) {
            const cs = dom.getComputedStyle(el);
            if (cs.boxShadow && cs.boxShadow !== "none") {
              violations.push(`${sel} has box-shadow: ${cs.boxShadow}`);
            }
            if (cs.backgroundImage?.includes("gradient")) {
              violations.push(`${sel} has gradient: ${cs.backgroundImage}`);
            }
          }
        }
        return violations;
      });
    };
    expect(await checkFlatDesign()).toEqual([]);

    // Cancel closes inline bar
    await page.locator('[data-testid="cancel-upgrade-btn"]').click();
    expect(await confirmBar.count()).toBe(0);

    // 3. Light mode flat invariants
    await page.goto(`${server.url}/settings?theme=light`, { waitUntil: "domcontentloaded" });
    await page.locator('[data-testid="update-card"]').waitFor({ state: "visible" });
    await page.locator('[data-testid="upgrade-restart-btn"]').click();
    await page.locator('[data-testid="update-confirm-bar"]').waitFor({ state: "visible" });
    expect(await checkFlatDesign()).toEqual([]);

    // 4. Dismiss sidebar update pill -> persists across reload in localStorage
    await page.locator('[data-testid="sidebar-update-dismiss"]').click();
    expect(await pill.count()).toBe(0);
    const storedDismissed = await page.evaluate(() => {
      const storage = (
        globalThis as unknown as { localStorage: { getItem(k: string): string | null } }
      ).localStorage;
      return storage.getItem("loredesk.dismissedUpdateVersion");
    });
    expect(storedDismissed).toBe("0.6.0");

    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator('[data-testid="update-card"]').waitFor({ state: "visible" });
    expect(await pill.count()).toBe(0);

    // 5. Manual upgrade fallback (docker) with copyable command + 390px mobile zero overflow
    await page.evaluate(() => {
      const storage = (globalThis as unknown as { localStorage: { removeItem(k: string): void } })
        .localStorage;
      storage.removeItem("loredesk.dismissedUpdateVersion");
    });
    await page.route("**/api/system/update*", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          current_version: "0.5.0",
          latest_version: "0.6.0",
          update_available: true,
          release_url: "https://github.com/loredesk/loredesk/releases/tag/v0.6.0",
          install_method: "docker",
          can_self_upgrade: false,
          recommended_command:
            "docker pull ghcr.io/loredesk/loredesk:latest && docker compose up -d",
          status: "idle",
          error: null,
          checked_at: "2026-12-20T12:00:00.000Z",
        }),
      });
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${server.url}/settings?theme=dark`, { waitUntil: "domcontentloaded" });
    await page.locator('[data-testid="update-cmd-block"]').waitFor({ state: "visible" });
    expect(await page.locator('[data-testid="update-status-pill"]').textContent()).toContain(
      "Running in Docker",
    );
    expect(await page.locator('[data-testid="update-cmd-block"]').textContent()).toContain(
      "docker pull ghcr.io/loredesk/loredesk:latest",
    );

    // Verify 0 horizontal overflow on 390px mobile and >= 44px button touch targets
    const mobileMetrics = await page.evaluate(() => {
      interface BrowserMetricsDom {
        innerWidth: number;
        document: {
          documentElement: { scrollWidth: number };
          querySelector(
            sel: string,
          ): { getBoundingClientRect(): { width: number; height: number } } | null;
        };
      }
      const dom = globalThis as unknown as BrowserMetricsDom;
      const overflow = dom.document.documentElement.scrollWidth - dom.innerWidth;
      const copyBtn = dom.document.querySelector(".update-copy-btn");
      const checkBtn = dom.document.querySelector('[data-testid="check-updates-btn"]');
      return {
        overflow,
        copyHeight: copyBtn ? copyBtn.getBoundingClientRect().height : 0,
        checkHeight: checkBtn ? checkBtn.getBoundingClientRect().height : 0,
      };
    });
    expect(mobileMetrics.overflow).toBeLessThanOrEqual(0);
    expect(mobileMetrics.copyHeight).toBeGreaterThanOrEqual(44);
    expect(mobileMetrics.checkHeight).toBeGreaterThanOrEqual(44);

    // Open mobile drawer and verify sidebar version badge, update pill + dismiss touch targets >= 44px
    await page.locator(".topbar-menu-btn").click();
    const drawerPill = page.locator('[data-testid="sidebar-update-pill"]');
    await drawerPill.waitFor({ state: "visible" });
    expect(await page.locator('[data-testid="sidebar-version-badge"]').isVisible()).toBe(true);
    const drawerMetrics = await page.evaluate(() => {
      interface BrowserMetricsDom {
        innerWidth: number;
        document: {
          documentElement: { scrollWidth: number };
          querySelector(
            sel: string,
          ): { getBoundingClientRect(): { width: number; height: number } } | null;
        };
      }
      const dom = globalThis as unknown as BrowserMetricsDom;
      const dismissBtn = dom.document.querySelector('[data-testid="sidebar-update-dismiss"]');
      const rect = dismissBtn?.getBoundingClientRect();
      return {
        overflow: dom.document.documentElement.scrollWidth - dom.innerWidth,
        dismissWidth: rect?.width ?? 0,
        dismissHeight: rect?.height ?? 0,
      };
    });
    expect(drawerMetrics.overflow).toBeLessThanOrEqual(0);
    expect(drawerMetrics.dismissWidth).toBeGreaterThanOrEqual(44);
    expect(drawerMetrics.dismissHeight).toBeGreaterThanOrEqual(44);
  });

  it("renders a static non-interactive SPAN version badge and hides settings when allowSelfUpgrade is false", async () => {
    if (!browser) throw new Error("Browser not initialized");

    const storage = await openDatabase({ path: ":memory:" });
    const desk = createDesk({ storage });
    cleanups.push(() => desk.close());

    const server = await startNodeServer({
      desk,
      host: "127.0.0.1",
      port: 0,
      uiDir: uiDistDir,
      writeDiscovery: false,
      allowSelfUpgrade: false,
    });
    cleanups.push(() => server.close());

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    cleanups.push(() => context.close());
    const page = await context.newPage();

    const updateCheckResponse = page.waitForResponse(
      (res) => res.url().includes("/api/system/update"),
      { timeout: 10_000 },
    );
    await page.goto(`${server.url}/?theme=dark`, { waitUntil: "domcontentloaded" });
    expect((await updateCheckResponse).status()).toBe(403);

    const badge = page.locator('[data-testid="sidebar-version-badge"]');
    await badge.waitFor({ state: "visible", timeout: 10_000 });
    expect((await badge.textContent())?.trim()).toMatch(/^v\d+\.\d+\.\d+/);
    expect(await badge.evaluate((el) => el.tagName)).toBe("SPAN");
    expect(await badge.getAttribute("href")).toBeNull();
    expect(await page.locator('[data-testid="sidebar-settings-btn"]').count()).toBe(0);

    await badge.click();
    expect(new URL(page.url()).pathname).not.toBe("/settings");
    expect(new URL(page.url()).pathname).toBe("/");

    // Verify 0 overflow on 390px mobile drawer with static version badge
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator(".topbar-menu-btn").click();
    await badge.waitFor({ state: "visible" });
    const mobileOverflow = await page.evaluate(() => {
      const dom = globalThis as unknown as {
        innerWidth: number;
        document: { documentElement: { scrollWidth: number } };
      };
      return dom.document.documentElement.scrollWidth - dom.innerWidth;
    });
    expect(mobileOverflow).toBeLessThanOrEqual(0);
  });
});
