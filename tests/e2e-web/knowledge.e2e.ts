import assert from "node:assert/strict";
import { test } from "@e2e-dev/web";
import { expect } from "e2e";
import { apiFetch, seedConcept, uid } from "./_helpers.js";

test("Knowledge: primary nav, create, edit, reload persistence, and archive", async ({
  app,
  browser,
  screen,
}) => {
  const slug = `engineering/${uid("concept")}`;
  const title = `Concept ${uid("title")}`;
  const updatedTitle = `${title} Updated`;

  await app.open("/");
  await expect(screen.getByRole("heading", "Knowledge", { level: 1 })).toBeVisible();

  const primaryNav = screen.getByRole("navigation", "Primary navigation");
  for (const label of [
    "My tasks",
    "Projects",
    "Knowledge",
    "Graph",
    "Agents",
    "Morning brief",
    "History",
  ]) {
    await expect(primaryNav.getByText(label, { exact: false })).toBeVisible();
  }

  // Create concept via UI
  await screen.getByRole("button", "New concept").tap();
  await screen.getByPlaceholder("company/pricing").fill(slug);
  await screen.getByPlaceholder("Pricing policy").fill(title);
  await screen
    .getByPlaceholder("Write knowledge in Markdown...")
    .fill("Initial deterministic body created via UI.");
  await screen.getByRole("button", "Create concept").tap();

  await expect(screen.getByRole("heading", title, { level: 1 })).toBeVisible();
  await expect(
    screen.getByText("Initial deterministic body created via UI.", { exact: false }),
  ).toBeVisible();

  // Edit concept via UI and verify persistence after reload
  await screen.getByRole("button", "Edit").tap();
  await screen.getByLabel("Title").fill(updatedTitle);
  await browser.locator("form textarea").first().fill("Updated body persisted in version 2.");
  await screen.getByRole("button", /Save \(v2\)/).tap();

  await expect(screen.getByRole("heading", updatedTitle, { level: 1 })).toBeVisible();
  await expect(
    screen.getByText("Updated body persisted in version 2.", { exact: false }).first(),
  ).toBeVisible();

  await browser.reload();
  await expect(screen.getByRole("heading", updatedTitle, { level: 1 })).toBeVisible();
  await expect(
    screen.getByText("Updated body persisted in version 2.", { exact: false }).first(),
  ).toBeVisible();

  // Archive concept via UI edit form and verify archived status persists
  await screen.getByRole("button", "Edit").tap();
  await browser.locator("form select").first().selectOption("archived");
  await screen.getByRole("button", /Save \(v3\)/).tap();
  await expect(screen.getByText(/Saved v3|archived/i).first()).toBeVisible();
});

test("Knowledge: renders Markdown, GFM tables, links, and XSS-safe special characters", async ({
  app,
  browser,
  screen,
}) => {
  const slug = `engineering/${uid("md-xss")}`;
  const targetSlug = `engineering/${uid("target")}`;

  await seedConcept(app.baseUrl, targetSlug, {
    title: "Linked Target Concept",
    body: "Target concept body.",
  });

  const markdownBody = [
    "## Architecture Matrix",
    "",
    "| Component | Owner | Status |",
    "| --- | --- | --- |",
    "| Storage | Core | Active |",
    "| Web UI | QA | Verified |",
    "",
    `Internal link: [Target Concept](/concepts/${targetSlug})`,
    "",
    "External link: [Loredesk](https://loredesk.ai)",
    "",
    "XSS script: <script>window.__loredeskXss = 1;</script>",
    'XSS img: <img src="x" onerror="window.__loredeskXss = 2" />',
    "Special chars: 5 < 10 & 20 > 15",
  ].join("\n");

  await seedConcept(app.baseUrl, slug, {
    title: "Markdown & XSS Safety Check",
    body: markdownBody,
  });

  await app.open(`/concepts/${slug}`);
  await expect(
    screen.getByRole("heading", "Markdown & XSS Safety Check", { level: 1 }),
  ).toBeVisible();

  const tableRows = await browser.evaluate<{
    hasTable: boolean;
    headers: number;
    bodyRows: number;
  }>(`(() => {
    const table = document.querySelector("table");
    if (!table) return { hasTable: false, headers: 0, bodyRows: 0 };
    return {
      hasTable: true,
      headers: table.querySelectorAll("thead th").length,
      bodyRows: table.querySelectorAll("tbody tr").length,
    };
  })()`);
  assert.equal(tableRows.hasTable, true);
  assert.equal(tableRows.headers, 3);
  assert.equal(tableRows.bodyRows, 2);

  await expect(screen.getByRole("link", "Target Concept")).toBeVisible();
  await expect(screen.getByRole("link", "Loredesk")).toBeVisible();

  const xssFlag = await browser.evaluate<{
    executed: number | null;
    scriptTagsInMain: number;
  }>(`(() => ({
    executed: window.__loredeskXss ?? null,
    scriptTagsInMain: document.querySelectorAll("main script").length,
  }))()`);
  assert.equal(xssFlag.executed, null);
  assert.equal(xssFlag.scriptTagsInMain, 0);
  await expect(screen.getByText("5 < 10 & 20 > 15", { exact: false })).toBeVisible();
});

test("Knowledge: search matching query, zero results, validation errors, and 404 concept", async ({
  app,
  browser,
  screen,
}) => {
  const token = uid("quasar");
  const slug = `engineering/${token}`;
  await seedConcept(app.baseUrl, slug, {
    title: `Unique Searchable ${token}`,
    body: `Body containing unique keyword ${token}.`,
  });

  await app.open("/");
  const searchInput = screen.getByRole("searchbox", "Global search");
  await searchInput.fill(token);
  await browser.keyboard.press("Enter");
  await expect(
    screen.getByText(`Unique Searchable ${token}`, { exact: false }).first(),
  ).toBeVisible();

  // Search with zero results
  const missingQuery = "nomatchzzz999888";
  await searchInput.fill(missingQuery);
  await browser.keyboard.press("Enter");
  await expect(screen.getByText("No matching concepts.", { exact: false })).toBeVisible();

  // Validation: invalid slug via UI
  await app.open("/");
  await screen.getByRole("button", "New concept").tap();
  await screen.getByPlaceholder("company/pricing").fill("bad slug with spaces!!!");
  await screen.getByPlaceholder("Pricing policy").fill("Invalid Slug Test");
  await screen.getByPlaceholder("Write knowledge in Markdown...").fill("Body");
  await screen.getByRole("button", "Create concept").tap();
  await expect(browser.locator(".banner-error").first()).toBeVisible();

  // Validation: API rejects path traversal slug
  const badRes = await apiFetch(app.baseUrl, "/api/v1/concepts/..%2Fescape", {
    method: "PUT",
    body: { type: "Concept", title: "Bad", body: "Bad" },
  });
  assert.ok(badRes.status >= 400);

  // Navigate to non-existent concept -> clean not-found banner
  await app.open("/concepts/engineering/does-not-exist-404");
  await expect(browser.locator(".banner-error").first()).toBeVisible();
});
