import { test } from "@e2e-dev/web";
import { expect } from "e2e";

test("Morning brief & Settings: render cleanly and switch settings tabs", async ({
  app,
  screen,
}) => {
  // Morning brief view
  await app.open("/brief");
  await expect(screen.getByText("Morning brief", { exact: false }).first()).toBeVisible();

  // Settings -> General & Updates and Credentials / Vault tabs
  await app.open("/settings");
  const tabs = screen.getByRole("tablist", "Settings sections");
  await expect(tabs.getByRole("tab", /General & Updates/)).toBeVisible();
  await expect(tabs.getByRole("tab", /Credentials \/ Vault/)).toBeVisible();
  await expect(screen.getByRole("heading", "Workspace", { level: 1 })).toBeVisible();

  await tabs.getByRole("tab", /Credentials \/ Vault/).tap();
  await expect(screen.getByText("Vault", { exact: false }).first()).toBeVisible();
});
