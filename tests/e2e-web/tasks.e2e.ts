import { test } from "@e2e-dev/web";
import { expect } from "e2e";

test("Tasks: renders tabs, creates a task assigned to human:local, and reflects it in Needs you", async ({
  app,
  screen,
}) => {
  // Seed a deterministic task via the isolated server REST API
  const createRes = await fetch(`${app.baseUrl}/api/v1/tasks`, {
    method: "POST",
    headers: {
      Origin: app.baseUrl,
      "Content-Type": "application/json",
      "x-loredesk-actor": "agent:e2e-pilot",
    },
    body: JSON.stringify({
      title: "E2E Pilot: review deterministic web test suite",
      body: "Verify Needs you tab and sidebar badge consistency.",
      assignee: "human:local",
    }),
  });
  expect(createRes.status).toBe(201);

  await app.open("/tasks");

  await expect(screen.getByRole("heading", "My tasks", { level: 1 })).toBeVisible();

  const tablist = screen.getByRole("tablist", "Task views");
  await expect(tablist.getByRole("tab", /Needs you/)).toBeVisible();
  await expect(tablist.getByRole("tab", /Waiting on agents/)).toBeVisible();
  await expect(tablist.getByRole("tab", /Created by me/)).toBeVisible();
  await expect(tablist.getByRole("tab", /Done/)).toBeVisible();
  await expect(tablist.getByRole("tab", /All/)).toBeVisible();

  // Seeded task appears in Needs you
  await expect(
    screen.getByText("E2E Pilot: review deterministic web test suite", { exact: false }).first(),
  ).toBeVisible();

  // Search filter narrows down to the seeded task
  await screen
    .getByLabel("Search tasks by ID or title")
    .fill("review deterministic web test suite");
  await expect(
    screen.getByText("E2E Pilot: review deterministic web test suite", { exact: false }).first(),
  ).toBeVisible();

  // Clear search and switch to All tab — task appears in list and detail heading
  await screen.getByRole("button", "Clear search").tap();
  await tablist.getByRole("tab", /All/).tap();
  await expect(
    screen.getByRole("heading", "E2E Pilot: review deterministic web test suite"),
  ).toBeVisible();
});
