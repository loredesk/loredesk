import assert from "node:assert/strict";
import { test } from "@e2e-dev/web";
import { expect } from "e2e";
import { apiJson, uid } from "./_helpers.js";

test("Corner cases: unknown routes fall back cleanly without crashing", async ({ app, screen }) => {
  for (const unknownRoute of ["/nonexistent-route-xyz", "/brief", "/settings/unknown"]) {
    await app.open(unknownRoute);
    await expect(screen.getByRole("heading", "Knowledge", { level: 1 })).toBeVisible();
  }
});

test("Corner cases: API 500 error shows error banner cleanly without crashing", async ({
  app,
  browser,
  screen,
}) => {
  await app.open("/");
  await expect(screen.getByRole("heading", "Knowledge", { level: 1 })).toBeVisible();

  await browser.route(/\/api\/v1\/search/, async (route) => {
    await route.fulfill({
      status: 500,
      json: { error: { code: "INTERNAL", message: "Simulated search failure" } },
    });
  });

  const searchInput = screen.getByRole("searchbox", "Global search");
  await searchInput.fill("trigger-500-error");
  await browser.keyboard.press("Enter");

  await expect(
    browser.locator('[data-testid="home-search-error"], .banner-error').first(),
  ).toBeVisible();
  await browser.unrouteAll();
});

test("Corner cases: double-submit resilience on concept creation", async ({ app, screen }) => {
  const slug = `engineering/${uid("dbl")}`;
  const title = `Double Submit ${uid("t")}`;

  await app.open("/");
  await screen.getByRole("button", "New concept").tap();
  await screen.getByPlaceholder("company/pricing").fill(slug);
  await screen.getByPlaceholder("Pricing policy").fill(title);
  await screen.getByPlaceholder("Write knowledge in Markdown...").fill("Double-submit body.");

  const createBtn = screen.getByRole("button", "Create concept");
  await Promise.allSettled([createBtn.tap(), createBtn.tap()]);

  await expect(screen.getByRole("heading", title, { level: 1 })).toBeVisible();

  const check = await apiJson<{ id: string; version: number }>(
    app.baseUrl,
    `/api/v1/concepts/${slug.split("/").map(encodeURIComponent).join("/")}`,
  );
  assert.equal(check.status, 200);
  assert.equal(check.data.version, 1);
});
