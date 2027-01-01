import assert from "node:assert/strict";
import { test } from "@e2e-dev/web";
import { expect } from "e2e";
import { completeTask, seedProject, seedTask, uid } from "./_helpers.js";

test("Tasks: all 5 tabs, filters (project/__none__/status/assignee/priority), URL sync, and ?selected= edge cases", async ({
  app,
  browser,
  screen,
}) => {
  const tag = uid("flt");
  const projSlug = uid("flt-proj");
  await seedProject(app.baseUrl, {
    slug: projSlug,
    title: `Filter Proj ${projSlug}`,
    goal: "Test task filters and URL sync.",
  });
  const projectId = `projects/${projSlug}`;

  const inProj = await seedTask(
    app.baseUrl,
    {
      title: `InProj High ${tag}`,
      body: "Assigned to human:local in project.",
      project: projectId,
      assignee: "human:local",
      priority: 1,
    },
    "agent:e2e-worker",
  );
  await seedTask(
    app.baseUrl,
    {
      title: `NoProj Low ${tag}`,
      body: "No project assigned, created by human:local.",
      assignee: "agent:e2e-worker",
      priority: 3,
    },
    "human:local",
  );
  const doneTask = await seedTask(
    app.baseUrl,
    {
      title: `Done Item ${tag}`,
      body: "Completed task.",
      assignee: "human:local",
    },
    "agent:e2e-worker",
  );
  const doneRes = await completeTask(app.baseUrl, doneTask.id, "Finished.", "human:local");
  assert.equal(doneRes.status, 200);

  await app.open("/tasks");
  const tablist = screen.getByRole("tablist", "Task views");
  await expect(tablist.getByRole("tab", /Needs you/)).toBeVisible();
  await expect(tablist.getByRole("tab", /Waiting on agents/)).toBeVisible();
  await expect(tablist.getByRole("tab", /Created by me/)).toBeVisible();
  await expect(tablist.getByRole("tab", /Done/)).toBeVisible();
  await expect(tablist.getByRole("tab", /All/)).toBeVisible();

  await tablist.getByRole("tab", /Waiting on agents/).tap();
  await expect(screen.getByText(`NoProj Low ${tag}`, { exact: false }).first()).toBeVisible();

  await tablist.getByRole("tab", /Created by me/).tap();
  await expect(screen.getByText(`NoProj Low ${tag}`, { exact: false }).first()).toBeVisible();

  await tablist.getByRole("tab", /Done/).tap();
  await screen.getByLabel("Search tasks by ID or title").fill(`Done Item ${tag}`);
  await expect(screen.getByText(`Done Item ${tag}`, { exact: false }).first()).toBeVisible();
  await screen.getByRole("button", "Clear search").tap();

  await tablist.getByRole("tab", /All/).tap();

  // Filter by project = (No project) [__none__] and priority = Low [3], verify URL sync across reload
  await screen.getByLabel("Filter by project").selectOption("(No project)");
  await screen.getByLabel("Filter by priority").selectOption("Low");
  await expect(screen.getByText(`NoProj Low ${tag}`, { exact: false }).first()).toBeVisible();

  const filteredUrl = await browser.url();
  assert.ok(filteredUrl.includes("project=__none__"));
  assert.ok(filteredUrl.includes("priority=3"));

  await browser.reload();
  await expect(screen.getByText(`NoProj Low ${tag}`, { exact: false }).first()).toBeVisible();

  // Filter by specific project, status, and priority
  await screen.getByLabel("Filter by project").selectOption(`Filter Proj ${projSlug}`);
  await screen.getByLabel("Filter by status").selectOption("Open");
  await screen.getByLabel("Filter by priority").selectOption("High");
  await expect(screen.getByText(`InProj High ${tag}`, { exact: false }).first()).toBeVisible();

  // ?selected=<nonexistent> -> "Task not found"
  await app.open("/tasks?tab=all&selected=tasks/does-not-exist-99999");
  await expect(screen.getByRole("heading", "Task not found")).toBeVisible();

  // ?selected=<id> for task outside active filters -> banner + Clear filters reveals it
  await app.open(`/tasks?tab=all&project=__none__&selected=${encodeURIComponent(inProj.id)}`);
  await expect(screen.getByRole("heading", `InProj High ${tag}`)).toBeVisible();
  await expect(screen.getByRole("button", "Clear filters").first()).toBeVisible();
  await screen.getByRole("button", "Clear filters").first().tap();
  const afterClearUrl = await browser.url();
  assert.ok(!afterClearUrl.includes("project=__none__"));
  await expect(screen.getByText(`InProj High ${tag}`, { exact: false }).first()).toBeVisible();
});

test("Tasks: pagination (Load more) on >110 tasks and 1:1 sidebar badge vs Needs you consistency", async ({
  app,
  browser,
  screen,
}) => {
  const tag = uid("page");
  const batch: Promise<unknown>[] = [];
  for (let i = 1; i <= 110; i++) {
    batch.push(
      seedTask(
        app.baseUrl,
        {
          title: `Bulk ${tag} #${String(i).padStart(3, "0")}`,
          body: "Pagination seed task.",
          assignee: "agent:bulk-worker",
        },
        "agent:bulk-worker",
      ),
    );
    if (batch.length === 10) {
      await Promise.all(batch.splice(0, batch.length));
    }
  }
  if (batch.length > 0) await Promise.all(batch);

  for (let i = 1; i <= 3; i++) {
    await seedTask(
      app.baseUrl,
      {
        title: `NeedsYou ${tag} #${i}`,
        body: "Needs human attention.",
        assignee: "human:local",
      },
      "agent:bulk-worker",
    );
  }

  await app.open("/tasks");
  const tablist = screen.getByRole("tablist", "Task views");
  await expect(tablist.getByRole("tab", /Needs you/)).toBeVisible();

  const counts = await browser.evaluate<{ tabNum: number; navNum: number }>(`(() => {
    const tab = Array.from(document.querySelectorAll('[role="tab"]')).find((el) =>
      el.textContent?.includes("Needs you"),
    );
    const nav = document.querySelector('nav[aria-label="Primary navigation"]');
    const link = nav?.querySelector('a[href="/tasks"]');
    const tabNum = Number(tab?.textContent?.match(/\\d+/)?.[0] ?? "-1");
    const navNum = Number(link?.textContent?.match(/\\d+/)?.[0] ?? "-2");
    return { tabNum, navNum };
  })()`);
  assert.ok(counts.tabNum >= 3);
  assert.equal(counts.navNum, counts.tabNum);

  await tablist.getByRole("tab", /All/).tap();
  const loadMoreBtn = screen.getByRole("button", "Load more");
  await expect(loadMoreBtn).toBeVisible();

  const countExpr = `(() => {
    const text = document.body.textContent ?? "";
    const matches = text.match(/Bulk ${tag} #\\d{3}/g) ?? [];
    return { total: matches.length, unique: new Set(matches).size };
  })()`;

  const before = await browser.evaluate<{ total: number; unique: number }>(countExpr);
  assert.ok(before.total > 0);

  const respPromise = browser.waitForResponse(
    (res) => res.url.includes("/api/v1/tasks") && res.request.method === "GET",
  );
  await loadMoreBtn.tap();
  await respPromise;

  await expect(screen.getByText(`Bulk ${tag} #001`, { exact: false }).first()).toBeVisible();
  const after = await browser.evaluate<{ total: number; unique: number }>(countExpr);

  assert.ok(after.total > before.total);
  assert.ok(after.unique >= 110);
});
