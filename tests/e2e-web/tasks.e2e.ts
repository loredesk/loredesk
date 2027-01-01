import assert from "node:assert/strict";
import { test } from "@e2e-dev/web";
import { expect } from "e2e";
import { apiJson, completeTask, patchTask, seedProject, seedTask, uid } from "./_helpers.js";

test("Tasks: full lifecycle (open -> claimed -> blocked -> propose_done -> done -> reopen) and cancelled", async ({
  app,
  browser,
  screen,
}) => {
  const tag = uid("lifecycle");
  const title = `Lifecycle ${tag}`;

  const created = await seedTask(app.baseUrl, {
    title,
    body: "Exercise full task state machine.",
    assignee: "human:local",
  });

  await app.open(`/tasks?tab=all&selected=${encodeURIComponent(created.id)}`);
  await expect(screen.getByRole("heading", title)).toBeVisible();

  // 2. Claim via UI
  await screen.getByRole("button", "Claim").tap();
  await expect(screen.getByText(/Claimed t-/)).toBeVisible();

  // 3. Create a blocking human-decision task (blocks: created.id) -> created transitions to blocked
  const blocker = await seedTask(
    app.baseUrl,
    {
      title: `Blocker for ${tag}`,
      body: "Human decision needed to unblock parent task.",
      assignee: "human:local",
      blocks: created.id,
    },
    "human:local",
  );
  await browser.reload();
  await expect(screen.getByRole("heading", title)).toBeVisible();
  await expect(screen.getByText(/blocked/i).first()).toBeVisible();

  // Complete blocker -> automatically unblocks created
  const unblockRes = await completeTask(
    app.baseUrl,
    blocker.id,
    "Decision approved.",
    "human:local",
  );
  assert.equal(unblockRes.status, 200);

  // 4. Agent proposes closure (propose_done) -> human approves in UI -> done
  const proposeRes = await apiJson(
    app.baseUrl,
    `/api/v1/tasks/${encodeURIComponent(created.id)}/propose-closure`,
    {
      method: "POST",
      actor: "agent:e2e-worker",
      body: { result: "Implemented and verified all checks." },
    },
  );
  assert.equal(proposeRes.status, 200);

  await browser.reload();
  await expect(
    screen.getByText("Implemented and verified all checks.", { exact: false }).first(),
  ).toBeVisible();
  const approveRespPromise = browser.waitForResponse(
    (res) => res.url.includes("/approve-closure") && res.request.method === "POST",
  );
  await screen.getByRole("button", "Approve").first().tap();
  const approveResp = await approveRespPromise;
  assert.equal(approveResp.status, 200);

  // 5. Reopen done task via API and verify UI shows reopened activity
  const reopenRes = await patchTask(app.baseUrl, created.id, { state: "open" }, "human:local");
  assert.equal(reopenRes.status, 200);
  await browser.reload();
  await expect(screen.getByRole("heading", title)).toBeVisible();
  await expect(screen.getByText(/reopened this task/i).first()).toBeVisible();

  // 6. Terminal cancelled state via UI
  const cancelTask = await seedTask(app.baseUrl, {
    title: `Cancelable ${tag}`,
    body: "Will be cancelled.",
    assignee: "human:local",
  });
  await app.open(`/tasks?tab=all&selected=${encodeURIComponent(cancelTask.id)}`);
  await expect(screen.getByRole("heading", `Cancelable ${tag}`)).toBeVisible();
  await screen.getByRole("button", "Cancel task").tap();
  await expect(screen.getByText(/Cancelled t-/)).toBeVisible();
});

