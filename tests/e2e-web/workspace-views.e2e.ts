import assert from "node:assert/strict";
import { test } from "@e2e-dev/web";
import { expect } from "e2e";
import { apiJson, seedConcept, uid } from "./_helpers.js";

test("Workspace views: Graph + filter tree, Agents, History, and Morning brief (/sleep empty + populated)", async ({
  app,
  browser,
  screen,
}) => {
  const tag = uid("ws");

  await app.open("/sleep");
  await expect(screen.getByRole("heading", "No brief yet", { level: 1 })).toBeVisible();

  const conceptSlug = `engineering/${tag}`;
  await seedConcept(app.baseUrl, conceptSlug, {
    title: `Sleep Seed ${tag}`,
    body: "Concept to trigger a deterministic sleep brief entry.",
  });

  const sleeper = "agent:e2e-sleeper";
  const proposalId = `sleep/proposals/${tag}`;
  const proposalTitle = `Flag ${conceptSlug} stale`;

  const startSleep = await apiJson<{ sleep_id?: number }>(app.baseUrl, "/api/v1/sleeps", {
    method: "POST",
    actor: sleeper,
    body: {},
  });
  if (startSleep.status !== 201 || typeof startSleep.data?.sleep_id !== "number") {
    throw new Error(
      `Morning brief seed failed to begin sleep (${startSleep.status}): ${JSON.stringify(startSleep.data)}`,
    );
  }
  const sleepId = startSleep.data.sleep_id;

  const applySleep = await apiJson<{ rejected?: unknown[] }>(
    app.baseUrl,
    `/api/v1/sleeps/${sleepId}`,
    {
      method: "PATCH",
      actor: sleeper,
      body: {
        ops: [
          {
            op: "propose",
            id: proposalId,
            proposal_kind: "stale",
            targets: [conceptSlug],
            title: proposalTitle,
            body: "Deterministic Morning brief proposal for the Web UI e2e suite.",
            why: "Seeded so /sleep renders a populated pending brief.",
          },
        ],
      },
    },
  );
  if (applySleep.status !== 200 || (applySleep.data?.rejected?.length ?? 0) > 0) {
    throw new Error(
      `Morning brief seed failed to apply proposal (${applySleep.status}): ${JSON.stringify(applySleep.data)}`,
    );
  }

  const endSleep = await apiJson(app.baseUrl, `/api/v1/sleeps/${sleepId}`, {
    method: "PATCH",
    actor: sleeper,
    body: {
      end: { commit: true, summary: `Deterministic sleep summary ${tag}` },
    },
  });
  if (endSleep.status !== 200) {
    throw new Error(
      `Morning brief seed failed to commit sleep (${endSleep.status}): ${JSON.stringify(endSleep.data)}`,
    );
  }

  const brief = await apiJson<{
    counts?: { pending?: number };
    proposals?: Array<{ title?: string }>;
  }>(app.baseUrl, "/api/v1/sleep/brief?status=pending", { actor: "human:local" });
  if (brief.status !== 200 || (brief.data?.counts?.pending ?? 0) < 1) {
    throw new Error(
      `Morning brief seed produced no pending proposals (${brief.status}): ${JSON.stringify(brief.data)}`,
    );
  }

  await app.open("/sleep");
  await expect(screen.getByRole("heading", proposalTitle, { level: 2 })).toBeVisible();
  await expect(screen.getByText("pending", { exact: false }).first()).toBeVisible();

  // Graph view + filter tree interaction
  await app.open("/graph");
  await expect(browser.locator('[role="tree"]').first()).toBeVisible();
  const firstTreeItem = browser
    .locator('[role="tree"] [role="treeitem"] input[type="checkbox"], [role="tree"] button')
    .first();
  if ((await firstTreeItem.count()) > 0) {
    await firstTreeItem.tap();
  }

  // Agents view (Overview + Waiting chains tabs)
  await app.open("/agents");
  await expect(screen.getByRole("heading", "Agents", { level: 1 })).toBeVisible();
  const coordTabs = screen.getByRole("tablist", "Coordination view");
  await expect(coordTabs.getByRole("tab", /Overview/)).toBeVisible();
  await coordTabs.getByRole("tab", /Waiting chains/i).tap();
  await coordTabs.getByRole("tab", /Overview/).tap();

  // History view reflects recent mutations
  await app.open("/history");
  await expect(screen.getByRole("heading", "History", { level: 1 })).toBeVisible();
  await expect(screen.getByText(/c-\d+/).first()).toBeVisible();
});

test("Theme toggle (light/dark persistence) and mobile viewport responsiveness (390x844, 0px overflow)", async ({
  app,
  browser,
  screen,
}) => {
  await app.open("/");
  await expect(screen.getByRole("heading", "Knowledge", { level: 1 })).toBeVisible();

  await screen
    .getByRole("button", /Dark theme|Switch to dark theme/i)
    .first()
    .tap();
  const darkState = await browser.evaluate<{ stored: string | null; attr: string | null }>(
    `(() => ({
      stored: window.localStorage.getItem("loredesk.theme"),
      attr: document.documentElement.getAttribute("data-theme"),
    }))()`,
  );
  assert.equal(darkState.stored, "dark");
  assert.equal(darkState.attr, "dark");

  await browser.reload();
  const afterReloadDark = await browser.evaluate<string | null>(
    'document.documentElement.getAttribute("data-theme")',
  );
  assert.equal(afterReloadDark, "dark");

  await screen
    .getByRole("button", /Light theme|Switch to light theme/i)
    .first()
    .tap();
  const lightAttr = await browser.evaluate<string | null>(
    'document.documentElement.getAttribute("data-theme")',
  );
  assert.equal(lightAttr, "light");

  // Mobile viewport (390x844): 0px horizontal overflow & mobile nav works
  await browser.setViewport({ width: 390, height: 844 });
  for (const route of ["/", "/tasks", "/projects", "/settings"]) {
    await app.open(route);
    const overflow = await browser.evaluate<{ scrollWidth: number; innerWidth: number }>(
      `(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }))()`,
    );
    assert.ok(overflow.scrollWidth <= overflow.innerWidth);
  }

  await app.open("/");
  await screen.getByRole("button", "Open navigation menu").first().tap();
  await expect(screen.getByRole("button", "Close navigation menu").first()).toBeVisible();
  await screen.getByRole("button", "Close navigation menu").first().tap();
});
