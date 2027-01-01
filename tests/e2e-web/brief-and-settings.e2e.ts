import { test } from "@e2e-dev/web";
import { expect } from "e2e";

test("Morning brief & Settings: render cleanly and switch settings tabs", async ({
  app,
  screen,
}) => {
  // Morning brief lives at /sleep. /brief is not a route and falls back to Knowledge.
  await app.open("/sleep");
  await expect(screen.getByRole("heading", "No brief yet", { level: 1 })).toBeVisible();
  await expect(
    screen.getByText(
      "Sleep Mode reviews recent concepts overnight and proposes links, summaries, and cleanups.",
      { exact: false },
    ),
  ).toBeVisible();

  // Settings -> General & Updates and Credentials / Vault tabs
  await app.open("/settings");
  const tabs = screen.getByRole("tablist", "Settings sections");
  await expect(tabs.getByRole("tab", /General & Updates/)).toBeVisible();
  await expect(tabs.getByRole("tab", /Credentials \/ Vault/)).toBeVisible();
  await expect(screen.getByRole("heading", "Workspace", { level: 1 })).toBeVisible();

  await tabs.getByRole("tab", /Credentials \/ Vault/).tap();
  await expect(screen.getByText("Vault", { exact: false }).first()).toBeVisible();
});
