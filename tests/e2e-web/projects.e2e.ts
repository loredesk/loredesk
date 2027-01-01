import assert from "node:assert/strict";
import { test } from "@e2e-dev/web";
import { expect } from "e2e";
import { seedProject, seedTask, uid } from "./_helpers.js";

test("Projects: create, inspect empty state, assign tasks, and list on /projects", async ({
  app,
  browser,
  screen,
}) => {
  const slug = uid("proj");
  const title = `Project ${slug}`;

  await app.open("/projects");
  await expect(screen.getByRole("heading", "Projects", { level: 1 })).toBeVisible();

  await screen.getByRole("button", "New project").tap();
  await screen.getByPlaceholder("customer-portal-v2").fill(slug);
  await screen.getByPlaceholder("Customer portal v2").fill(title);
  await screen
    .getByPlaceholder("Describe the project goal...")
    .fill("Deterministic E2E project description.");
  await screen.getByRole("button", "Create project").tap();

  // Opens detail page directly with empty state (0 tasks)
  await expect(screen.getByRole("heading", title, { level: 1 })).toBeVisible();
  await expect(screen.getByRole("tablist", "Project view")).toBeVisible();
  await expect(screen.getByText(/No tasks|0 tasks|Add a task/i).first()).toBeVisible();

  const taskA = await seedTask(app.baseUrl, {
    title: `Alpha task ${slug}`,
    body: "High priority project work.",
    project: `projects/${slug}`,
    assignee: "human:local",
    priority: 1,
  });
  const taskB = await seedTask(app.baseUrl, {
    title: `Beta task ${slug}`,
    body: "Low priority project work.",
    project: `projects/${slug}`,
    assignee: "agent:builder",
    priority: 3,
  });
  assert.ok(taskA.id);
  assert.ok(taskB.id);

  await browser.reload();
  await expect(screen.getByText(`Alpha task ${slug}`, { exact: false }).first()).toBeVisible();
  await expect(screen.getByText(`Beta task ${slug}`, { exact: false }).first()).toBeVisible();

  await app.open("/projects");
  await expect(screen.getByText(title, { exact: false }).first()).toBeVisible();
});

test("Projects: edit project concept metadata and verify persistence", async ({ app, screen }) => {
  const slug = uid("edit-proj");
  const initialTitle = `Edit Project ${slug}`;
  const updatedTitle = `Updated Project ${slug}`;

  await seedProject(app.baseUrl, {
    slug,
    title: initialTitle,
    goal: "Initial project goal.",
  });

  await app.open(`/concepts/projects/${slug}?edit=1`);
  await expect(screen.getByText(`projects/${slug}`, { exact: false }).first()).toBeVisible();

  await screen.getByLabel("Title").fill(updatedTitle);
  await screen.getByRole("button", /Save \(v2\)/).tap();
  await expect(screen.getByRole("heading", updatedTitle, { level: 1 })).toBeVisible();

  await app.open(`/projects/${slug}`);
  await expect(screen.getByRole("heading", updatedTitle, { level: 1 })).toBeVisible();
});