test("Tasks: comments section increments Comments (N) count and persists across reload", async ({
  app,
  browser,
  screen,
}) => {
  const tag = uid("comments");
  const created = await seedTask(app.baseUrl, {
    title: `Comments ${tag}`,
    body: "Verify comment posting and counter.",
    assignee: "human:local",
  });

  await app.open(`/tasks?tab=all&selected=${encodeURIComponent(created.id)}`);
  await expect(screen.getByRole("heading", `Comments ${tag}`)).toBeVisible();

  const commentBox = screen.getByLabel("Add a comment");
  await commentBox.fill(`First comment ${tag}`);
  await screen
    .getByRole("button", /Comment|Post|Send/i)
    .last()
    .tap();
  await expect(screen.getByText(`First comment ${tag}`, { exact: false })).toBeVisible();

  await commentBox.fill(`Second comment ${tag}`);
  await screen
    .getByRole("button", /Comment|Post|Send/i)
    .last()
    .tap();
  await expect(screen.getByText(`Second comment ${tag}`, { exact: false })).toBeVisible();

  await browser.reload();
  await expect(screen.getByText(`First comment ${tag}`, { exact: false })).toBeVisible();
  await expect(screen.getByText(`Second comment ${tag}`, { exact: false })).toBeVisible();

  await app.open("/tasks");
  await expect(screen.getByText("Comments (2)", { exact: false }).first()).toBeVisible();
});

test("Tasks: subtasks / epic cascading parent reopen and task reorder", async ({ app, screen }) => {
  const tag = uid("epic");
  const projSlug = uid("order-proj");
  await seedProject(app.baseUrl, {
    slug: projSlug,
    title: `Order Project ${projSlug}`,
    goal: "Verify subtasks, reorder, and cascading parent reopen.",
    kinds: ["epic", "task"],
  });
  const projectId = `projects/${projSlug}`;

  const parent = await seedTask(app.baseUrl, {
    title: `Parent Epic ${tag}`,
    body: "Parent epic for cascading reopen.",
    project: projectId,
    kind: "epic",
    assignee: "human:local",
  });
  const childA = await seedTask(app.baseUrl, {
    title: `Subtask A ${tag}`,
    body: "First subtask.",
    project: projectId,
    parent: parent.id,
    assignee: "human:local",
  });
  const childB = await seedTask(app.baseUrl, {
    title: `Subtask B ${tag}`,
    body: "Second subtask.",
    project: projectId,
    parent: parent.id,
    assignee: "human:local",
  });

  const reorderRes = await apiJson(app.baseUrl, "/api/v1/tasks/reorder", {
    method: "POST",
    actor: "human:local",
    body: {
      task_ids: [childB.id, childA.id],
    },
  });
  assert.equal(reorderRes.status, 200);

  // Complete childA and childB -> parent epic auto-completes to done
  for (const id of [childA.id, childB.id]) {
    const doneRes = await completeTask(app.baseUrl, id, "Done in test.", "human:local");
    assert.equal(doneRes.status, 200);
  }
  const parentDone = await apiJson<{ state: string }>(
    app.baseUrl,
    `/api/v1/tasks/${encodeURIComponent(parent.id)}`,
  );
  assert.equal(parentDone.status, 200);
  assert.equal(parentDone.data.state, "done");

  // Reopen childA -> parent must cascade-reopen to open
  const reopenChild = await patchTask(app.baseUrl, childA.id, { state: "open" }, "human:local");
  assert.equal(reopenChild.status, 200);

  const parentAfter = await apiJson<{ state: string }>(
    app.baseUrl,
    `/api/v1/tasks/${encodeURIComponent(parent.id)}`,
  );
  assert.equal(parentAfter.status, 200);
  assert.equal(parentAfter.data.state, "open");

  await app.open(`/tasks?tab=all&selected=${encodeURIComponent(parent.id)}`);
  await expect(screen.getByRole("heading", `Parent Epic ${tag}`)).toBeVisible();
  await expect(screen.getByText(/reopened/i).first()).toBeVisible();

  await app.open(`/projects/${projSlug}`);
  await expect(screen.getByText(`Subtask A ${tag}`, { exact: false }).first()).toBeVisible();
  await expect(screen.getByText(`Subtask B ${tag}`, { exact: false }).first()).toBeVisible();
});
