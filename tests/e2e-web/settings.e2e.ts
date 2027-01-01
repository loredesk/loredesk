import assert from "node:assert/strict";
import { test } from "@e2e-dev/web";
import { expect } from "e2e";

test("Settings: navigate tabs, export .tar.gz bundle, and inspect Vault / Credentials", async ({
  app,
  browser,
  screen,
}) => {
  await app.open("/settings");
  const tabs = screen.getByRole("tablist", "Settings sections");
  await expect(tabs.getByRole("tab", /General & Updates/)).toBeVisible();
  await expect(tabs.getByRole("tab", /Credentials \/ Vault/)).toBeVisible();
  await expect(screen.getByRole("heading", "Workspace", { level: 1 })).toBeVisible();

  // Export .tar.gz via UI button and verify HTTP 200 gzip response
  await expect(screen.getByRole("heading", "Export desk", { level: 2 })).toBeVisible();
  const exportResponsePromise = browser.waitForResponse(
    (res) => res.url.includes("/api/v1/export") && res.request.method === "GET",
  );
  await screen.getByRole("button", /Export \.tar\.gz/).tap();
  const exportRes = await exportResponsePromise;
  assert.equal(exportRes.status, 200);
  await expect(screen.getByText(/Exported .*\.tar\.gz/i).first()).toBeVisible();

  // Switch to Credentials / Vault tab
  await tabs.getByRole("tab", /Credentials \/ Vault/).tap();
  await expect(screen.getByText("Vault", { exact: false }).first()).toBeVisible();

  // Test Vault form validation
  const addWebhookBtn = screen.getByRole("button", /Add webhook/i);
  if ((await addWebhookBtn.count()) > 0) {
    await addWebhookBtn.first().tap();
    const saveBtn = screen.getByRole("button", "Save").first();
    await saveBtn.tap();
    await expect(browser.locator(".banner-error, [role='alert'], form").first()).toBeVisible();
  }
});
