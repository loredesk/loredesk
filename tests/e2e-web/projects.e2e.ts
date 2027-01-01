import { test } from "@e2e-dev/web";
import { expect } from "e2e";

test("Projects: creates a project, opens its detail page, and lists it on /projects", async ({
  app,
  screen,
}) => {
  await app.open("/projects");

  await expect(screen.getByRole("heading", "Projects", { level: 1 })).toBeVisible();

  await screen.getByRole("button", "New project").tap();
  await screen.getByPlaceholder("customer-portal-v2").fill("e2e-pilot-project");
  await screen.getByPlaceholder("Customer portal v2").fill("E2E Pilot Project");
  await screen
    .getByPlaceholder("Describe the project goal...")
    .fill("Deterministic browser pilot for Loredesk Web UI.");
  await screen.getByRole("button", "Create project").tap();

  // Creating a project opens its detail page directly
  await expect(screen.getByRole("heading", "E2E Pilot Project", { level: 1 })).toBeVisible();
  await expect(screen.getByRole("tablist", "Project view")).toBeVisible();

  // Return to /projects and verify the new project appears in the list
  await app.open("/projects");
  await expect(screen.getByText("E2E Pilot Project", { exact: false }).first()).toBeVisible();
});
