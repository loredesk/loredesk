import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@loredesk/client";
import { type Browser, chromium } from "playwright-core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  type PackedCli,
  packLoredeskCli,
  runNpx,
  type StartedServer,
  startPackedServer,
} from "./helpers.js";

const CHROME_CANDIDATES = [
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
] as const;

const CHROME_LAUNCH_ARGS = [
  "--no-sandbox",
  "--use-angle=swiftshader",
  "--enable-unsafe-swiftshader",
  "--ignore-gpu-blocklist",
];

function findChromeExecutable(): string | undefined {
  const fromEnv = process.env.LOREDESK_E2E_CHROME?.trim();
  if (fromEnv) {
    if (!existsSync(fromEnv)) {
      throw new Error(`LOREDESK_E2E_CHROME points to a non-existent executable: ${fromEnv}`);
    }
    return fromEnv;
  }
  for (const candidate of CHROME_CANDIDATES) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

async function getBrowserStorageItem(
  page: { evaluate: <T, A>(fn: (arg: A) => T, arg: A) => Promise<T> },
  kind: "sessionStorage" | "localStorage",
  key: string,
): Promise<string | null> {
  return page.evaluate(
    ({ storageKind, storageKey }) => {
      const storage = (
        globalThis as unknown as Record<string, { getItem: (k: string) => string | null }>
      )[storageKind];
      return storage ? storage.getItem(storageKey) : null;
    },
    { storageKind: kind, storageKey: key },
  );
}

const chromeExecutable = findChromeExecutable();
const skipBrowserSuite =
  chromeExecutable === undefined && process.env.LOREDESK_E2E_SKIP_BROWSER === "1";

const describeUi = skipBrowserSuite ? describe.skip : describe;

describeUi("loredesk Web UI browser e2e", () => {
  let packed: PackedCli | undefined;
  let browser: Browser | undefined;
  const testCleanups: (() => Promise<void>)[] = [];

  beforeAll(async () => {
    if (!chromeExecutable) {
      throw new Error(
        `No system Chrome/Chromium binary found (checked LOREDESK_E2E_CHROME and ${CHROME_CANDIDATES.join(", ")}). Install Chrome/Chromium, set LOREDESK_E2E_CHROME, or set LOREDESK_E2E_SKIP_BROWSER=1 to skip browser UI e2e tests.`,
      );
    }
    packed = await packLoredeskCli("loredesk-ui-e2e-pack-");
    browser = await chromium.launch({
      executablePath: chromeExecutable,
      headless: true,
      args: CHROME_LAUNCH_ARGS,
    });
  }, 180_000);

  afterEach(async () => {
    while (testCleanups.length > 0) {
      await testCleanups.pop()?.();
    }
  });

  afterAll(async () => {
    await browser?.close();
    await packed?.cleanup();
  });

  it("renders UI without login, answers a blocking human task in My tasks, and displays concept and history pages", async () => {
    if (!packed || !browser) {
      throw new Error("Expected packed CLI and browser to be initialized in beforeAll");
    }

    const workDir = await mkdtemp(join(tmpdir(), "loredesk-ui-e2e-work-"));
    testCleanups.push(() => rm(workDir, { recursive: true, force: true }));
    const dbPath = join(workDir, "business.db");

    // Seed desk using the packed CLI's business template
    const initOut = runNpx(
      packed.tarball,
      ["init", "--template", "business", "--db", dbPath, "--json"],
      { cwd: workDir, env: packed.npxEnv },
    );
    const initJson = JSON.parse(initOut) as { template: string; conceptsImported: number };
    expect(initJson.template).toBe("business");
    expect(initJson.conceptsImported).toBeGreaterThanOrEqual(10);

    // Start packed server in local mode (no login) on an ephemeral port
    const server: StartedServer = await startPackedServer(packed.tarball, dbPath, {
      cwd: workDir,
      env: packed.npxEnv,
    });
    testCleanups.push(() => server.stop());

    // Agent side: write a note, create an agent task, and create a blocking human task
    const agentClient = createClient({ baseUrl: server.url, actor: "agent:sales" });
    const writeLog = "record enterprise renewal context";
    await agentClient.write({
      id: "clients/renewal-notes",
      type: "Note",
      title: "Enterprise Renewal Notes",
      body: "Customer requested a 15% multi-year discount. See [Pricing Policy](../company/pricing-policy.md).",
      log: writeLog,
    });

    const agentTaskTitle = "Send enterprise renewal contract";
    const agentTask = await agentClient.taskCreate({
      title: agentTaskTitle,
      body: "Finalize and send renewal contract once discount is approved.",
      project: "projects/acme-q1-deal",
      assignee: "agent:sales",
    });

    const humanTaskTitle = "Approve 15% enterprise renewal discount";
    const humanTask = await agentClient.taskCreate({
      title: humanTaskTitle,
      body: "Exceeds 10% cap in [Pricing Policy](../company/pricing-policy.md). Approve 15% for 2-year term?",
      project: "projects/acme-q1-deal",
      assignee: "human:owner",
      blocks: agentTask.id,
      priority: 1,
    });
    expect(humanTask.blocked_parent).toBe(agentTask.id);

    const beforeTasks = await agentClient.listTasks({ assignee: "agent:sales" });
    const blockedAgentTask = beforeTasks.tasks.find((t) => t.id === agentTask.id);
    expect(blockedAgentTask?.state).toBe("blocked");

    const beforeOrient = await agentClient.orient();
    expect(beforeOrient.my_open_tasks.map((t) => t.id)).not.toContain(agentTask.id);
    const cursorBeforeAnswer = beforeOrient.inbox_cursor;

    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    testCleanups.push(() => context.close());
    const page = await context.newPage();

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => {
      pageErrors.push(err.message);
    });

    // (a) Open root URL without ?as and without login: app renders cleanly with nav and heading
    await page.goto(`${server.url}/`, { waitUntil: "domcontentloaded" });
    await page.getByRole("heading", { level: 1, name: "Knowledge" }).waitFor({ state: "visible" });
    expect(await page.getByLabel("Actor token").count()).toBe(0);
    const primaryNav = page.getByRole("navigation", { name: "Primary navigation" });
    await primaryNav.getByRole("link", { name: /My tasks/ }).waitFor({ state: "visible" });
    await primaryNav.getByRole("link", { name: "Knowledge" }).waitFor({ state: "visible" });
    await primaryNav.getByRole("link", { name: "History" }).waitFor({ state: "visible" });
    await page.getByText("Acting as human:local").waitFor({ state: "visible" });

    // (b) Open My tasks as human:owner and verify the waiting human task appears
    await page.goto(`${server.url}/tasks?as=human:owner`, { waitUntil: "domcontentloaded" });
    await page.getByRole("heading", { level: 1, name: "My tasks" }).waitFor({ state: "visible" });
    const waitingTaskButton = page.getByRole("button", { name: new RegExp(humanTaskTitle) });
    await waitingTaskButton.waitFor({ state: "visible" });
    await waitingTaskButton.click();

    await page
      .getByRole("heading", { level: 2, name: humanTaskTitle })
      .waitFor({ state: "visible" });

    // (c) Submit the human decision and answer note through UI controls
    const answerNote = "Approved 15% for 2-year prepaid commitment.";
    await page.getByText("Approve", { exact: true }).click();
    await page.getByLabel("Note for the agent").fill(answerNote);
    await page.getByRole("button", { name: "Send answer" }).click();

    const statusBanner = page.getByRole("status");
    await statusBanner.waitFor({ state: "visible" });
    expect(await statusBanner.textContent()).toContain("Answered");
    expect(await statusBanner.textContent()).toContain("unblocked");

    // Verify through the agent REST client: human task done + answer recorded,
    // agent task unblocked and ready, and agent inbox contains the answer
    const humanTaskConcept = await agentClient.readConcept(humanTask.id);
    expect(humanTaskConcept.task?.state).toBe("done");
    expect(humanTaskConcept.task?.result).toContain("Approve");
    expect(humanTaskConcept.task?.result).toContain(answerNote);

    const afterTasks = await agentClient.listTasks({ assignee: "agent:sales" });
    const unblockedAgentTask = afterTasks.tasks.find((t) => t.id === agentTask.id);
    expect(unblockedAgentTask?.state).toBe("open");
    expect(unblockedAgentTask?.ready).toBe(true);

    const afterOrient = await agentClient.orient();
    expect(afterOrient.my_open_tasks.map((t) => t.id)).toContain(agentTask.id);

    const agentInbox = await agentClient.inbox({ since: cursorBeforeAnswer });
    const doneEvent = agentInbox.events.find(
      (ev) => ev.kind === "task.done" && ev.concept_id === humanTask.id,
    );
    expect(doneEvent).toBeDefined();
    expect(doneEvent?.actor).toBe("human:owner");
    expect(doneEvent?.summary).toContain("Approve");
    expect(doneEvent?.summary).toContain(answerNote);

    const unblockedEvent = agentInbox.events.find(
      (ev) => ev.kind === "task.unblocked" && ev.concept_id === agentTask.id,
    );
    expect(unblockedEvent).toBeDefined();

    // (d) Open a concept page and assert title + body render; open History and assert entries appear
    await page.goto(`${server.url}/concepts/company/pricing-policy`, {
      waitUntil: "domcontentloaded",
    });
    await page
      .getByRole("heading", { level: 1, name: "Pricing and Discount Policy" })
      .waitFor({ state: "visible" });
    await page.getByText(/Up to 10% off list price/).waitFor({ state: "visible" });
    await page.getByText(/Net-14 from invoice date/).waitFor({ state: "visible" });
    await page.locator(".prop-key", { hasText: "Reads" }).waitFor({ state: "visible" });
    expect(await page.locator(".prop-key", { hasText: "Salience" }).count()).toBe(0);

    await page
      .getByRole("navigation", { name: "Primary navigation" })
      .getByRole("link", { name: "History" })
      .click();
    await page.getByRole("heading", { level: 1, name: "History" }).waitFor({ state: "visible" });
    await page.getByText(`update task ${humanTask.id}`).waitFor({ state: "visible" });
    await page.getByText(`create task: ${humanTaskTitle}`).waitFor({ state: "visible" });
    await page.getByText(writeLog).waitFor({ state: "visible" });

    expect(consoleErrors, `Unexpected console errors: ${consoleErrors.join("\n")}`).toEqual([]);
    expect(pageErrors, `Unexpected page errors: ${pageErrors.join("\n")}`).toEqual([]);
  }, 60_000);

  it("prompts for a Bearer token in --require-token mode, rejects invalid tokens, loads desk data with a valid token, and supports sign out", async () => {
    if (!packed || !browser) {
      throw new Error("Expected packed CLI and browser to be initialized in beforeAll");
    }

    const workDir = await mkdtemp(join(tmpdir(), "loredesk-ui-token-e2e-work-"));
    testCleanups.push(() => rm(workDir, { recursive: true, force: true }));
    const dbPath = join(workDir, "business-token.db");

    runNpx(packed.tarball, ["init", "--template", "business", "--db", dbPath, "--json"], {
      cwd: workDir,
      env: packed.npxEnv,
    });

    const actorOut = runNpx(
      packed.tarball,
      ["actor", "add", "human:owner", "--print-token", "--db", dbPath, "--json"],
      { cwd: workDir, env: packed.npxEnv },
    );
    const actorJson = JSON.parse(actorOut) as { id: string; token?: string };
    expect(actorJson.id).toBe("human:owner");
    expect(actorJson.token).toMatch(/^ld_/);
    const validToken = actorJson.token as string;

    const server: StartedServer = await startPackedServer(packed.tarball, dbPath, {
      cwd: workDir,
      env: packed.npxEnv,
      extraArgs: ["--require-token"],
    });
    testCleanups.push(() => server.stop());
    expect(server.banner).toContain("Auth:     token (Bearer token required)");

    const shotsDir = process.env.LOREDESK_E2E_SHOTS_DIR?.trim();
    if (shotsDir) {
      await mkdir(shotsDir, { recursive: true });
    }

    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    testCleanups.push(() => context.close());
    const page = await context.newPage();

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => {
      pageErrors.push(err.message);
    });

    // (a) Opening the UI without a stored token shows the token prompt and zero desk data
    await page.goto(`${server.url}/`, { waitUntil: "domcontentloaded" });
    await page
      .getByRole("heading", { level: 1, name: "Sign in with an actor token" })
      .waitFor({ state: "visible" });
    await page.getByLabel("Actor token").waitFor({ state: "visible" });
    expect(await page.getByRole("navigation", { name: "Primary navigation" }).count()).toBe(0);
    expect(await page.getByRole("heading", { level: 1, name: "Knowledge" }).count()).toBe(0);
    expect(await page.getByText("Pricing and Discount Policy").count()).toBe(0);
    // Initial load only calls /api/v1/health so there should be no 401 console errors yet
    expect(consoleErrors).toEqual([]);

    if (shotsDir) {
      await page.screenshot({ path: join(shotsDir, "token-prompt.png"), fullPage: true });
    }

    // (b) Entering an invalid token shows an unauthorized error and keeps desk data hidden
    await page.getByLabel("Actor token").fill("ld_invalid_token_value");
    await page.getByRole("button", { name: "Continue" }).click();
    const errorAlert = page.getByRole("alert");
    await errorAlert.waitFor({ state: "visible" });
    expect(await errorAlert.textContent()).toMatch(/Unauthorized/i);
    expect(await page.getByRole("navigation", { name: "Primary navigation" }).count()).toBe(0);
    expect(await getBrowserStorageItem(page, "sessionStorage", "loredesk.token")).toBeNull();

    // Clear expected 401 console error from the intentional invalid-token attempt
    consoleErrors.length = 0;

    // (c) Entering the valid token loads desk data as the authenticated actor
    await page.getByLabel("Actor token").fill(validToken);
    await page.getByRole("button", { name: "Continue" }).click();

    await page.getByRole("heading", { level: 1, name: "Knowledge" }).waitFor({ state: "visible" });
    await page.getByText("Acting as human:owner").waitFor({ state: "visible" });
    await page.getByText("Loredesk · token").waitFor({ state: "visible" });
    // Wait for template folders and open tasks to render before capturing screenshot
    await page.getByText("company/", { exact: true }).first().waitFor({ state: "visible" });
    await page.getByText("Approve 12% discount for ACME").first().waitFor({ state: "visible" });

    if (shotsDir) {
      await page.screenshot({ path: join(shotsDir, "token-loaded.png"), fullPage: true });
    }

    // Token is kept only in sessionStorage — never in the URL or localStorage
    expect(page.url()).not.toContain(validToken);
    expect(await getBrowserStorageItem(page, "sessionStorage", "loredesk.token")).toBe(validToken);
    expect(await getBrowserStorageItem(page, "localStorage", "loredesk.token")).toBeNull();

    // Actor switcher is disabled/hidden in token mode
    expect(await page.getByTitle("Switch acting actor").count()).toBe(0);

    // Navigate to My tasks and verify template task loads under Bearer auth
    await page
      .getByRole("navigation", { name: "Primary navigation" })
      .getByRole("link", { name: /My tasks/ })
      .click();
    await page.getByRole("heading", { level: 1, name: "My tasks" }).waitFor({ state: "visible" });
    await page.getByText("Approve 12% discount for ACME").first().waitFor({ state: "visible" });
    expect(page.url()).not.toContain(validToken);

    // Navigate to a concept page and verify template concept renders
    await page.goto(`${server.url}/concepts/company/pricing-policy`, {
      waitUntil: "domcontentloaded",
    });
    await page
      .getByRole("heading", { level: 1, name: "Pricing and Discount Policy" })
      .waitFor({ state: "visible" });
    await page.getByText(/Up to 10% off list price/).waitFor({ state: "visible" });
    expect(page.url()).not.toContain(validToken);

    // Sign out clears sessionStorage and returns to the token entry screen
    await page.getByRole("button", { name: "Sign out" }).click();
    await page
      .getByRole("heading", { level: 1, name: "Sign in with an actor token" })
      .waitFor({ state: "visible" });
    expect(await getBrowserStorageItem(page, "sessionStorage", "loredesk.token")).toBeNull();
    expect(await page.getByRole("navigation", { name: "Primary navigation" }).count()).toBe(0);

    expect(consoleErrors, `Unexpected console errors: ${consoleErrors.join("\n")}`).toEqual([]);
    expect(pageErrors, `Unexpected page errors: ${pageErrors.join("\n")}`).toEqual([]);
  }, 60_000);

  it("renders read-only public desk UI in --public-read mode with banner, zero write controls, and optional token sign-in", async () => {
    if (!packed || !browser) {
      throw new Error("Expected packed CLI and browser to be initialized in beforeAll");
    }

    const workDir = await mkdtemp(join(tmpdir(), "loredesk-ui-public-read-e2e-"));
    testCleanups.push(() => rm(workDir, { recursive: true, force: true }));
    const dbPath = join(workDir, "business-public-read.db");

    runNpx(packed.tarball, ["init", "--template", "business", "--db", dbPath, "--json"], {
      cwd: workDir,
      env: packed.npxEnv,
    });
    const actorOut = runNpx(
      packed.tarball,
      ["actor", "add", "human:owner", "--print-token", "--db", dbPath, "--json"],
      { cwd: workDir, env: packed.npxEnv },
    );
    const actorJson = JSON.parse(actorOut) as { id: string; token?: string };
    const validToken = actorJson.token as string;

    const server: StartedServer = await startPackedServer(packed.tarball, dbPath, {
      cwd: workDir,
      env: packed.npxEnv,
      extraArgs: ["--public-read"],
    });
    testCleanups.push(() => server.stop());

    // Seed a draft concept with the valid token to confirm it stays hidden in the anonymous UI
    const authedClient = createClient({ baseUrl: server.url, token: validToken });
    await authedClient.write({
      id: "internal/hidden-draft",
      type: "Note",
      title: "Top Secret Draft",
      body: "Do not show this draft publicly.",
      status: "draft",
    });

    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    testCleanups.push(() => context.close());
    const page = await context.newPage();

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => {
      pageErrors.push(err.message);
    });

    // (a) Opens directly into read-only Knowledge view without forcing token login
    await page.goto(`${server.url}/`, { waitUntil: "domcontentloaded" });
    await page.getByRole("heading", { level: 1, name: "Knowledge" }).waitFor({ state: "visible" });
    const banner = page.getByTestId("public-read-banner");
    await banner.waitFor({ state: "visible" });
    expect(await banner.textContent()).toContain("Read-only public desk");
    expect(await page.getByLabel("Actor token").count()).toBe(0);

    // Home page hides write controls and draft toggles, and excludes draft-only sections
    await page.getByText("company/", { exact: true }).first().waitFor({ state: "visible" });
    expect(await page.getByText("internal/", { exact: true }).count()).toBe(0);
    expect(await page.getByRole("button", { name: "New concept" }).count()).toBe(0);
    expect(await page.getByText("Include drafts").count()).toBe(0);
    expect(await page.getByTitle("Switch acting actor").count()).toBe(0);

    // (b) Concept page renders published content with no Edit / Restore / Tag controls
    await page.goto(`${server.url}/concepts/company/pricing-policy`, {
      waitUntil: "domcontentloaded",
    });
    await page
      .getByRole("heading", { level: 1, name: "Pricing and Discount Policy" })
      .waitFor({ state: "visible" });
    await page.getByTestId("public-read-banner").waitFor({ state: "visible" });
    expect(await page.getByRole("button", { name: "Edit" }).count()).toBe(0);
    expect(await page.getByRole("button", { name: "Tag current state" }).count()).toBe(0);
    expect(await page.getByRole("button", { name: /^Restore v/ }).count()).toBe(0);

    // (c) Tasks page shows tasks read-only with no decision form or comment form
    await page.goto(`${server.url}/tasks`, { waitUntil: "domcontentloaded" });
    await page.getByRole("heading", { level: 1, name: "Tasks" }).waitFor({ state: "visible" });
    await page.getByText("Approve 12% discount for ACME").first().waitFor({ state: "visible" });
    expect(await page.getByRole("button", { name: "Send answer" }).count()).toBe(0);
    expect(await page.getByRole("button", { name: "Reassign" }).count()).toBe(0);
    expect(await page.getByRole("button", { name: "Comment" }).count()).toBe(0);

    // (d) Projects & History hide New project, Add task, Tag current state, and Revert
    await page.goto(`${server.url}/projects`, { waitUntil: "domcontentloaded" });
    await page.getByRole("heading", { level: 1, name: "Projects" }).waitFor({ state: "visible" });
    expect(await page.getByRole("button", { name: "New project" }).count()).toBe(0);

    await page.goto(`${server.url}/history`, { waitUntil: "domcontentloaded" });
    await page.getByRole("heading", { level: 1, name: "History" }).waitFor({ state: "visible" });
    expect(await page.getByRole("button", { name: "Tag current state" }).count()).toBe(0);
    // Use exact match so the lowercase "revert" kind filter tab does not match the "Revert" action button
    expect(await page.getByRole("button", { name: "Revert", exact: true }).count()).toBe(0);

    // Graph page hides the Drafts toggle
    await page.goto(`${server.url}/graph`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("explore-node-count").waitFor({ state: "visible" });
    expect(await page.getByLabel("Drafts").count()).toBe(0);

    // (e) Clicking "Sign in" opens token login, and authenticating restores full write UI
    await page.getByTestId("public-read-banner").getByRole("button", { name: "Sign in" }).click();
    await page
      .getByRole("heading", { level: 1, name: "Sign in with an actor token" })
      .waitFor({ state: "visible" });
    await page.getByLabel("Actor token").fill(validToken);
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByRole("button", { name: "Sign out" }).waitFor({ state: "visible" });
    expect(await page.getByTestId("public-read-banner").count()).toBe(0);

    await page
      .getByRole("navigation", { name: "Primary navigation" })
      .getByRole("link", { name: "Knowledge" })
      .click();
    await page.getByRole("heading", { level: 1, name: "Knowledge" }).waitFor({ state: "visible" });
    expect(await page.getByTestId("public-read-banner").count()).toBe(0);
    await page.getByRole("button", { name: "New concept" }).waitFor({ state: "visible" });
    await page.getByText("Acting as human:owner").waitFor({ state: "visible" });

    // Signing out returns cleanly to the read-only public desk
    await page.getByRole("button", { name: "Sign out" }).click();
    await page.getByTestId("public-read-banner").waitFor({ state: "visible" });
    expect(await page.getByRole("button", { name: "New concept" }).count()).toBe(0);

    expect(consoleErrors, `Unexpected console errors: ${consoleErrors.join("\n")}`).toEqual([]);
    expect(pageErrors, `Unexpected page errors: ${pageErrors.join("\n")}`).toEqual([]);
  }, 60_000);
  it("hides salience in the Explore graph view (inspector tile, node-size option and help text)", async () => {
    if (!packed || !browser) {
      throw new Error("Expected packed CLI and browser to be initialized in beforeAll");
    }

    const workDir = await mkdtemp(join(tmpdir(), "loredesk-ui-graph-salience-e2e-"));
    testCleanups.push(() => rm(workDir, { recursive: true, force: true }));
    const dbPath = join(workDir, "business-graph.db");

    runNpx(packed.tarball, ["init", "--template", "business", "--db", dbPath, "--json"], {
      cwd: workDir,
      env: packed.npxEnv,
    });
    const server: StartedServer = await startPackedServer(packed.tarball, dbPath, {
      cwd: workDir,
      env: packed.npxEnv,
    });
    testCleanups.push(() => server.stop());

    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    testCleanups.push(() => context.close());
    const page = await context.newPage();

    // Help text (no node selected)
    await page.goto(`${server.url}/graph`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("explore-node-count").waitFor({ state: "visible" });
    await page.getByText("Concept inspector").waitFor({ state: "visible" });
    expect((await page.locator("body").innerText()).toLowerCase()).not.toContain("salience");

    // Node-size options
    const sizeOptions = await page.locator("#explore-size-by option").allTextContents();
    expect(sizeOptions.map((t) => t.trim())).toEqual(["Reads", "Degree (links)"]);
    expect(await page.locator("#explore-size-by").inputValue()).toBe("reads");

    // Inspector tiles of a selected node
    await page.goto(`${server.url}/graph?select=${encodeURIComponent("company/pricing-policy")}`, {
      waitUntil: "domcontentloaded",
    });
    await page.locator(".inspector-tile-label", { hasText: "Reads" }).waitFor({ state: "visible" });
    expect(await page.locator(".inspector-tile-label", { hasText: /salience/i }).count()).toBe(0);
    expect((await page.locator("body").innerText()).toLowerCase()).not.toContain("salience");
  }, 60_000);

  it("shows a formatted error instead of loading or empty states when API calls return 429", async () => {
    if (!packed || !browser) {
      throw new Error("Expected packed CLI and browser to be initialized in beforeAll");
    }

    const workDir = await mkdtemp(join(tmpdir(), "loredesk-ui-429-e2e-"));
    testCleanups.push(() => rm(workDir, { recursive: true, force: true }));
    const dbPath = join(workDir, "business-429.db");

    runNpx(packed.tarball, ["init", "--template", "business", "--db", dbPath, "--json"], {
      cwd: workDir,
      env: packed.npxEnv,
    });
    const server: StartedServer = await startPackedServer(packed.tarball, dbPath, {
      cwd: workDir,
      env: packed.npxEnv,
    });
    testCleanups.push(() => server.stop());

    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    testCleanups.push(() => context.close());
    const page = await context.newPage();

    // Force a 429 with Retry-After: 7 on the given API path prefix.
    const rateLimit = async (pattern: string) => {
      await page.route(pattern, (route) =>
        route.fulfill({
          status: 429,
          contentType: "application/json",
          headers: { "retry-after": "7" },
          body: JSON.stringify({ error: { code: "RATE_LIMITED", message: "Too many requests" } }),
        }),
      );
    };
    const expected = "Too many requests, retry in 7s";

    // Explore graph: error instead of "Loading desk graph..."
    await rateLimit("**/api/v1/graph?*");
    await rateLimit("**/api/v1/graph");
    await page.goto(`${server.url}/graph`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("explore-graph-error").waitFor({ state: "visible" });
    expect(await page.getByTestId("explore-graph-error").innerText()).toContain(expected);
    expect(await page.getByText("Loading desk graph...").count()).toBe(0);
    await page.unrouteAll();

    // Tasks list: error instead of "0 tasks" / empty list
    await rateLimit("**/api/v1/tasks?*");
    await rateLimit("**/api/v1/tasks");
    await page.goto(`${server.url}/tasks`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("tasks-load-error").waitFor({ state: "visible" });
    expect(await page.getByTestId("tasks-load-error").innerText()).toContain(expected);
    const tasksBody = await page.locator("body").innerText();
    expect(tasksBody).not.toContain("No tasks in this view.");
    expect(tasksBody).not.toContain("No open tasks assigned to");
    expect(await page.locator(".tasks-subline").innerText()).toContain("Tasks unavailable");
    const taskTabCounts = (await page.locator(".underline-tab-count").allInnerTexts()).map((t) =>
      t.trim(),
    );
    expect(taskTabCounts.length).toBeGreaterThan(0);
    for (const countText of taskTabCounts) {
      expect(countText).toBe("–");
      expect(countText).not.toContain("0");
    }
    await page.unrouteAll();

    // Home: orient 429 must not render empty sections / tasks / changes
    await rateLimit("**/api/v1/orient*");
    await page.goto(`${server.url}/`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("home-sections-error").waitFor({ state: "visible" });
    const homeBody = await page.locator("body").innerText();
    expect(homeBody).toContain(expected);
    expect(homeBody).not.toContain("No sections yet.");
    expect(homeBody).not.toContain("No changes recorded yet.");
    expect(homeBody).not.toContain("No open tasks assigned to");
    await page.unrouteAll();

    // Home search: error instead of "No matching concepts."
    await rateLimit("**/api/v1/search?*");
    await page.goto(`${server.url}/?q=pricing`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("home-search-error").waitFor({ state: "visible" });
    expect(await page.getByTestId("home-search-error").innerText()).toContain(expected);
    expect(await page.locator("body").innerText()).not.toContain("No matching concepts.");
    await page.unrouteAll();

    // Home folder concepts: error instead of "No concepts in this section."
    await rateLimit("**/api/v1/concepts?*");
    await page.goto(`${server.url}/?under=company`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("home-folder-error").waitFor({ state: "visible" });
    expect(await page.getByTestId("home-folder-error").innerText()).toContain(expected);
    expect(await page.locator("body").innerText()).not.toContain("No concepts in this section.");
    await page.unrouteAll();

    // Projects list
    await rateLimit("**/api/v1/projects*");
    await page.goto(`${server.url}/projects`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("projects-load-error").waitFor({ state: "visible" });
    const projectsCount = (await page.getByTestId("projects-count").innerText()).trim();
    expect(projectsCount).toContain("–");
    expect(projectsCount).not.toContain("0");
    expect(await page.locator("body").innerText()).toContain(expected);
    expect(await page.locator("body").innerText()).not.toContain("No projects yet.");
    await page.unrouteAll();

    // History list
    await rateLimit("**/api/v1/changes?*");
    await rateLimit("**/api/v1/changes");
    await page.goto(`${server.url}/history`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("history-load-error").waitFor({ state: "visible" });
    expect(await page.locator("body").innerText()).toContain(expected);
    expect(await page.locator("body").innerText()).not.toContain("No changes recorded yet.");
    await page.unrouteAll();
  }, 120_000);

  it("shows the concept salience bar once 3 committed sleeps have updated salience", async () => {
    if (!packed || !browser) {
      throw new Error("Expected packed CLI and browser to be initialized in beforeAll");
    }

    const workDir = await mkdtemp(join(tmpdir(), "loredesk-ui-salience-e2e-work-"));
    testCleanups.push(() => rm(workDir, { recursive: true, force: true }));
    const dbPath = join(workDir, "salience.db");

    runNpx(packed.tarball, ["init", "--template", "business", "--db", dbPath, "--json"], {
      cwd: workDir,
      env: packed.npxEnv,
    });
    runNpx(
      packed.tarball,
      ["actor", "add", "agent:night", "--role", "sleeper", "--db", dbPath, "--json"],
      { cwd: workDir, env: packed.npxEnv },
    );

    const server: StartedServer = await startPackedServer(packed.tarball, dbPath, {
      cwd: workDir,
      env: packed.npxEnv,
    });
    testCleanups.push(() => server.stop());

    const sleeperClient = createClient({ baseUrl: server.url, actor: "agent:night" });

    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    testCleanups.push(() => context.close());
    const page = await context.newPage();

    // Fresh desk: salience bar stays hidden
    await page.goto(`${server.url}/concepts/company/pricing-policy`, {
      waitUntil: "domcontentloaded",
    });
    await page.locator(".prop-key", { hasText: "Reads" }).waitFor({ state: "visible" });
    expect(await page.locator(".prop-key", { hasText: "Salience" }).count()).toBe(0);

    // Run 3 committed sleeps that each effectively update salience
    for (const [idx, val] of [0.64, 0.76, 0.87].entries()) {
      await sleeperClient.write({
        id: `notes/salience-work-${idx + 1}`,
        type: "Note",
        body: `Work before sleep #${idx + 1}.`,
      });
      const started = await sleeperClient.sleepBegin({ lease_seconds: 600 });
      const applied = await sleeperClient.sleepApply({
        sleep_id: started.sleep_id,
        ops: [{ op: "salience", id: "company/pricing-policy", value: val }],
      });
      expect(applied.rejected).toEqual([]);
      const ended = await sleeperClient.sleepEnd({
        sleep_id: started.sleep_id,
        commit: true,
        summary: `Salience sleep #${idx + 1}`,
      });
      expect(ended.change_id).toBeDefined();
    }

    // Reload concept page: salience bar now appears with value 0.87 and width 87%
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator(".prop-key", { hasText: "Salience" }).waitFor({ state: "visible" });
    const salienceRow = page.locator(".prop-row", { hasText: "Salience" });
    expect(await salienceRow.innerText()).toContain("0.87");
    const fillStyle = await salienceRow.locator(".salience-fill").getAttribute("style");
    expect(fillStyle).toContain("width: 87%");
  }, 60_000);

  it("supports switching graph modes (last-night, health + fix, agent-view, heat) on /graph", async () => {
    if (!packed || !browser) {
      throw new Error("Expected packed CLI and browser to be initialized in beforeAll");
    }

    const workDir = await mkdtemp(join(tmpdir(), "loredesk-ui-graph-modes-e2e-"));
    testCleanups.push(() => rm(workDir, { recursive: true, force: true }));
    const dbPath = join(workDir, "graph-modes.db");

    runNpx(packed.tarball, ["init", "--template", "business", "--db", dbPath, "--json"], {
      cwd: workDir,
      env: packed.npxEnv,
    });
    runNpx(
      packed.tarball,
      ["actor", "add", "agent:night", "--role", "sleeper", "--db", dbPath, "--json"],
      { cwd: workDir, env: packed.npxEnv },
    );
    runNpx(packed.tarball, ["actor", "add", "agent:sales", "--db", dbPath, "--json"], {
      cwd: workDir,
      env: packed.npxEnv,
    });
    runNpx(
      packed.tarball,
      ["acl", "set", "agent:sales", "decisions/", "none", "--db", dbPath, "--json"],
      { cwd: workDir, env: packed.npxEnv },
    );

    const server: StartedServer = await startPackedServer(packed.tarball, dbPath, {
      cwd: workDir,
      env: packed.npxEnv,
    });
    testCleanups.push(() => server.stop());

    const ownerClient = createClient({ baseUrl: server.url, actor: "human:owner" });
    const sleeperClient = createClient({ baseUrl: server.url, actor: "agent:night" });

    // Create an orphan concept to fix in Health mode
    await ownerClient.write({
      id: "notes/standalone-orphan",
      type: "Note",
      title: "Standalone Orphan Note",
      body: "An unlinked note waiting for a link.",
    });

    // Run one committed sleep so Last night mode has data
    const started = await sleeperClient.sleepBegin({ lease_seconds: 600 });
    await sleeperClient.sleepApply({
      sleep_id: started.sleep_id,
      ops: [{ op: "salience", id: "company/pricing-policy", value: 0.88, why: "core policy" }],
    });
    await sleeperClient.sleepEnd({
      sleep_id: started.sleep_id,
      commit: true,
      summary: "Graph modes E2E sleep",
    });

    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    testCleanups.push(() => context.close());
    const page = await context.newPage();

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.goto(`${server.url}/graph`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("explore-node-count").waitFor({ state: "visible" });

    // 1. Switch to Last night mode
    await page.getByTestId("graph-mode-last-night").click();
    await page.getByTestId("graph-last-night-panel").waitFor({ state: "visible" });
    await page
      .getByTestId("graph-last-night-panel")
      .getByText("company/pricing-policy")
      .first()
      .waitFor({ state: "visible" });
    expect(page.url()).toContain("mode=last-night");
    expect(await page.getByTestId("graph-last-night-panel").innerText()).toContain(
      "company/pricing-policy",
    );

    // 2. Switch to Health mode and archive the orphan via the Fix button
    await page.getByTestId("graph-mode-health").click();
    await page.getByTestId("graph-health-panel").waitFor({ state: "visible" });
    expect(page.url()).toContain("mode=health");
    const orphanCard = page.getByTestId("health-orphan-notes/standalone-orphan");
    await orphanCard.waitFor({ state: "visible" });
    await orphanCard.getByRole("button", { name: "Archive" }).click();
    await page.getByTestId("health-fix-feedback").waitFor({ state: "visible" });
    expect(await page.getByTestId("health-fix-feedback").innerText()).toContain(
      "Archived notes/standalone-orphan",
    );

    // 3. Switch to Agent view mode and inspect agent:sales ACL
    await page.getByTestId("graph-mode-agent-view").click();
    await page.getByTestId("graph-agent-view-panel").waitFor({ state: "visible" });
    expect(page.url()).toContain("mode=agent-view");
    await page.locator("#graph-agent-actor-select").selectOption("agent:sales");
    await page
      .getByTestId("agent-view-none-count")
      .filter({ hasNotText: /^0$/ })
      .waitFor({ state: "visible" });

    // 4. Switch to Heat mode and toggle window
    await page.getByTestId("graph-mode-heat").click();
    await page.getByTestId("graph-heat-panel").waitFor({ state: "visible" });
    expect(page.url()).toContain("mode=heat");
    const heat7dResponse = page.waitForResponse(
      (res) => res.url().includes("/api/v1/graph/heat") && res.url().includes("window=7d"),
    );
    await page.getByTestId("heat-window-7d").click();
    await heat7dResponse;
    await page
      .getByTestId("graph-heat-panel")
      .getByText("Hottest concepts")
      .waitFor({ state: "visible" });
    expect(await page.getByTestId("graph-heat-panel").innerText()).toContain("Hottest concepts");

    // 5. Switch back to Explore mode -> ?mode param removed
    await page.getByTestId("graph-mode-explore").click();
    expect(page.url()).not.toContain("mode=");

    expect(consoleErrors, `Unexpected console errors: ${consoleErrors.join("\n")}`).toEqual([]);
    expect(pageErrors, `Unexpected page errors: ${pageErrors.join("\n")}`).toEqual([]);
  }, 60_000);

  it("supports Projects planning: collapse all + persistence, filters, inline date editor, Roadmap view, and mobile/desktop visual invariants", async () => {
    if (!packed || !browser) {
      throw new Error("Expected packed CLI and browser to be initialized in beforeAll");
    }

    const workDir = await mkdtemp(join(tmpdir(), "loredesk-ui-planning-e2e-"));
    testCleanups.push(() => rm(workDir, { recursive: true, force: true }));
    const dbPath = join(workDir, "planning.db");

    runNpx(packed.tarball, ["init", "--db", dbPath, "--json"], {
      cwd: workDir,
      env: packed.npxEnv,
    });

    const server: StartedServer = await startPackedServer(packed.tarball, dbPath, {
      cwd: workDir,
      env: packed.npxEnv,
    });
    testCleanups.push(() => server.stop());

    const postJson = async <T>(path: string, body: unknown): Promise<T> => {
      const res = await fetch(`${server.url}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-loredesk-actor": "human:patryk",
        },
        body: JSON.stringify(body),
      });
      expect(res.ok, `POST ${path} failed (${res.status})`).toBe(true);
      return (await res.json()) as T;
    };

    await postJson("/api/v1/projects", {
      slug: "om-data-plane",
      title: "OM Data Plane",
      goal: "Unified data plane planning project.",
      kinds: ["epic", "story", "task"],
    });

    const ep1 = await postJson<{ id: string }>("/api/v1/tasks", {
      title: "Ingestion & Connector Pipeline",
      body: "Explicit epic range",
      project: "projects/om-data-plane",
      kind: "epic",
      priority: 0,
      tags: ["ingestion"],
      start_date: "2026-12-08",
      due_date: "2026-12-28",
    });
    const ep2 = await postJson<{ id: string }>("/api/v1/tasks", {
      title: "Tenant Isolation & ACL",
      body: "Derived epic range from child tasks",
      project: "projects/om-data-plane",
      kind: "epic",
      priority: 1,
      tags: ["security"],
    });

    const overdueTask = await postJson<{ id: string }>("/api/v1/tasks", {
      title: "Approve Shopify OAuth scopes",
      body: "Needs human approval",
      project: "projects/om-data-plane",
      kind: "task",
      parent: ep1.id,
      assignee: "human:patryk",
      priority: 0,
      tags: ["security", "ingestion"],
      due_date: "2025-01-15",
    });
    await postJson<{ id: string }>("/api/v1/tasks", {
      title: "Backfill worker checkpointing",
      body: "Scheduled range task",
      project: "projects/om-data-plane",
      kind: "task",
      parent: ep1.id,
      assignee: "agent:kowal",
      priority: 1,
      tags: ["ingestion"],
      start_date: "2026-12-15",
      due_date: "2026-12-26",
    });
    await postJson<{ id: string }>("/api/v1/tasks", {
      title: "Row-level tenant migration",
      body: "Derived child schedule",
      project: "projects/om-data-plane",
      kind: "task",
      parent: ep2.id,
      assignee: "agent:kowal",
      priority: 1,
      tags: ["security"],
      start_date: "2026-12-14",
      due_date: "2027-01-05",
    });
    const unscheduledTask = await postJson<{ id: string }>("/api/v1/tasks", {
      title: "Cold-storage archival retention policy",
      body: "No dates yet",
      project: "projects/om-data-plane",
      kind: "task",
      parent: ep2.id,
      assignee: "agent:probierz",
      priority: 3,
      tags: ["ops"],
    });

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    testCleanups.push(() => context.close());
    const page = await context.newPage();

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.goto(`${server.url}/projects/om-data-plane`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("project-filter-bar").waitFor({ state: "visible" });
    await page.getByTestId(`tree-task-${overdueTask.id}`).waitFor({ state: "visible" });

    // 1. Collapse all / Expand all + localStorage persistence + [ / ] shortcuts
    await page.getByTestId("project-collapse-all-btn").click();
    expect(await page.getByTestId("project-collapse-all-btn").innerText()).toContain("Expand all");
    expect(await page.getByTestId(`tree-task-${overdueTask.id}`).isVisible()).toBe(false);
    const storedCollapse = await getBrowserStorageItem(
      page,
      "localStorage",
      "loredesk:project-collapse:projects/om-data-plane",
    );
    expect(storedCollapse).toContain(ep1.id);

    // 2. Active filter temporarily auto-expands matching epics and restores collapsed state on Clear filters
    await page.getByTestId("project-filter-overdue").click();
    await page.getByTestId(`tree-task-${overdueTask.id}`).waitFor({ state: "visible" });
    expect(await page.getByTestId("project-filter-summary").innerText()).toContain(
      "Showing 1 of 4 tasks across 1 epic",
    );
    await page.getByTestId("project-filter-clear").click();
    expect(await page.getByTestId(`tree-task-${overdueTask.id}`).isVisible()).toBe(false);

    // Keyboard shortcut ']' expands all
    await page.keyboard.press("]");
    await page.getByTestId(`tree-task-${unscheduledTask.id}`).waitFor({ state: "visible" });

    // 3. Inline date editor validation + PATCH save
    await page.getByTestId(`date-chip-${unscheduledTask.id}`).click();
    await page.getByTestId(`date-popover-${unscheduledTask.id}`).waitFor({ state: "visible" });
    await page.getByTestId("date-editor-start").fill("2026-12-28");
    await page.getByTestId("date-editor-due").fill("2026-12-20");
    await page.getByTestId("date-editor-save").click();
    await page.getByTestId("date-editor-error").waitFor({ state: "visible" });
    expect(await page.getByTestId("date-editor-error").innerText()).toContain(
      "Start date must be on or before due date",
    );

    const patchPromise = page.waitForResponse(
      (res) => res.request().method() === "PATCH" && res.url().includes("/api/v1/tasks/"),
    );
    await page.getByTestId("date-editor-start").fill("2026-12-22");
    await page.getByTestId("date-editor-due").fill("2026-12-30");
    await page.getByTestId("date-editor-save").click();
    const patchRes = await patchPromise;
    expect(patchRes.ok()).toBe(true);
    await page
      .getByTestId(`date-chip-${unscheduledTask.id}`)
      .filter({ hasText: "Dec 22 → Dec 30" })
      .waitFor({ state: "visible" });

    // Clear dates back so Unscheduled tray is exercised in Roadmap view
    await page.getByTestId(`date-chip-${unscheduledTask.id}`).click();
    await page.getByTestId("date-editor-clear").click();
    await page
      .getByTestId(`date-chip-${unscheduledTask.id}`)
      .filter({ hasText: "+ Date" })
      .waitFor({ state: "visible" });

    // 4. Switch to Roadmap view (?view=roadmap), verify zoom, Today, and Unscheduled tray
    await page.getByTestId("project-view-roadmap").click();
    await page.getByTestId("project-roadmap-view").waitFor({ state: "visible" });
    expect(page.url()).toContain("view=roadmap");
    await page.getByTestId("roadmap-desktop-shell").waitFor({ state: "visible" });
    await page.getByTestId("roadmap-summary-strip").waitFor({ state: "visible" });
    await page.getByTestId("roadmap-unscheduled-card").waitFor({ state: "visible" });
    expect(await page.getByTestId("roadmap-unscheduled-card").innerText()).toContain(
      "Cold-storage archival retention policy",
    );
    await page.getByTestId("roadmap-zoom-months").click();
    await page.getByTestId("roadmap-zoom-quarters").click();
    await page.getByTestId("roadmap-zoom-weeks").click();

    // Verify 0 box-shadow & 0 gradients across the project detail page
    const visualAudit = await page.evaluate(() => {
      type DomEl = {
        querySelector: (s: string) => DomEl | null;
        querySelectorAll: (s: string) => Iterable<DomEl>;
      };
      const g = globalThis as unknown as {
        document: DomEl;
        getComputedStyle: (el: DomEl) => { boxShadow: string; backgroundImage: string };
      };
      const root = g.document.querySelector(".project-detail-page");
      if (!root) return { shadowCount: -1, gradientCount: -1 };
      let shadowCount = 0;
      let gradientCount = 0;
      for (const el of [root, ...root.querySelectorAll("*")]) {
        const cs = g.getComputedStyle(el);
        if (cs.boxShadow && cs.boxShadow !== "none") shadowCount += 1;
        if (cs.backgroundImage && /gradient\(/i.test(cs.backgroundImage)) gradientCount += 1;
      }
      return { shadowCount, gradientCount };
    });
    expect(visualAudit).toEqual({ shadowCount: 0, gradientCount: 0 });

    // 5. Mobile 390x844 check (Roadmap + Tree): zero horizontal overflow and >= 44px touch targets
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByTestId("roadmap-mobile-list").waitFor({ state: "visible" });
    const mobileRoadmapOverflow = await page.evaluate(() => {
      const g = globalThis as unknown as {
        document: { documentElement: { scrollWidth: number } };
        innerWidth: number;
      };
      return g.document.documentElement.scrollWidth <= g.innerWidth;
    });
    expect(mobileRoadmapOverflow).toBe(true);

    await page.getByTestId("project-view-tree").click();
    await page.getByTestId(`tree-epic-${ep1.id}`).waitFor({ state: "visible" });
    const mobileTreeAudit = await page.evaluate(() => {
      type DomRectEl = {
        tagName: string;
        className: string;
        getBoundingClientRect: () => { width: number; height: number };
      };
      const g = globalThis as unknown as {
        document: {
          documentElement: { scrollWidth: number };
          querySelectorAll: (s: string) => Iterable<DomRectEl>;
        };
        innerWidth: number;
      };
      const noOverflow = g.document.documentElement.scrollWidth <= g.innerWidth;
      const smallControls: string[] = [];
      const selectors = [
        ".project-detail-page .btn",
        ".project-detail-page .segmented-item",
        ".project-detail-page .filter-input",
        ".project-detail-page .filter-select",
        ".project-detail-page .filter-pill",
        ".project-detail-page .tree-toggle",
        ".project-detail-page button.date-chip",
      ];
      for (const el of g.document.querySelectorAll(selectors.join(", "))) {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) continue;
        if (rect.height < 43.5) {
          smallControls.push(`${el.tagName}.${el.className}: ${rect.height.toFixed(1)}px`);
        }
      }
      return { noOverflow, smallControls };
    });
    expect(mobileTreeAudit).toEqual({ noOverflow: true, smallControls: [] });

    expect(consoleErrors, `Unexpected console errors: ${consoleErrors.join("\n")}`).toEqual([]);
    expect(pageErrors, `Unexpected page errors: ${pageErrors.join("\n")}`).toEqual([]);
  }, 60_000);
});
