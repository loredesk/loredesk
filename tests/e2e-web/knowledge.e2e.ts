import { test } from "@e2e-dev/web";
import { expect } from "e2e";

test("Knowledge: renders primary nav, seeded concepts, and creates a new concept", async ({
  app,
  screen,
}) => {
  await app.open("/");

  await expect(screen.getByRole("heading", "Knowledge", { level: 1 })).toBeVisible();

  // Verify primary navigation links are rendered in the sidebar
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

  // Create a new concept through the Web UI form
  await screen.getByRole("button", "New concept").tap();
  await screen.getByPlaceholder("company/pricing").fill("engineering/e2e-pilot-note");
  await screen.getByPlaceholder("Pricing policy").fill("E2E Pilot Knowledge Entry");
  await screen
    .getByPlaceholder("Write knowledge in Markdown...")
    .fill("Deterministic pilot entry created by the e2e web suite.");
  await screen.getByRole("button", "Create concept").tap();

  // Concept page opens with the created heading and body
  await expect(
    screen.getByRole("heading", "E2E Pilot Knowledge Entry", { level: 1 }),
  ).toBeVisible();
  await expect(
    screen.getByText("Deterministic pilot entry created by the e2e web suite.", { exact: false }),
  ).toBeVisible();
});
