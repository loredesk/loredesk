import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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

const UTC_DAY_MS = 86_400_000;
const SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

/** UTC calendar date matching the desk default (no timezone configured). */
function utcTodayIsoDate(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

function addUtcCalendarDays(iso: string, days: number): string {
  const ms = Date.parse(`${iso}T00:00:00.000Z`);
  return new Date(ms + days * UTC_DAY_MS).toISOString().slice(0, 10);
}

/** Mirrors `formatScheduleShortDate` so chip assertions stay valid across years. */
function formatScheduleChipDate(iso: string, referenceYear: number): string {
  const year = Number(iso.slice(0, 4));
  const month = Number(iso.slice(5, 7));
  const day = iso.slice(8, 10);
  const base = `${SHORT_MONTHS[month - 1] ?? ""} ${day}`;
  return year !== referenceYear ? `${base}, ${year}` : base;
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
    const targetCard = page.getByTestId("inbox-card").filter({ hasText: humanTaskTitle }).first();
    await targetCard.waitFor({ state: "visible" });
    await targetCard
      .getByRole("heading", { level: 2, name: humanTaskTitle })
      .waitFor({ state: "visible" });

    // (c) Submit the human decision and answer note through the inline reply composer
    const answerNote = "Approved 15% for 2-year prepaid commitment.";
    await targetCard.getByRole("button", { name: /^Answer/ }).click();
    await targetCard.locator("textarea").fill(answerNote);
    await targetCard.getByRole("button", { name: /^Send & unblock/ }).click();

    const statusBanner = page.getByTestId("inbox-toast");
    await statusBanner.waitFor({ state: "visible" });
    expect(await statusBanner.textContent()).toContain("Answer sent");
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

    // Keep overdue vs upcoming fixtures relative to UTC today so this e2e
    // stays deterministic after the original hardcoded December 2026 dates.
    const today = utcTodayIsoDate();
    const todayYear = Number(today.slice(0, 4));
    const epicStart = addUtcCalendarDays(today, -12);
    const epicDue = addUtcCalendarDays(today, 8);
    const overdueDue = addUtcCalendarDays(today, -14);
    const scheduledStart = addUtcCalendarDays(today, -5);
    const scheduledDue = addUtcCalendarDays(today, 6);
    const derivedStart = addUtcCalendarDays(today, -6);
    const derivedDue = addUtcCalendarDays(today, 16);
    const invalidStart = addUtcCalendarDays(today, 8);
    const invalidDue = today;
    const editorStart = addUtcCalendarDays(today, 2);
    const editorDue = addUtcCalendarDays(today, 10);
    const editorChipLabel = `${formatScheduleChipDate(editorStart, todayYear)} → ${formatScheduleChipDate(editorDue, todayYear)}`;

    const ep1 = await postJson<{ id: string }>("/api/v1/tasks", {
      title: "Ingestion & Connector Pipeline",
      body: "Explicit epic range",
      project: "projects/om-data-plane",
      kind: "epic",
      priority: 0,
      tags: ["ingestion"],
      start_date: epicStart,
      due_date: epicDue,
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
      due_date: overdueDue,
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
      start_date: scheduledStart,
      due_date: scheduledDue,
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
      start_date: derivedStart,
      due_date: derivedDue,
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
    await page.getByTestId("date-editor-start").fill(invalidStart);
    await page.getByTestId("date-editor-due").fill(invalidDue);
    await page.getByTestId("date-editor-save").click();
    await page.getByTestId("date-editor-error").waitFor({ state: "visible" });
    expect(await page.getByTestId("date-editor-error").innerText()).toContain(
      "Start date must be on or before due date",
    );

    const patchPromise = page.waitForResponse(
      (res) => res.request().method() === "PATCH" && res.url().includes("/api/v1/tasks/"),
    );
    await page.getByTestId("date-editor-start").fill(editorStart);
    await page.getByTestId("date-editor-due").fill(editorDue);
    await page.getByTestId("date-editor-save").click();
    const patchRes = await patchPromise;
    expect(patchRes.ok()).toBe(true);
    await page
      .getByTestId(`date-chip-${unscheduledTask.id}`)
      .filter({ hasText: editorChipLabel })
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

  it("delivers Fast Mobile Inbox (390x844) with 1-tap Approve+Undo, inline Answer, /inbox deep-link hoisting, and 1440x900 desktop rail", async () => {
    if (!packed || !browser) {
      throw new Error("Expected packed CLI and browser to be initialized in beforeAll");
    }

    const workDir = await mkdtemp(join(tmpdir(), "loredesk-ui-mobile-inbox-e2e-"));
    testCleanups.push(() => rm(workDir, { recursive: true, force: true }));
    const dbPath = join(workDir, "mobile-inbox.db");

    runNpx(packed.tarball, ["init", "--template", "business", "--db", dbPath, "--json"], {
      cwd: workDir,
      env: packed.npxEnv,
    });

    const server: StartedServer = await startPackedServer(packed.tarball, dbPath, {
      cwd: workDir,
      env: packed.npxEnv,
    });
    testCleanups.push(() => server.stop());

    const agentClient = createClient({ baseUrl: server.url, actor: "agent:kowal" });

    // Create an agent task blocked on a P0 human approval task
    const agentTask = await agentClient.taskCreate({
      title: "Shopify OAuth sync",
      body: "Sync orders once staging scopes are approved.",
      project: "projects/acme-q1-deal",
      assignee: "agent:kowal",
    });

    const approvalTitle = "Approve read_orders OAuth scopes for Shopify connector?";
    const approvalTask = await agentClient.taskCreate({
      title: approvalTitle,
      body: "Connector PR needs read_orders on staging. See [Pricing Policy](../company/pricing-policy.md).",
      project: "projects/acme-q1-deal",
      assignee: "human:owner",
      blocks: agentTask.id,
      priority: 0,
    });

    // Create a lower-priority open question task to test deep-link hoisting
    const questionTitle = "Retry threshold for flaky Discord webhook test in CI?";
    const questionTask = await agentClient.taskCreate({
      title: questionTitle,
      body: "Should CI keep 0 retries or allow 1 retry with 500ms backoff?",
      project: "projects/acme-q1-deal",
      assignee: "human:owner",
      priority: 3,
    });

    const beforeOrient = await agentClient.orient();
    const cursorBefore = beforeOrient.inbox_cursor;

    const assertVisualInvariants = async (
      pg: import("playwright-core").Page,
      checkMobileTargets: boolean,
    ) => {
      const report = await pg.evaluate((enforce44: boolean) => {
        interface DomRectLike {
          top: number;
          right: number;
          bottom: number;
          left: number;
          width: number;
          height: number;
        }
        interface DomElLike {
          tagName: string;
          className: string;
          textContent: string | null;
          classList: { contains: (cls: string) => boolean };
          getBoundingClientRect: () => DomRectLike;
          closest: (sel: string) => DomElLike | null;
        }
        interface DomStyleLike {
          display: string;
          visibility: string;
          opacity: string;
          boxShadow: string;
          backgroundImage: string;
        }
        const g = globalThis as unknown as {
          innerWidth: number;
          getComputedStyle: (el: DomElLike) => DomStyleLike;
          document: {
            documentElement: { scrollWidth: number };
            querySelectorAll: (sel: string) => Iterable<DomElLike>;
          };
        };

        const scrollWidth = g.document.documentElement.scrollWidth;
        const innerWidth = g.innerWidth;
        const shadows: string[] = [];
        const gradients: string[] = [];
        const smallTargets: { tag: string; text: string; width: number; height: number }[] = [];

        const isVisible = (el: DomElLike): boolean => {
          const style = g.getComputedStyle(el);
          if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
            return false;
          }
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };

        for (const el of g.document.querySelectorAll("*")) {
          if (!isVisible(el)) continue;
          const style = g.getComputedStyle(el);
          if (style.boxShadow && style.boxShadow !== "none") {
            shadows.push(`${el.tagName}.${el.className}: ${style.boxShadow}`);
          }
          if (style.backgroundImage && /gradient\(/i.test(style.backgroundImage)) {
            gradients.push(`${el.tagName}.${el.className}: ${style.backgroundImage}`);
          }
        }

        if (enforce44) {
          for (const el of g.document.querySelectorAll("button, a, input, textarea, select")) {
            if (!isVisible(el)) continue;
            // Skip elements inside off-canvas closed sidebar drawer
            const sidebar = el.closest(".sidebar");
            if (sidebar && !sidebar.classList.contains("sidebar-open")) continue;
            const r = el.getBoundingClientRect();
            if (r.right <= 0 || r.left >= innerWidth) continue;
            if (r.height < 43.5) {
              smallTargets.push({
                tag: el.tagName,
                text: (el.textContent ?? "").trim().slice(0, 30),
                width: Math.round(r.width),
                height: Math.round(r.height),
              });
            }
          }
        }

        return { scrollWidth, innerWidth, shadows, gradients, smallTargets };
      }, checkMobileTargets);

      expect(report.scrollWidth).toBeLessThanOrEqual(report.innerWidth);
      expect(report.shadows).toEqual([]);
      expect(report.gradients).toEqual([]);
      if (checkMobileTargets) {
        expect(report.smallTargets).toEqual([]);
      }
    };

    // 1. Mobile 390x844
    const mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    testCleanups.push(() => mobileCtx.close());
    const page = await mobileCtx.newPage();

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => {
      pageErrors.push(err.message);
    });

    await page.goto(`${server.url}/tasks?as=human:owner`, { waitUntil: "domcontentloaded" });
    await page.getByRole("heading", { level: 1, name: "My tasks" }).waitFor({ state: "visible" });

    const firstCard = page.getByTestId("inbox-card").first();
    await firstCard.waitFor({ state: "visible" });
    expect(await firstCard.getAttribute("data-task-id")).toBe(approvalTask.id);

    // Above-the-fold budget: Card 1 agent ID, wait badge, question, and Approve/Answer/Reject buttons all <= y=844
    const approveBtn = firstCard.getByRole("button", { name: /^Approve/ });
    const answerBtn = firstCard.getByRole("button", { name: /^Answer/ });
    const rejectBtn = firstCard.getByRole("button", { name: /^Reject/ });
    await approveBtn.waitFor({ state: "visible" });
    await answerBtn.waitFor({ state: "visible" });
    await rejectBtn.waitFor({ state: "visible" });

    const aboveFoldBounds = await firstCard.evaluate((cardEl) => {
      interface RectEl {
        getBoundingClientRect: () => { top: number; bottom: number; height: number };
        querySelectorAll: (sel: string) => Iterable<RectEl>;
      }
      const card = cardEl as unknown as RectEl;
      const cardRect = card.getBoundingClientRect();
      const actionRects = Array.from(card.querySelectorAll(".inbox-card-actions button")).map(
        (b) => {
          const r = b.getBoundingClientRect();
          return { top: r.top, bottom: r.bottom, height: r.height };
        },
      );
      return { cardTop: cardRect.top, cardBottom: cardRect.bottom, actionRects };
    });
    expect(aboveFoldBounds.cardTop).toBeGreaterThanOrEqual(0);
    expect(aboveFoldBounds.cardBottom).toBeLessThanOrEqual(844);
    expect(aboveFoldBounds.actionRects).toHaveLength(3);
    for (const r of aboveFoldBounds.actionRects) {
      expect(r.bottom).toBeLessThanOrEqual(844);
      expect(r.height).toBeGreaterThanOrEqual(44);
    }

    // Light theme invariants at 390x844
    await assertVisualInvariants(page, true);

    // Toggle Dark theme and check invariants at 390x844
    await page.getByRole("button", { name: /Switch to dark theme/i }).click();
    await page
      .getByRole("button", { name: /Switch to light theme/i })
      .waitFor({ state: "visible" });
    await page.waitForFunction(() => {
      const g = globalThis as unknown as {
        document: { documentElement: { dataset: { theme?: string } } };
      };
      return g.document.documentElement.dataset.theme === "dark";
    });
    await assertVisualInvariants(page, true);
    await page.getByRole("button", { name: /Switch to light theme/i }).click();
    await page.getByRole("button", { name: /Switch to dark theme/i }).waitFor({ state: "visible" });

    // 2. 1-tap Approve + Undo restores the card cleanly without committing
    await approveBtn.click();
    const undoToast = page.getByTestId("inbox-toast");
    await undoToast.waitFor({ state: "visible" });
    expect(await undoToast.textContent()).toContain("agent:kowal");
    await assertVisualInvariants(page, true);

    // Card is optimistically hidden while Undo toast is active
    expect(await page.getByTestId("inbox-card").filter({ hasText: approvalTitle }).count()).toBe(0);

    await page.getByTestId("inbox-undo-btn").click();
    await page
      .getByTestId("inbox-card")
      .filter({ hasText: approvalTitle })
      .first()
      .waitFor({ state: "visible" });

    // Confirm task was NOT committed when undone
    const stillOpen = await agentClient.readConcept(approvalTask.id);
    expect(stillOpen.task?.state).toBe("open");

    // 3. Inline Answer + quick-reply chip + 16px textarea + Send & unblock reaches agent inbox immediately
    const restoredCard = page.getByTestId("inbox-card").filter({ hasText: approvalTitle }).first();
    await restoredCard.getByRole("button", { name: /^Answer/ }).click();
    const composer = restoredCard.getByTestId("inbox-reply-composer");
    await composer.waitFor({ state: "visible" });

    const taFontSize = await composer.locator("textarea").evaluate((el) => {
      const g = globalThis as unknown as {
        getComputedStyle: (node: unknown) => { fontSize: string };
      };
      return Number.parseFloat(g.getComputedStyle(el).fontSize);
    });
    expect(taFontSize).toBeGreaterThanOrEqual(16);
    await assertVisualInvariants(page, true);

    await composer.getByRole("button", { name: "Approved — proceed" }).click();
    expect(await composer.locator("textarea").inputValue()).toBe("Approved — proceed");
    await composer.getByRole("button", { name: /^Send & unblock/ }).click();

    await page.getByTestId("inbox-toast").waitFor({ state: "visible" });
    expect(await page.getByTestId("inbox-toast").textContent()).toContain("unblocked");

    // Verify immediate commit & unblocked agent task in backend
    const doneConcept = await agentClient.readConcept(approvalTask.id);
    expect(doneConcept.task?.state).toBe("done");
    expect(doneConcept.task?.result).toBe("Approved — proceed");

    const agentTasksAfter = await agentClient.listTasks({ assignee: "agent:kowal" });
    const unblockedParent = agentTasksAfter.tasks.find((t) => t.id === agentTask.id);
    expect(unblockedParent?.state).toBe("open");
    expect(unblockedParent?.ready).toBe(true);

    const agentInbox = await agentClient.inbox({ since: cursorBefore });
    expect(
      agentInbox.events.some((ev) => ev.kind === "task.done" && ev.concept_id === approvalTask.id),
    ).toBe(true);
    expect(
      agentInbox.events.some(
        (ev) => ev.kind === "task.unblocked" && ev.concept_id === agentTask.id,
      ),
    ).toBe(true);

    // 4. Deep-link /inbox?task=<shortId> hoists target question task to position 0
    const shortQId = questionTask.id.replace(/^tasks\//, "");
    await page.goto(`${server.url}/inbox?task=${encodeURIComponent(shortQId)}&as=human:owner`, {
      waitUntil: "domcontentloaded",
    });
    await page.getByRole("heading", { level: 1, name: "My tasks" }).waitFor({ state: "visible" });
    const hoistedCard = page.getByTestId("inbox-card").first();
    await hoistedCard.waitFor({ state: "visible" });
    expect(await hoistedCard.getAttribute("data-task-id")).toBe(questionTask.id);
    await hoistedCard.getByTestId("from-notification-badge").waitFor({ state: "visible" });
    // Accounts for TopBar + title + tabs + 2-row mobile search/filters bar (44px targets) + inbox filter pills
    expect((await hoistedCard.boundingBox())?.y ?? 999).toBeLessThan(380);
    await assertVisualInvariants(page, true);

    // 5. Desktop 1440x900 view with 2-column right context rail and keyboard shortcuts
    const desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    testCleanups.push(() => desktopCtx.close());
    const desktopPage = await desktopCtx.newPage();
    desktopPage.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    desktopPage.on("pageerror", (err) => {
      pageErrors.push(err.message);
    });

    await desktopPage.goto(`${server.url}/tasks?as=human:owner`, { waitUntil: "domcontentloaded" });
    await desktopPage.getByRole("heading", { level: 1, name: "My tasks" }).waitFor({
      state: "visible",
    });
    await desktopPage.locator(".inbox-context-rail").waitFor({ state: "visible" });
    await desktopPage.getByText("Selected context").waitFor({ state: "visible" });
    expect(
      await desktopPage.locator(".inbox-context-rail").getByText("Keyboard shortcuts").count(),
    ).toBe(0);
    await assertVisualInvariants(desktopPage, false);

    // Keyboard shortcut 'r' opens inline composer, 'Escape' closes it
    await desktopPage.keyboard.press("r");
    await desktopPage.getByTestId("inbox-reply-composer").first().waitFor({ state: "visible" });
    await desktopPage.keyboard.press("Escape");
    await desktopPage.getByTestId("inbox-reply-composer").first().waitFor({ state: "detached" });
    expect(await desktopPage.getByTestId("inbox-reply-composer").count()).toBe(0);

    expect(consoleErrors, `Unexpected console errors: ${consoleErrors.join("\n")}`).toEqual([]);
    expect(pageErrors, `Unexpected page errors: ${pageErrors.join("\n")}`).toEqual([]);
  }, 90_000);

  it("Multi-Agent Coordination & waiting_on Handoff View (/agents): Overview, Chains, inline Handoff, 409 conflict, live SSE, 1440px+390px, Light+Dark", async () => {
    if (!packed || !browser) {
      throw new Error("Expected packed CLI and browser to be initialized in beforeAll");
    }

    const workDir = await mkdtemp(join(tmpdir(), "loredesk-agents-e2e-"));
    testCleanups.push(() => rm(workDir, { recursive: true, force: true }));
    const dbPath = join(workDir, "agents-coord.db");

    runNpx(packed.tarball, ["init", "--template", "business", "--db", dbPath, "--json"], {
      cwd: workDir,
      env: packed.npxEnv,
    });
    for (const [id, name] of [
      ["agent:researcher", "researcher"],
      ["agent:kowal", "kowal"],
      ["agent:probierz", "probierz"],
      ["agent:herold", "herold"],
    ] as const) {
      runNpx(packed.tarball, ["actor", "add", id, "--name", name, "--db", dbPath], {
        cwd: workDir,
        env: packed.npxEnv,
      });
    }

    const server: StartedServer = await startPackedServer(packed.tarball, dbPath, {
      cwd: workDir,
      env: packed.npxEnv,
    });
    testCleanups.push(() => server.stop());

    const ownerClient = createClient({ baseUrl: server.url, actor: "human:owner" });
    const researcherClient = createClient({ baseUrl: server.url, actor: "agent:researcher" });
    const kowalClient = createClient({ baseUrl: server.url, actor: "agent:kowal" });

    await ownerClient.projectCreate({
      slug: "loredesk-v06",
      title: "Loredesk v0.6",
      goal: "Multi-agent coordination",
    });

    // Stale claim with live 2h lease + 3h inactivity (backdated in SQLite so orient/listTasks never sweep it)
    const staleTask = await ownerClient.taskCreate({
      title: "Audit SQLite WAL contention under parallel claims",
      body: "Check WAL locks",
      project: "projects/loredesk-v06",
      priority: 1,
    });
    await researcherClient.taskClaim({ id: staleTask.id, lease_seconds: 7200 });
    const threeHoursAgo = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
    const sqlite = new DatabaseSync(dbPath);
    try {
      sqlite
        .prepare("UPDATE events SET at = ? WHERE concept_id = ?")
        .run(threeHoursAgo, staleTask.id);
      sqlite
        .prepare("UPDATE concepts SET updated_at = ? WHERE id = ?")
        .run(threeHoursAgo, staleTask.id);
    } finally {
      sqlite.close();
    }

    // Active working task & multi-hop waiting chain (human -> blocks -> kowal -> depends_on -> probierz)
    const activeTask = await ownerClient.taskCreate({
      title: "Implement atomic handoff endpoint",
      body: "POST /api/v1/tasks/:id/handoff",
      project: "projects/loredesk-v06",
      priority: 1,
    });
    await kowalClient.taskClaim({ id: activeTask.id, lease_seconds: 7200 });

    const waitingMid = await ownerClient.taskCreate({
      title: "Publish v0.6.0 public handoff schema",
      body: "Blocked on Patryk approval",
      project: "projects/loredesk-v06",
      assignee: "agent:kowal",
      priority: 1,
    });
    await kowalClient.taskCreate({
      title: "Approve public API schema for task_handoff",
      body: "Needs human signoff",
      project: "projects/loredesk-v06",
      assignee: "human:owner",
      blocks: waitingMid.id,
      priority: 1,
    });
    await ownerClient.taskCreate({
      title: "Run Playwright verification suite",
      body: "Depends on schema",
      project: "projects/loredesk-v06",
      assignee: "agent:probierz",
      depends_on: [waitingMid.id],
      priority: 2,
    });

    const assertAgentsVisualInvariants = async (
      page: import("playwright-core").Page,
      isMobile: boolean,
    ) => {
      const check = await page.evaluate((mobile) => {
        const g = globalThis as unknown as {
          document: {
            documentElement: { scrollWidth: number };
            querySelectorAll: (sel: string) => {
              length: number;
              [i: number]: {
                tagName: string;
                className: string;
                getBoundingClientRect: () => { width: number; height: number };
              };
            };
          };
          window: { innerWidth: number };
          getComputedStyle: (el: unknown) => {
            boxShadow: string;
            backgroundImage: string;
            fontSize: string;
            display: string;
            visibility: string;
          };
        };
        const overflow = g.document.documentElement.scrollWidth - g.window.innerWidth;
        const shadows: string[] = [];
        const gradients: string[] = [];
        const smallTargets: string[] = [];
        const smallInputs: string[] = [];

        const nodes = g.document.querySelectorAll(".agents-page *, .agents-page");
        for (let i = 0; i < nodes.length; i += 1) {
          const el = nodes[i];
          if (!el) continue;
          const st = g.getComputedStyle(el);
          if (st.display === "none" || st.visibility === "hidden") continue;
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) continue;
          if (st.boxShadow && st.boxShadow !== "none") {
            shadows.push(`${el.tagName}.${el.className}: ${st.boxShadow}`);
          }
          if (st.backgroundImage?.includes("gradient")) {
            gradients.push(`${el.tagName}.${el.className}: ${st.backgroundImage}`);
          }
          if (mobile) {
            const tag = el.tagName.toUpperCase();
            if (tag === "BUTTON" || tag === "SELECT" || tag === "A") {
              if (rect.height < 43.5) {
                smallTargets.push(`${tag}.${el.className} (${Math.round(rect.height)}px)`);
              }
            }
            if (tag === "INPUT" || tag === "SELECT") {
              const fs = Number.parseFloat(st.fontSize);
              if (fs < 16) {
                smallInputs.push(`${tag}.${el.className} (${fs}px)`);
              }
            }
          }
        }
        return { overflow, shadows, gradients, smallTargets, smallInputs };
      }, isMobile);

      expect(check.overflow, `Horizontal overflow: ${check.overflow}px`).toBeLessThanOrEqual(0);
      expect(check.shadows, `Forbidden box-shadow: ${check.shadows.join(", ")}`).toEqual([]);
      expect(check.gradients, `Forbidden gradient: ${check.gradients.join(", ")}`).toEqual([]);
      expect(
        check.smallTargets,
        `Mobile touch targets < 44px: ${check.smallTargets.join(", ")}`,
      ).toEqual([]);
      expect(check.smallInputs, `Mobile inputs < 16px: ${check.smallInputs.join(", ")}`).toEqual(
        [],
      );
    };

    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];

    // 1. Desktop 1440x900 Light & Dark + Sidebar + Overview + Waiting Chains + Inline Handoff + 409 Conflict + Live SSE
    const desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    testCleanups.push(() => desktopCtx.close());
    const page = await desktopCtx.newPage();
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.goto(`${server.url}/?as=human:owner`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("sidebar-agents-link").waitFor({ state: "visible" });
    await page.getByTestId("sidebar-stale-badge").waitFor({ state: "visible" });
    expect(await page.getByTestId("sidebar-stale-badge").textContent()).toBe("1");

    // Keyboard shortcut `g a` navigates to /agents
    await page.keyboard.press("g");
    await page.keyboard.press("a");
    await page.getByTestId("agents-page").waitFor({ state: "visible" });
    await page.getByTestId("agents-stale-banner").waitFor({ state: "visible" });
    await page.getByTestId("agent-card-researcher").waitFor({ state: "visible" });

    // Verify SSE pill connects live
    await page.waitForFunction(() => {
      const g = globalThis as unknown as {
        document: {
          querySelector: (s: string) => { getAttribute: (k: string) => string | null } | null;
        };
      };
      const pill = g.document.querySelector('[data-testid="agents-sse-pill"]');
      return pill?.getAttribute("data-state") === "connected";
    });

    // Check Light + Dark invariants at 1440px
    await assertAgentsVisualInvariants(page, false);
    await page.getByRole("button", { name: /Switch to dark theme/i }).click();
    await page
      .getByRole("button", { name: /Switch to light theme/i })
      .waitFor({ state: "visible" });
    await assertAgentsVisualInvariants(page, false);
    await page.getByRole("button", { name: /Switch to light theme/i }).click();

    // Switch to Waiting chains view (Flow + Compact list)
    await page.getByTestId("agents-tab-chains").click();
    await page.getByTestId("agents-view-chains").waitFor({ state: "visible" });
    await page.getByTestId("agents-chains-list").waitFor({ state: "visible" });
    await assertAgentsVisualInvariants(page, false);
    await page.getByTestId("chains-layout-list").click();
    await assertAgentsVisualInvariants(page, false);
    await page.getByTestId("chains-layout-flow").click();

    // Switch back to Overview and open Inline Handoff panel on stale task
    await page.getByTestId("agents-tab-overview").click();
    const staleShortId = staleTask.id.replace(/^tasks\//, "");
    await page.getByTestId(`handoff-btn-${staleShortId}`).click();
    await page.getByTestId("handoff-panel").waitFor({ state: "visible" });

    // Simulate external lease handoff via REST while panel is open -> live SSE surfaces inline 409 conflict banner!
    await ownerClient.handoffTask(staleTask.id, {
      action: "reassign",
      to_actor: "agent:probierz",
      note: "External takeover",
    });

    // Inline conflict banner appears automatically without losing the panel
    await page.getByTestId("handoff-conflict-banner").waitFor({ state: "visible" });
    expect(await page.getByTestId("handoff-conflict-banner").textContent()).toContain(
      "agent:probierz",
    );

    // Clicking Refresh clears the conflict banner and updates the panel to probierz's lease
    await page.getByTestId("handoff-conflict-refresh").click();
    await page.getByTestId("handoff-conflict-banner").waitFor({ state: "detached" });

    // Now confirm handoff to agent:kowal with note -> updates live & shows flat Undo toast
    await page.getByTestId("handoff-target-select").selectOption("agent:kowal");
    await page.getByTestId("handoff-note-input").fill("Take over WAL audit");
    await page.getByTestId("handoff-confirm-btn").click();
    await page.getByTestId("handoff-panel").waitFor({ state: "detached" });
    await page.getByTestId("agents-toast").waitFor({ state: "visible" });
    expect(await page.getByTestId("agents-toast").textContent()).toContain("agent:kowal");

    // 2. Mobile 390x844 Light & Dark — Overview, Inline Handoff, Waiting Chains
    const mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    testCleanups.push(() => mobileCtx.close());
    const mPage = await mobileCtx.newPage();
    mPage.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    mPage.on("pageerror", (err) => pageErrors.push(err.message));

    await mPage.goto(`${server.url}/agents?as=human:owner`, { waitUntil: "domcontentloaded" });
    await mPage.getByTestId("agents-page").waitFor({ state: "visible" });
    await mPage.getByTestId("agents-list").waitFor({ state: "visible" });
    await assertAgentsVisualInvariants(mPage, true);

    // Open inline handoff panel on mobile and verify 16px inputs & >=44px touch targets
    const activeShortId = activeTask.id.replace(/^tasks\//, "");
    await mPage.getByTestId(`handoff-btn-${activeShortId}`).click();
    await mPage.getByTestId("handoff-panel").waitFor({ state: "visible" });
    await assertAgentsVisualInvariants(mPage, true);
    await mPage.getByTestId("handoff-cancel-btn").click();

    // Waiting chains vertical stack on mobile + Dark theme check
    await mPage.getByTestId("agents-tab-chains").click();
    await mPage.getByTestId("agents-chains-list").waitFor({ state: "visible" });
    await assertAgentsVisualInvariants(mPage, true);

    await mPage.getByRole("button", { name: /Switch to dark theme/i }).click();
    await mPage.getByRole("button", { name: /Switch to light theme/i }).waitFor({
      state: "visible",
    });
    await assertAgentsVisualInvariants(mPage, true);

    expect(consoleErrors, `Unexpected console errors: ${consoleErrors.join("\n")}`).toEqual([]);
    expect(pageErrors, `Unexpected page errors: ${pageErrors.join("\n")}`).toEqual([]);
  }, 90_000);

  it("keeps the user-selected My tasks tab after live refreshes when ?selected= deep-links a task from another tab", async () => {
    if (!packed || !browser) {
      throw new Error("Expected packed CLI and browser to be initialized in beforeAll");
    }

    const workDir = await mkdtemp(join(tmpdir(), "loredesk-ui-tab-hijack-e2e-"));
    testCleanups.push(() => rm(workDir, { recursive: true, force: true }));
    const dbPath = join(workDir, "tab-hijack.db");
    runNpx(packed.tarball, ["init", "--template", "business", "--db", dbPath, "--json"], {
      cwd: workDir,
      env: packed.npxEnv,
    });
    const server: StartedServer = await startPackedServer(packed.tarball, dbPath, {
      cwd: workDir,
      env: packed.npxEnv,
    });
    testCleanups.push(() => server.stop());

    const humanClient = createClient({ baseUrl: server.url, actor: "human:local" });
    const agentTask = await humanClient.taskCreate({
      title: "Agent refactors billing ledger",
      body: "Delegated to the coder agent.",
      assignee: "agent:coder",
    });
    await humanClient.taskCreate({
      title: "Review ledger migration plan",
      body: "Human decision needed.",
      assignee: "human:local",
    });

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    testCleanups.push(() => context.close());
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.goto(`${server.url}/tasks?selected=${encodeURIComponent(agentTask.id)}`, {
      waitUntil: "domcontentloaded",
    });
    const needsYouTab = page.getByRole("tab", { name: /Needs you/ });
    const waitingTab = page.getByRole("tab", { name: /Waiting on agents/ });
    await expect
      .poll(() => waitingTab.getAttribute("aria-selected"), { timeout: 20_000 })
      .toBe("true");
    expect(await waitingTab.getAttribute("aria-selected")).toBe("true");

    await needsYouTab.click();
    expect(await needsYouTab.getAttribute("aria-selected")).toBe("true");
    expect(await waitingTab.getAttribute("aria-selected")).toBe("false");

    // Live backend mutation via REST, then an in-page action that reloads allTasks
    // (the same refresh path that used to re-apply the stale deep-link tab).
    const liveTitle = "Live refresh arrives while on Needs you";
    await humanClient.taskCreate({
      title: liveTitle,
      body: "Created through the REST API.",
      assignee: "human:local",
    });
    const reviewCard = page
      .getByTestId("inbox-card")
      .filter({ hasText: "Review ledger migration plan" })
      .first();
    await reviewCard.waitFor({ state: "visible" });
    await reviewCard.getByRole("button", { name: /^Answer/ }).click();
    await reviewCard.locator("textarea").fill("Plan approved.");
    await reviewCard.getByRole("button", { name: /^Send & unblock/ }).click();
    await page
      .getByTestId("inbox-card")
      .filter({ hasText: liveTitle })
      .first()
      .waitFor({ state: "visible", timeout: 20_000 });
    await page.waitForTimeout(500);

    expect(await needsYouTab.getAttribute("aria-selected")).toBe("true");
    expect(await needsYouTab.getAttribute("class")).toContain("active");
    expect(await waitingTab.getAttribute("aria-selected")).toBe("false");
    expect(new URL(page.url()).searchParams.get("selected")).toBeNull();
    expect(pageErrors).toEqual([]);
  });

  it("My tasks R2 overhaul: flat collapsible comments, full-width split-pane, independent scroll, and mobile 390px invariants", async () => {
    if (!packed || !browser) {
      throw new Error("Expected packed CLI and browser to be initialized in beforeAll");
    }

    const workDir = await mkdtemp(join(tmpdir(), "loredesk-ui-r2-e2e-"));
    testCleanups.push(() => rm(workDir, { recursive: true, force: true }));
    const dbPath = join(workDir, "r2-inbox.db");
    runNpx(packed.tarball, ["init", "--template", "business", "--db", dbPath, "--json"], {
      cwd: workDir,
      env: packed.npxEnv,
    });
    const server: StartedServer = await startPackedServer(packed.tarball, dbPath, {
      cwd: workDir,
      env: packed.npxEnv,
    });
    testCleanups.push(() => server.stop());

    const agentClient = createClient({ baseUrl: server.url, actor: "agent:coder" });
    const reviewerClient = createClient({ baseUrl: server.url, actor: "agent:reviewer" });

    // Create a primary task with 8 comments so Activity & thread are rich and rail scrolls
    const mainTitle = "Decide minimum container isolation without gVisor";
    const mainTask = await agentClient.taskCreate({
      title: mainTitle,
      body: "If gVisor is unavailable on the target VPS, decide whether hardened runc is acceptable.\n\n".repeat(
        6,
      ),
      assignee: "human:local",
      priority: 0,
    });
    for (let i = 1; i <= 7; i++) {
      await reviewerClient.taskUpdate({
        id: mainTask.id,
        comment: `Probe note #${i}: verified seccomp BPF and rootless namespaces on ARM64 runner.`,
      });
    }
    await agentClient.taskUpdate({
      id: mainTask.id,
      comment:
        "From probe commit `600866c`: should `runtime.container.min_isolation` default to `hardened-runc`?\n\n1. Accept hardened-runc\n2. Require gVisor\n3. Split single vs multi-tenant",
    });

    // Create additional tasks so .inbox-stream-pane overflows vertically
    for (let i = 1; i <= 8; i++) {
      const extra = await agentClient.taskCreate({
        title: `Queue item #${i}: confirm rollout parameter`,
        body: `Details for rollout parameter #${i}.`,
        assignee: "human:local",
        priority: 2,
      });
      if (i === 1) {
        await reviewerClient.taskUpdate({
          id: extra.id,
          comment: "Checked staging metrics for rollout item #1.",
        });
      }
    }

    interface EvalEl {
      tagName: string;
      className: string;
      scrollTop: number;
      getBoundingClientRect: () => {
        top: number;
        bottom: number;
        left: number;
        right: number;
        width: number;
        height: number;
      };
    }
    interface EvalGlobal {
      innerWidth: number;
      document: {
        documentElement: { scrollWidth: number };
        querySelector: (sel: string) => EvalEl | null;
        querySelectorAll: (sel: string) => Iterable<EvalEl>;
      };
      getComputedStyle: (el: EvalEl) => {
        borderLeftWidth: string;
        fontSize: string;
        boxShadow: string;
        backgroundImage: string;
        display: string;
        visibility: string;
      };
    }

    const desktopCtx = await browser.newContext({ viewport: { width: 1728, height: 900 } });
    testCleanups.push(() => desktopCtx.close());
    const page = await desktopCtx.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.goto(`${server.url}/tasks?as=human:local`, { waitUntil: "domcontentloaded" });
    await page.getByRole("heading", { level: 1, name: "My tasks" }).waitFor({ state: "visible" });

    const mainCard = page.getByTestId("inbox-card").filter({ hasText: mainTitle }).first();
    await mainCard.waitFor({ state: "visible" });

    // 1. Collapsed by default: aria-expanded="false", 0 thread items rendered initially
    const commentsToggle = mainCard.locator(".inbox-comments-toggle");
    await commentsToggle.waitFor({ state: "visible" });
    expect(await commentsToggle.getAttribute("aria-expanded")).toBe("false");
    expect(await mainCard.locator(".inbox-thread-item").count()).toBe(0);
    expect(await commentsToggle.textContent()).toContain("Comments (8)");

    // 2. Toggle expands flat comment thread with all 8 items newest-first, zero accent left borders
    await commentsToggle.click();
    expect(await commentsToggle.getAttribute("aria-expanded")).toBe("true");
    await expect.poll(() => mainCard.locator(".inbox-thread-item").count()).toBe(8);
    expect(await mainCard.locator(".inbox-thread-item").first().textContent()).toContain(
      "runtime.container.min_isolation",
    );

    const flatAudit = await page.evaluate(() => {
      const g = globalThis as unknown as EvalGlobal;
      const threadItems = Array.from(g.document.querySelectorAll(".inbox-thread-item"));
      const activityItems = Array.from(g.document.querySelectorAll(".inbox-rail-activity-item"));
      const leftBorderWidths = [...threadItems, ...activityItems].map((el) =>
        Number.parseFloat(g.getComputedStyle(el).borderLeftWidth || "0"),
      );
      const commentBody = g.document.querySelector(".inbox-comment-body");
      const commentFontSize = commentBody
        ? Number.parseFloat(g.getComputedStyle(commentBody).fontSize || "0")
        : 0;
      const rail = g.document.querySelector(".inbox-context-rail");
      const railRect = rail?.getBoundingClientRect();
      const shadows: string[] = [];
      const gradients: string[] = [];
      for (const el of g.document.querySelectorAll("*")) {
        const s = g.getComputedStyle(el);
        if (s.display === "none" || s.visibility === "hidden") continue;
        if (s.boxShadow && s.boxShadow !== "none") shadows.push(s.boxShadow);
        if (s.backgroundImage && /gradient\(/i.test(s.backgroundImage)) {
          gradients.push(s.backgroundImage);
        }
      }
      return {
        maxLeftBorderWidth: Math.max(0, ...leftBorderWidths),
        commentFontSize,
        activityCount: activityItems.length,
        railRightDelta: railRect ? Math.abs(railRect.right - g.innerWidth) : 999,
        railWidth: railRect ? railRect.width : 0,
        overflowX: g.document.documentElement.scrollWidth - g.innerWidth,
        shadows,
        gradients,
      };
    });
    expect(flatAudit.maxLeftBorderWidth).toBeLessThan(2);
    expect(flatAudit.commentFontSize).toBeGreaterThanOrEqual(13.5);
    expect(flatAudit.activityCount).toBeGreaterThan(6);
    expect(flatAudit.railRightDelta).toBeLessThanOrEqual(1);
    expect(flatAudit.railWidth).toBeGreaterThanOrEqual(360);
    expect(flatAudit.railWidth).toBeLessThanOrEqual(480);
    expect(flatAudit.overflowX).toBeLessThanOrEqual(0);
    expect(flatAudit.shadows).toEqual([]);
    expect(flatAudit.gradients).toEqual([]);

    // 3. Collapse again, then click Answer -> auto-expands comments directly ABOVE textarea
    await commentsToggle.click();
    expect(await commentsToggle.getAttribute("aria-expanded")).toBe("false");
    await mainCard.getByRole("button", { name: /^Answer/ }).click();
    expect(await commentsToggle.getAttribute("aria-expanded")).toBe("true");
    const threadBox = await mainCard.locator(".inbox-thread").boundingBox();
    const textareaBox = await mainCard.locator("textarea.inbox-reply-textarea").boundingBox();
    expect(threadBox).not.toBeNull();
    expect(textareaBox).not.toBeNull();
    expect((threadBox?.y ?? 0) + (threadBox?.height ?? 0)).toBeLessThanOrEqual(
      (textareaBox?.y ?? 0) + 4,
    );
    await mainCard.getByRole("button", { name: "Cancel" }).click();
    await commentsToggle.click(); // collapse so stream scroll starts clean

    // 4. Independent desktop scroll: wheel over rail scrolls ONLY rail; wheel over stream scrolls ONLY stream
    const railBox = await page.locator(".inbox-context-rail").boundingBox();
    const streamBox = await page.locator(".inbox-stream-pane").boundingBox();
    expect(railBox).not.toBeNull();
    expect(streamBox).not.toBeNull();

    await page.mouse.move(
      (railBox?.x ?? 0) + (railBox?.width ?? 0) / 2,
      (railBox?.y ?? 0) + (railBox?.height ?? 0) / 2,
    );
    await page.mouse.wheel(0, 500);
    await expect
      .poll(() =>
        page.evaluate(() => {
          const g = globalThis as unknown as EvalGlobal;
          const railTop = g.document.querySelector(".inbox-context-rail")?.scrollTop ?? 0;
          const streamTop = g.document.querySelector(".inbox-stream-pane")?.scrollTop ?? 0;
          return railTop > 0 && streamTop === 0;
        }),
      )
      .toBe(true);

    const railAfterWheel = await page.evaluate(() => {
      const g = globalThis as unknown as EvalGlobal;
      return g.document.querySelector(".inbox-context-rail")?.scrollTop ?? 0;
    });

    await page.mouse.move(
      (streamBox?.x ?? 0) + (streamBox?.width ?? 0) / 2,
      (streamBox?.y ?? 0) + (streamBox?.height ?? 0) / 2,
    );
    await page.mouse.wheel(0, 500);
    await expect
      .poll(() =>
        page.evaluate((expectedRailTop) => {
          const g = globalThis as unknown as EvalGlobal;
          const railTop = g.document.querySelector(".inbox-context-rail")?.scrollTop ?? 0;
          const streamTop = g.document.querySelector(".inbox-stream-pane")?.scrollTop ?? 0;
          return streamTop > 0 && railTop === expectedRailTop;
        }, railAfterWheel),
      )
      .toBe(true);

    // 5. Switching selected task resets rail scrollTop to 0
    await page.getByTestId("inbox-card").nth(1).click();
    await expect
      .poll(() =>
        page.evaluate(() => {
          const g = globalThis as unknown as EvalGlobal;
          return g.document.querySelector(".inbox-context-rail")?.scrollTop ?? -1;
        }),
      )
      .toBe(0);

    // 6. Mobile 390x844 invariants: 0px horizontal overflow, >=44px toggle & buttons, >=16px textarea
    const mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    testCleanups.push(() => mobileCtx.close());
    const mobilePage = await mobileCtx.newPage();
    mobilePage.on("pageerror", (err) => pageErrors.push(err.message));

    await mobilePage.goto(`${server.url}/tasks?as=human:local`, { waitUntil: "domcontentloaded" });
    await mobilePage
      .getByRole("heading", { level: 1, name: "My tasks" })
      .waitFor({ state: "visible" });
    const mobileMainCard = mobilePage
      .getByTestId("inbox-card")
      .filter({ hasText: mainTitle })
      .first();
    await mobileMainCard.waitFor({ state: "visible" });
    const mobileToggle = mobileMainCard.locator(".inbox-comments-toggle");
    await mobileToggle.waitFor({ state: "visible" });
    await mobileToggle.click();
    expect(await mobileToggle.getAttribute("aria-expanded")).toBe("true");
    await expect.poll(() => mobileMainCard.locator(".inbox-thread-item").count()).toBe(8);
    await mobileMainCard.getByRole("button", { name: /^Answer/ }).click();

    const mobileAudit = await mobilePage.evaluate(() => {
      const g = globalThis as unknown as EvalGlobal;
      const toggle = g.document.querySelector(".inbox-comments-toggle");
      const ta = g.document.querySelector("textarea.inbox-reply-textarea");
      return {
        overflowX: g.document.documentElement.scrollWidth - g.innerWidth,
        toggleHeight: toggle?.getBoundingClientRect().height ?? 0,
        textareaFontSize: ta ? Number.parseFloat(g.getComputedStyle(ta).fontSize || "0") : 0,
      };
    });
    expect(mobileAudit.overflowX).toBeLessThanOrEqual(0);
    expect(mobileAudit.toggleHeight).toBeGreaterThanOrEqual(44);
    expect(mobileAudit.textareaFontSize).toBeGreaterThanOrEqual(16);

    expect(pageErrors).toEqual([]);
  }, 90_000);

  it("paginates /tasks beyond 100 items, shows accurate All total, and resolves ?selected= directly without silent fallback (Issue #215)", async () => {
    if (!packed || !browser) {
      throw new Error("Expected packed CLI and browser to be initialized in beforeAll");
    }

    const workDir = await mkdtemp(join(tmpdir(), "loredesk-ui-pagination-e2e-"));
    testCleanups.push(() => rm(workDir, { recursive: true, force: true }));
    const dbPath = join(workDir, "pagination.db");
    runNpx(packed.tarball, ["init", "--db", dbPath, "--json"], {
      cwd: workDir,
      env: packed.npxEnv,
    });
    const server: StartedServer = await startPackedServer(packed.tarball, dbPath, {
      cwd: workDir,
      env: packed.npxEnv,
    });
    testCleanups.push(() => server.stop());

    const seedClient = createClient({ baseUrl: server.url, actor: "agent:seeder" });
    const TOTAL = 115;
    const pageTwoTargetId = "tasks/t-p2t105";
    const pageTwoTargetTitle = "Page Two Target Task 105";

    // Seed 115 tasks in one atomic okf_import: 100 high-priority on page 1, 15 lower-priority on page 2
    const importFiles = Array.from({ length: TOTAL }, (_, idx) => {
      const num = String(idx).padStart(3, "0");
      const isTarget = idx === 105;
      const path = isTarget ? `${pageTwoTargetId}.md` : `tasks/t-pg${num}.md`;
      const title = isTarget ? pageTwoTargetTitle : `Seeded Task ${num}`;
      const priority = idx < 100 ? 1 : 3;
      return {
        path,
        content: `---\ntype: Task\ntitle: "${title}"\ntask:\n  kind: task\n  state: open\n  created_by: agent:worker\n  assignee: agent:worker\n  priority: ${priority}\n  sort_order: ${idx}\n---\n\nDetailed body for ${title}.\n`,
      };
    });
    const imported = await seedClient.okfImport({ files: importFiles });
    expect(imported.created).toBe(TOTAL);

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    testCleanups.push(() => context.close());
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    // 1. Direct ?selected=<page-2-task-id> resolves THAT EXACT task and shows outside-view notice
    await page.goto(`${server.url}/tasks?selected=${encodeURIComponent(pageTwoTargetId)}`, {
      waitUntil: "domcontentloaded",
    });
    await page
      .locator(".task-detail-title", { hasText: pageTwoTargetTitle })
      .waitFor({ state: "visible", timeout: 20_000 });
    expect(await page.locator(".task-detail-crumb").textContent()).toContain(pageTwoTargetId);
    expect(await page.locator(".task-detail-title").textContent()).toBe(pageTwoTargetTitle);
    const outsideNotice = page.getByTestId("selected-outside-view-notice");
    await outsideNotice.waitFor({ state: "visible" });
    expect(await outsideNotice.textContent()).toContain(
      "Task is outside the currently loaded page.",
    );

    // 2. Direct ?selected=tasks%2Ft-does-not-exist shows task-not-found-state and NEVER falls back to task 0
    await page.goto(`${server.url}/tasks?selected=tasks%2Ft-does-not-exist`, {
      waitUntil: "domcontentloaded",
    });
    const notFound = page.getByTestId("task-not-found-state");
    await notFound.waitFor({ state: "visible", timeout: 20_000 });
    expect(await notFound.textContent()).toContain("tasks/t-does-not-exist");
    expect(await page.locator(".task-detail-title").count()).toBe(0);

    // 3. Open /tasks, switch to All, assert All tab shows 115, click Load more -> all 115 load
    await page.goto(`${server.url}/tasks`, { waitUntil: "domcontentloaded" });
    const allTab = page.getByRole("tab", { name: /^All\b/ });
    await allTab.waitFor({ state: "visible", timeout: 20_000 });
    await expect.poll(() => allTab.textContent()).toContain("115");
    await allTab.click();

    await expect.poll(() => page.locator(".task-card").count()).toBe(100);
    const loadMoreBar = page.getByTestId("tasks-load-more-bar");
    await loadMoreBar.waitFor({ state: "visible" });
    expect(await loadMoreBar.textContent()).toContain("Showing 100 of 115 tasks");

    await page.getByTestId("tasks-load-more").click();
    await expect.poll(() => page.locator(".task-card").count(), { timeout: 20_000 }).toBe(115);
    await page
      .locator(".task-card", { hasText: pageTwoTargetTitle })
      .first()
      .waitFor({ state: "visible" });
    expect(await page.getByTestId("tasks-load-more").count()).toBe(0);

    // Check zero horizontal overflow on desktop 1440px
    const desktopOverflow = await page.evaluate(() => {
      const g = globalThis as unknown as {
        innerWidth: number;
        document: { documentElement: { scrollWidth: number } };
      };
      return g.document.documentElement.scrollWidth - g.innerWidth;
    });
    expect(desktopOverflow).toBeLessThanOrEqual(0);

    expect(pageErrors).toEqual([]);
  }, 90_000);

  it("supports /tasks search by ID beyond page 1, combined filters + pagination, ?selected= outside filters, / shortcut, and mobile layout (Issue #216)", async () => {
    if (!packed || !browser) {
      throw new Error("Expected packed CLI and browser to be initialized in beforeAll");
    }

    const workDir = await mkdtemp(join(tmpdir(), "loredesk-ui-search-filters-e2e-"));
    testCleanups.push(() => rm(workDir, { recursive: true, force: true }));
    const dbPath = join(workDir, "search-filters.db");
    runNpx(packed.tarball, ["init", "--db", dbPath, "--json"], {
      cwd: workDir,
      env: packed.npxEnv,
    });
    const server: StartedServer = await startPackedServer(packed.tarball, dbPath, {
      cwd: workDir,
      env: packed.npxEnv,
    });
    testCleanups.push(() => server.stop());

    const seedClient = createClient({ baseUrl: server.url, actor: "agent:seeder" });
    await seedClient.projectCreate({
      slug: "alpha",
      title: "Alpha Project",
      goal: "Alpha project goal",
    });
    await seedClient.projectCreate({
      slug: "beta",
      title: "Beta Project",
      goal: "Beta project goal",
    });

    // Seed 130 tasks:
    // - 110 open priority-1 tasks in projects/alpha assigned to agent:worker (so >100 items on filtered Load more)
    // - 15 open priority-2 unassigned tasks without a project (matching __none__)
    // - 5 special tasks beyond index 120 including explicit E02-S04, tasks/t-eheyks, and a done priority-0 task in beta
    const files: Array<{ path: string; content: string }> = [];
    for (let i = 0; i < 110; i++) {
      const num = String(i).padStart(3, "0");
      files.push({
        path: `tasks/t-alp${num}.md`,
        content: `---\ntype: Task\ntitle: "Alpha Worker Task ${num}"\ntask:\n  kind: task\n  state: open\n  created_by: agent:worker\n  assignee: agent:worker\n  project: projects/alpha\n  priority: 1\n  sort_order: ${i}\n---\n\nAlpha body ${num}.\n`,
      });
    }
    for (let i = 0; i < 15; i++) {
      const num = String(i).padStart(2, "0");
      files.push({
        path: `tasks/t-free${num}.md`,
        content: `---\ntype: Task\ntitle: "Unassigned No Project ${num}"\ntask:\n  kind: task\n  state: open\n  created_by: agent:worker\n  priority: 2\n  sort_order: ${200 + i}\n---\n\nUnassigned body ${num}.\n`,
      });
    }
    files.push(
      {
        path: "tasks/e02-s04.md",
        content: `---\ntype: Task\ntitle: "Story E02-S04 Deep Page Target"\ntask:\n  kind: task\n  state: open\n  created_by: agent:worker\n  assignee: agent:reviewer\n  project: projects/beta\n  priority: 0\n  sort_order: 500\n---\n\nStory body with literal 100% done_now marker.\n`,
      },
      {
        path: "tasks/t-eheyks.md",
        content: `---\ntype: Task\ntitle: "Generated ID Deep Target"\ntask:\n  kind: task\n  state: done\n  created_by: agent:worker\n  assignee: agent:reviewer\n  project: projects/beta\n  priority: 3\n  sort_order: 501\n---\n\nDone task body.\n`,
      },
    );
    const imported = await seedClient.okfImport({ files });
    expect(imported.created).toBe(127);

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    testCleanups.push(() => context.close());
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.goto(`${server.url}/tasks`, { waitUntil: "domcontentloaded" });
    const allTab = page.getByRole("tab", { name: /^All\b/ });
    await allTab.waitFor({ state: "visible", timeout: 20_000 });
    await allTab.click();

    // No duplicate project select in title line
    expect(await page.locator(".tasks-title-line select").count()).toBe(0);
    expect(await page.getByTestId("tasks-project-filter").count()).toBe(1);

    // 1. `/` keyboard shortcut focuses #tasks-search-input on /tasks
    await page.keyboard.press("/");
    const activeElId = await page.evaluate(() => {
      const g = globalThis as unknown as {
        document: { activeElement?: { id?: string } | null };
      };
      return g.document.activeElement?.id ?? "";
    });
    expect(activeElId).toBe("tasks-search-input");

    // 2. Search by task ID outside page 1 (E02-S04, tasks/e02-s04, and substring eheyks)
    const searchInput = page.getByTestId("tasks-search-input");
    await searchInput.fill("E02-S04");
    await expect
      .poll(() => page.getByTestId("tasks-filter-count").textContent(), { timeout: 10_000 })
      .toContain("1 matching task");
    await page
      .locator(".task-card", { hasText: "Story E02-S04 Deep Page Target" })
      .first()
      .waitFor({ state: "visible" });

    // Clear with Escape (first Escape clears query, keeps focus)
    await searchInput.press("Escape");
    expect(await searchInput.inputValue()).toBe("");

    // Substring search for tasks/t-eheyks (outside first 100)
    await searchInput.fill("eheyks");
    await expect
      .poll(() => page.getByTestId("tasks-filter-count").textContent(), { timeout: 10_000 })
      .toContain("1 matching task");
    await page
      .locator(".task-card", { hasText: "Generated ID Deep Target" })
      .first()
      .waitFor({ state: "visible" });

    // Clear via Clear filters button
    await page.getByTestId("tasks-filter-clear").click();
    expect(await searchInput.inputValue()).toBe("");
    await expect.poll(() => page.locator(".task-card").count(), { timeout: 10_000 }).toBe(100);

    // 3. Combined filters (project + status + assignee + priority) + pagination
    await page.getByTestId("tasks-project-filter").selectOption("projects/alpha");
    await page.getByTestId("tasks-status-filter").selectOption("open");
    await page.getByTestId("tasks-assignee-filter").selectOption("agent:");
    await page.getByTestId("tasks-priority-filter").selectOption("1");

    await expect
      .poll(() => page.getByTestId("tasks-filter-count").textContent(), { timeout: 10_000 })
      .toContain("110 matching tasks");
    expect(await page.getByTestId("tasks-load-more-bar").textContent()).toContain(
      "Showing 100 of 110 matching tasks",
    );

    // Load more preserves active filters -> loads remaining 10 (total 110)
    await page.getByTestId("tasks-load-more").click();
    await expect.poll(() => page.locator(".task-card").count(), { timeout: 15_000 }).toBe(110);

    // Changing a filter resets offset back to page 1 (and __none__ works for project + assignee)
    await page.getByTestId("tasks-project-filter").selectOption("__none__");
    await page.getByTestId("tasks-assignee-filter").selectOption("__none__");
    await page.getByTestId("tasks-priority-filter").selectOption("2");
    await expect
      .poll(() => page.getByTestId("tasks-filter-count").textContent(), { timeout: 10_000 })
      .toContain("15 matching tasks");
    await expect.poll(() => page.locator(".task-card").count(), { timeout: 10_000 }).toBe(15);

    // 4. ?selected=<id> outside active filters shows exact notice + Clear filters restores list while keeping selection
    await page.goto(
      `${server.url}/tasks?selected=${encodeURIComponent("tasks/e02-s04")}&q=no-such-match-xyz&tab=all`,
      { waitUntil: "domcontentloaded" },
    );
    await page
      .locator(".task-detail-title", { hasText: "Story E02-S04 Deep Page Target" })
      .waitFor({ state: "visible", timeout: 20_000 });
    const outsideNotice = page.getByTestId("selected-outside-view-notice");
    await outsideNotice.waitFor({ state: "visible" });
    expect(await outsideNotice.textContent()).toContain(
      "This task doesn't match your active filters.",
    );
    await page.getByTestId("outside-notice-clear-filters").click();
    // List is restored AND selection stays on E02-S04
    await expect.poll(() => page.locator(".task-card").count(), { timeout: 15_000 }).toBe(100);
    expect(await page.locator(".task-detail-title").textContent()).toBe(
      "Story E02-S04 Deep Page Target",
    );

    // 5. Mobile 390x844 audit: 0 overflow, Filters toggle opens panel, touch targets >= 44px, font-size >= 16px
    const mobileContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
    testCleanups.push(() => mobileContext.close());
    const mobilePage = await mobileContext.newPage();
    mobilePage.on("pageerror", (err) => pageErrors.push(err.message));

    await mobilePage.goto(`${server.url}/tasks?tab=all`, { waitUntil: "domcontentloaded" });
    await mobilePage
      .getByTestId("tasks-search-input")
      .waitFor({ state: "visible", timeout: 20_000 });
    const toggleBtn = mobilePage.getByTestId("tasks-filter-toggle");
    await toggleBtn.waitFor({ state: "visible" });
    await toggleBtn.click();
    await mobilePage.getByTestId("tasks-filter-panel").waitFor({ state: "visible" });

    const mobileAudit = await mobilePage.evaluate(() => {
      const g = globalThis as unknown as {
        innerWidth: number;
        getComputedStyle: (el: unknown) => { fontSize: string };
        document: {
          documentElement: { scrollWidth: number };
          querySelector: (sel: string) => {
            getBoundingClientRect: () => { height: number; width: number };
          } | null;
        };
      };
      const searchEl = g.document.querySelector("#tasks-search-input");
      const toggleEl = g.document.querySelector('[data-testid="tasks-filter-toggle"]');
      const projectEl = g.document.querySelector("#tasks-project-filter-select");
      return {
        overflowX: g.document.documentElement.scrollWidth - g.innerWidth,
        searchHeight: searchEl?.getBoundingClientRect().height ?? 0,
        searchFontSize: searchEl ? Number.parseFloat(g.getComputedStyle(searchEl).fontSize) : 0,
        toggleHeight: toggleEl?.getBoundingClientRect().height ?? 0,
        selectHeight: projectEl?.getBoundingClientRect().height ?? 0,
        selectFontSize: projectEl ? Number.parseFloat(g.getComputedStyle(projectEl).fontSize) : 0,
      };
    });
    expect(mobileAudit.overflowX).toBeLessThanOrEqual(0);
    expect(mobileAudit.searchHeight).toBeGreaterThanOrEqual(44);
    expect(mobileAudit.searchFontSize).toBeGreaterThanOrEqual(16);
    expect(mobileAudit.toggleHeight).toBeGreaterThanOrEqual(44);
    expect(mobileAudit.selectHeight).toBeGreaterThanOrEqual(44);
    expect(mobileAudit.selectFontSize).toBeGreaterThanOrEqual(16);

    expect(pageErrors).toEqual([]);
  }, 90_000);

  it("My tasks server-side tabs: exact counts, sidebar badge 1:1 parity, project filter, and tab Load more with >250 tasks", async () => {
    if (!packed || !browser) {
      throw new Error("Expected packed CLI and browser to be initialized in beforeAll");
    }

    const workDir = await mkdtemp(join(tmpdir(), "loredesk-ui-server-tabs-e2e-"));
    testCleanups.push(() => rm(workDir, { recursive: true, force: true }));
    const dbPath = join(workDir, "server-tabs.db");
    runNpx(packed.tarball, ["init", "--db", dbPath, "--json"], {
      cwd: workDir,
      env: packed.npxEnv,
    });
    const server: StartedServer = await startPackedServer(packed.tarball, dbPath, {
      cwd: workDir,
      env: packed.npxEnv,
    });
    testCleanups.push(() => server.stop());

    const humanClient = createClient({ baseUrl: server.url, actor: "human:local" });
    const seedClient = createClient({ baseUrl: server.url, actor: "agent:seeder" });

    await humanClient.projectCreate({
      slug: "om-data-plane",
      title: "OM Data Plane",
      goal: "Data plane work",
    });
    await humanClient.projectCreate({
      slug: "other-proj",
      title: "Other Project",
      goal: "Other work",
    });

    // Seed older active tasks first:
    // - 115 Needs you tasks for human:local (65 in om-data-plane incl. 2 blocked, 50 in other-proj)
    // - 7 Waiting on agents tasks (4 in om-data-plane, 3 in other-proj)
    // - 3 Created by me done tasks (2 in om-data-plane, 1 in other-proj)
    const olderFiles: Array<{ path: string; content: string }> = [];
    for (let i = 0; i < 115; i++) {
      const n = String(i).padStart(3, "0");
      const project = i < 65 ? "projects/om-data-plane" : "projects/other-proj";
      const state = i < 2 ? "blocked" : "open";
      olderFiles.push({
        path: `tasks/t-ny${n}.md`,
        content: `---\ntype: Task\ntitle: "Needs You Item ${n}"\ntask:\n  kind: task\n  state: ${state}\n  created_by: agent:worker\n  assignee: human:local\n  project: ${project}\n  priority: 2\n---\n\nNeeds your review ${n}.\n`,
      });
    }
    for (let i = 0; i < 7; i++) {
      const project = i < 4 ? "projects/om-data-plane" : "projects/other-proj";
      olderFiles.push({
        path: `tasks/t-wa00${i}.md`,
        content: `---\ntype: Task\ntitle: "Waiting Agent Item ${i}"\ntask:\n  kind: task\n  state: open\n  created_by: human:local\n  assignee: agent:worker\n  project: ${project}\n  priority: 2\n---\n\nDelegated to agent ${i}.\n`,
      });
    }
    for (let i = 0; i < 3; i++) {
      const project = i < 2 ? "projects/om-data-plane" : "projects/other-proj";
      olderFiles.push({
        path: `tasks/t-cd00${i}.md`,
        content: `---\ntype: Task\ntitle: "Created Done Item ${i}"\ntask:\n  kind: task\n  state: done\n  created_by: human:local\n  assignee: agent:worker\n  project: ${project}\n  priority: 2\n  result: Done\n---\n\nAlready done ${i}.\n`,
      });
    }
    const impOlder = await seedClient.okfImport({ files: olderFiles });
    expect(impOlder.created).toBe(125);

    // Wait briefly so the 150 done tasks get a strictly newer updated_at timestamp
    await new Promise((r) => setTimeout(r, 50));

    // Seed 150 NEWER done tasks (90 in om-data-plane, 60 in other-proj)
    const newerDoneFiles = Array.from({ length: 150 }, (_, i) => {
      const n = String(i).padStart(3, "0");
      const project = i < 90 ? "projects/om-data-plane" : "projects/other-proj";
      return {
        path: `tasks/t-dn${n}.md`,
        content: `---\ntype: Task\ntitle: "Newer Done Task ${n}"\ntask:\n  kind: task\n  state: done\n  created_by: agent:worker\n  assignee: agent:worker\n  project: ${project}\n  priority: 2\n  result: Completed\n---\n\nCompleted ${n}.\n`,
      };
    });
    const impNewer = await seedClient.okfImport({ files: newerDoneFiles });
    expect(impNewer.created).toBe(150);

    // Sanity check: orient().my_open_tasks excludes the 2 blocked tasks (113), while Needs you has 115
    const orient = await humanClient.orient();
    expect(orient.my_open_tasks).toHaveLength(113);

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    testCleanups.push(() => context.close());
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.goto(`${server.url}/tasks`, { waitUntil: "domcontentloaded" });
    await page.getByRole("heading", { level: 1, name: "My tasks" }).waitFor({ state: "visible" });

    const needsYouTab = page.getByRole("tab", { name: /^Needs you\b/ });
    const waitingTab = page.getByRole("tab", { name: /^Waiting on agents\b/ });
    const createdTab = page.getByRole("tab", { name: /^Created by me\b/ });
    const allTab = page.getByRole("tab", { name: /^All\b/ });
    const myTasksNavLink = page
      .getByRole("navigation", { name: "Primary navigation" })
      .getByRole("link", { name: /My tasks/ });

    // 1. All projects: exact tab counts despite 150 newer done tasks, and sidebar badge === Needs you (115, not 113!)
    await expect.poll(() => needsYouTab.textContent(), { timeout: 20_000 }).toContain("115");
    await expect.poll(() => waitingTab.textContent(), { timeout: 20_000 }).toContain("7");
    await expect.poll(() => createdTab.textContent(), { timeout: 20_000 }).toContain("10");
    await expect.poll(() => allTab.textContent(), { timeout: 20_000 }).toContain("275");
    await expect
      .poll(() => myTasksNavLink.locator(".nav-badge").textContent(), { timeout: 20_000 })
      .toBe("115");

    // 2. Needs you page 1 has 100 inbox cards + Load more loads remaining 15 -> 115 cards total
    await expect.poll(() => page.getByTestId("inbox-card").count(), { timeout: 20_000 }).toBe(100);
    const loadMoreBar = page.getByTestId("tasks-load-more-bar");
    await loadMoreBar.waitFor({ state: "visible" });
    expect(await loadMoreBar.textContent()).toContain("Showing 100 of 115 tasks");

    await page.getByTestId("tasks-load-more").click();
    await expect.poll(() => page.getByTestId("inbox-card").count(), { timeout: 20_000 }).toBe(115);
    expect(await page.getByTestId("tasks-load-more").count()).toBe(0);

    // 3. Project filter updates all tab counts accurately (strictly <= All projects counts), while sidebar badge stays 115
    await page.getByTestId("tasks-project-filter").selectOption("projects/om-data-plane");
    await expect.poll(() => needsYouTab.textContent(), { timeout: 20_000 }).toContain("65");
    await expect.poll(() => waitingTab.textContent(), { timeout: 20_000 }).toContain("4");
    await expect.poll(() => createdTab.textContent(), { timeout: 20_000 }).toContain("6");
    await expect.poll(() => allTab.textContent(), { timeout: 20_000 }).toContain("161");
    await expect.poll(() => page.getByTestId("inbox-card").count(), { timeout: 20_000 }).toBe(65);
    expect(await myTasksNavLink.locator(".nav-badge").textContent()).toBe("115");

    // 4. Switching to Waiting on agents loads its 4 server-filtered tasks in OM Data Plane
    await waitingTab.click();
    await expect.poll(() => page.locator(".task-card").count(), { timeout: 20_000 }).toBe(4);
    await page
      .locator(".task-card", { hasText: "Waiting Agent Item 0" })
      .first()
      .waitFor({ state: "visible" });

    // Switching to Created by me loads all 6 server-filtered tasks in OM Data Plane
    await createdTab.click();
    await expect.poll(() => page.locator(".task-card").count(), { timeout: 20_000 }).toBe(6);

    expect(pageErrors).toEqual([]);
  }, 90_000);

  it("wraps long unbroken tokens in task cards, detail headings, project cards, and concept rows without horizontal overflow", async () => {
    if (!packed || !browser) {
      throw new Error("Expected packed CLI and browser to be initialized in beforeAll");
    }

    const workDir = await mkdtemp(join(tmpdir(), "loredesk-ui-title-wrap-e2e-"));
    testCleanups.push(() => rm(workDir, { recursive: true, force: true }));
    const dbPath = join(workDir, "title-wrap.db");

    runNpx(packed.tarball, ["init", "--db", dbPath, "--json"], {
      cwd: workDir,
      env: packed.npxEnv,
    });
    const server: StartedServer = await startPackedServer(packed.tarball, dbPath, {
      cwd: workDir,
      env: packed.npxEnv,
    });
    testCleanups.push(() => server.stop());

    const humanClient = createClient({ baseUrl: server.url, actor: "human:local" });
    const longTaskTitle =
      "Investigate: DuckDB iceberg extension crashes on UPDATE/DELETE/MERGE/iceberg_expire_snapshots (allocator.cpp:279)";
    const longProjectTitle =
      "DuckDB/Iceberg/UPDATE/DELETE/MERGE/iceberg_expire_snapshots_stability_project";
    const longConceptTitle =
      "Runbook: UPDATE/DELETE/MERGE/iceberg_expire_snapshots_allocator_crash_recovery_with_a_very_long_unbroken_identifier_for_fluid_layout_wrap";

    const project = await humanClient.projectCreate({
      slug: "duckdb-iceberg-stability",
      title: longProjectTitle,
      goal: "Track DuckDB iceberg extension crashes.",
    });

    const task = await humanClient.taskCreate({
      title: longTaskTitle,
      body: "Reproduce crash on `UPDATE/DELETE/MERGE/iceberg_expire_snapshots`.",
      project: project.id,
      assignee: "agent:worker",
      priority: 1,
    });

    const inboxTask = await humanClient.taskCreate({
      title: longTaskTitle,
      body: "Approve crash workaround for `UPDATE/DELETE/MERGE/iceberg_expire_snapshots`.",
      project: project.id,
      assignee: "human:local",
      priority: 1,
    });

    await humanClient.write({
      id: "runbooks/iceberg-allocator-crash",
      type: "Runbook",
      title: longConceptTitle,
      body: "Details for allocator.cpp:279.",
    });

    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    testCleanups.push(() => context.close());
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    const measureContainment = async (containerSelector: string, textSelector: string) =>
      page.evaluate(
        ({ cSel, tSel }) => {
          type RectLike = { left: number; right: number; width: number; height: number };
          type NodeLike = { nodeType: number; textContent: string | null; childNodes: NodeLike[] };
          type ElLike = NodeLike & {
            scrollWidth: number;
            clientWidth: number;
            getBoundingClientRect: () => RectLike;
            querySelector: (sel: string) => ElLike | null;
          };
          type StyleLike = {
            paddingRight: string;
            borderRightWidth: string;
            overflowWrap: string;
            wordBreak: string;
          };
          const g = globalThis as unknown as {
            innerWidth: number;
            getComputedStyle: (el: ElLike) => StyleLike;
            document: {
              documentElement: { scrollWidth: number };
              querySelector: (sel: string) => ElLike | null;
              createRange: () => {
                selectNodeContents: (n: NodeLike) => void;
                getClientRects: () => ArrayLike<RectLike>;
              };
            };
          };

          const container = g.document.querySelector(cSel);
          if (!container) throw new Error(`Missing container: ${cSel}`);
          const target = container.querySelector(tSel) ?? g.document.querySelector(tSel);
          if (!target) throw new Error(`Missing target: ${tSel}`);

          const containerRect = container.getBoundingClientRect();
          const containerStyle = g.getComputedStyle(container);
          const containerContentRight =
            containerRect.right -
            Number.parseFloat(containerStyle.paddingRight || "0") -
            Number.parseFloat(containerStyle.borderRightWidth || "0");
          const targetRect = target.getBoundingClientRect();
          const targetStyle = g.getComputedStyle(target);

          const textRects: RectLike[] = [];
          const walk = (node: NodeLike) => {
            if (node.nodeType === 3 && (node.textContent ?? "").trim().length > 0) {
              const range = g.document.createRange();
              range.selectNodeContents(node);
              const rects = range.getClientRects();
              for (let i = 0; i < rects.length; i++) {
                const r = rects[i];
                if (r && r.width > 0 && r.height > 0) textRects.push(r);
              }
              return;
            }
            for (let i = 0; i < node.childNodes.length; i++) {
              const child = node.childNodes[i];
              if (child) walk(child);
            }
          };
          walk(target);

          const maxTextRight = textRects.reduce((max, r) => Math.max(max, r.right), 0);
          return {
            containerRight: containerRect.right,
            containerContentRight,
            targetRight: targetRect.right,
            maxTextRight,
            textRectCount: textRects.length,
            overflowWrap: targetStyle.overflowWrap,
            wordBreak: targetStyle.wordBreak,
            containerOverflowX: container.scrollWidth - container.clientWidth,
            pageOverflowX: g.document.documentElement.scrollWidth - g.innerWidth,
          };
        },
        { cSel: containerSelector, tSel: textSelector },
      );

    // 1. My tasks split view (All tab): left task card title + right detail heading
    await page.goto(`${server.url}/tasks?tab=all&selected=${encodeURIComponent(task.id)}`, {
      waitUntil: "domcontentloaded",
    });
    await page
      .locator(".task-card .task-card-title", { hasText: longTaskTitle })
      .first()
      .waitFor({ state: "visible", timeout: 20_000 });
    await page
      .locator(".task-detail-title", { hasText: longTaskTitle })
      .waitFor({ state: "visible", timeout: 20_000 });

    const cardMetrics = await measureContainment(".task-card", ".task-card-title");
    expect(cardMetrics.overflowWrap).toBe("anywhere");
    expect(cardMetrics.wordBreak).toBe("normal");
    expect(cardMetrics.targetRight).toBeLessThanOrEqual(cardMetrics.containerRight);
    expect(cardMetrics.maxTextRight).toBeLessThanOrEqual(cardMetrics.containerRight);
    expect(cardMetrics.maxTextRight).toBeLessThanOrEqual(cardMetrics.containerContentRight + 1);
    expect(cardMetrics.textRectCount).toBeGreaterThan(1);
    expect(cardMetrics.containerOverflowX).toBeLessThanOrEqual(0);
    expect(cardMetrics.pageOverflowX).toBeLessThanOrEqual(0);

    const listColOverflowX = await page.evaluate(() => {
      const g = globalThis as unknown as {
        document: {
          querySelector: (sel: string) => { scrollWidth: number; clientWidth: number } | null;
        };
      };
      const el = g.document.querySelector(".tasks-list-col");
      if (!el) throw new Error("Missing .tasks-list-col");
      return el.scrollWidth - el.clientWidth;
    });
    expect(listColOverflowX).toBeLessThanOrEqual(0);

    const detailMetrics = await measureContainment(".task-detail-col", ".task-detail-title");
    expect(detailMetrics.overflowWrap).toBe("anywhere");
    expect(detailMetrics.wordBreak).toBe("normal");
    expect(detailMetrics.targetRight).toBeLessThanOrEqual(detailMetrics.containerRight);
    expect(detailMetrics.maxTextRight).toBeLessThanOrEqual(detailMetrics.containerRight);
    expect(detailMetrics.maxTextRight).toBeLessThanOrEqual(detailMetrics.containerContentRight + 1);
    expect(detailMetrics.textRectCount).toBeGreaterThan(1);
    expect(detailMetrics.containerOverflowX).toBeLessThanOrEqual(0);
    expect(detailMetrics.pageOverflowX).toBeLessThanOrEqual(0);

    // 1b. My tasks Needs you inbox card
    await page.goto(`${server.url}/tasks?selected=${encodeURIComponent(inboxTask.id)}`, {
      waitUntil: "domcontentloaded",
    });
    await page
      .locator(".inbox-card .inbox-card-title", { hasText: longTaskTitle })
      .first()
      .waitFor({ state: "visible", timeout: 20_000 });
    const inboxMetrics = await measureContainment(".inbox-card", ".inbox-card-title");
    expect(inboxMetrics.overflowWrap).toBe("anywhere");
    expect(inboxMetrics.wordBreak).toBe("normal");
    expect(inboxMetrics.targetRight).toBeLessThanOrEqual(inboxMetrics.containerRight);
    expect(inboxMetrics.maxTextRight).toBeLessThanOrEqual(inboxMetrics.containerContentRight + 1);
    expect(inboxMetrics.containerOverflowX).toBeLessThanOrEqual(0);
    expect(inboxMetrics.pageOverflowX).toBeLessThanOrEqual(0);

    // 2. Standalone task/concept page heading
    await page.goto(`${server.url}/concepts/${task.id}`, { waitUntil: "domcontentloaded" });
    await page
      .locator(".concept-title", { hasText: longTaskTitle })
      .waitFor({ state: "visible", timeout: 20_000 });
    const conceptHeadingMetrics = await measureContainment(".concept-main-col", ".concept-title");
    expect(conceptHeadingMetrics.overflowWrap).toBe("anywhere");
    expect(conceptHeadingMetrics.wordBreak).toBe("normal");
    expect(conceptHeadingMetrics.targetRight).toBeLessThanOrEqual(
      conceptHeadingMetrics.containerRight,
    );
    expect(conceptHeadingMetrics.maxTextRight).toBeLessThanOrEqual(
      conceptHeadingMetrics.containerContentRight + 1,
    );
    expect(conceptHeadingMetrics.textRectCount).toBeGreaterThan(1);
    expect(conceptHeadingMetrics.pageOverflowX).toBeLessThanOrEqual(0);

    // 3. Projects list card and project detail page heading
    await page.goto(`${server.url}/projects`, { waitUntil: "domcontentloaded" });
    await page
      .locator(".grid-2 .card strong", { hasText: longProjectTitle })
      .waitFor({ state: "visible", timeout: 20_000 });
    const projectCardMetrics = await measureContainment(".grid-2 .card", "strong");
    expect(projectCardMetrics.overflowWrap).toBe("anywhere");
    expect(projectCardMetrics.wordBreak).toBe("normal");
    expect(projectCardMetrics.targetRight).toBeLessThanOrEqual(projectCardMetrics.containerRight);
    expect(projectCardMetrics.maxTextRight).toBeLessThanOrEqual(
      projectCardMetrics.containerContentRight + 1,
    );
    expect(projectCardMetrics.textRectCount).toBeGreaterThan(1);
    expect(projectCardMetrics.containerOverflowX).toBeLessThanOrEqual(0);
    expect(projectCardMetrics.pageOverflowX).toBeLessThanOrEqual(0);

    await page.goto(`${server.url}/projects/duckdb-iceberg-stability`, {
      waitUntil: "domcontentloaded",
    });
    await page
      .locator(".project-title-group .page-title", { hasText: longProjectTitle })
      .waitFor({ state: "visible", timeout: 20_000 });
    const projectDetailMetrics = await measureContainment(".project-title-group", ".page-title");
    expect(projectDetailMetrics.overflowWrap).toBe("anywhere");
    expect(projectDetailMetrics.wordBreak).toBe("normal");
    expect(projectDetailMetrics.targetRight).toBeLessThanOrEqual(
      projectDetailMetrics.containerRight,
    );
    expect(projectDetailMetrics.maxTextRight).toBeLessThanOrEqual(
      projectDetailMetrics.containerRight + 1,
    );
    expect(projectDetailMetrics.pageOverflowX).toBeLessThanOrEqual(0);

    // 4. Home page folder concept row
    await page.goto(`${server.url}/?under=runbooks`, { waitUntil: "domcontentloaded" });
    await page
      .locator('.list-item a[href="/concepts/runbooks/iceberg-allocator-crash"]', {
        hasText: longConceptTitle,
      })
      .waitFor({ state: "visible", timeout: 20_000 });
    const conceptRowMetrics = await measureContainment(
      '.list-item:has(a[href="/concepts/runbooks/iceberg-allocator-crash"])',
      "a",
    );
    expect(conceptRowMetrics.overflowWrap).toBe("anywhere");
    expect(conceptRowMetrics.wordBreak).toBe("normal");
    expect(conceptRowMetrics.targetRight).toBeLessThanOrEqual(conceptRowMetrics.containerRight);
    expect(conceptRowMetrics.maxTextRight).toBeLessThanOrEqual(
      conceptRowMetrics.containerContentRight + 1,
    );
    expect(conceptRowMetrics.textRectCount).toBeGreaterThan(1);
    expect(conceptRowMetrics.containerOverflowX).toBeLessThanOrEqual(0);
    expect(conceptRowMetrics.pageOverflowX).toBeLessThanOrEqual(0);

    expect(pageErrors).toEqual([]);
  }, 60_000);

  it("renders a 6-column Markdown Pass summary table on a Concept page without desktop horizontal overflow while staying mobile-safe", async () => {
    if (!packed || !browser) {
      throw new Error("Expected packed CLI and browser to be initialized in beforeAll");
    }

    const workDir = await mkdtemp(join(tmpdir(), "loredesk-ui-concept-table-e2e-"));
    testCleanups.push(() => rm(workDir, { recursive: true, force: true }));
    const dbPath = join(workDir, "concept-table.db");

    runNpx(packed.tarball, ["init", "--db", dbPath, "--json"], {
      cwd: workDir,
      env: packed.npxEnv,
    });
    const server: StartedServer = await startPackedServer(packed.tarball, dbPath, {
      cwd: workDir,
      env: packed.npxEnv,
    });
    testCleanups.push(() => server.stop());

    const humanClient = createClient({ baseUrl: server.url, actor: "human:local" });
    await humanClient.write({
      id: "dream-journal/2026-04-12",
      type: "Note",
      title: "Dream Journal — 2026-04-12",
      body: [
        "loredesk-sleeper consolidated desk using anthropic/claude-sonnet-4-20250514.",
        "",
        "### Pass summary",
        "",
        "| Pass | Inspected | Proposed | Skipped (existing) | LLM calls | Tokens |",
        "| --- | ---: | ---: | ---: | ---: | ---: |",
        "| contradictions | 12 | 2 | 1 | 3 | 4200 |",
        "| gaps | 8 | 1 | 0 | 2 | 2850 |",
        "| staleness (budget reached) | 0 | 0 | 0 | 0 | 0 |",
        "",
        "Totals: 3 proposed, 7050 tokens, est. $0.0421 USD.",
        "",
        "```json",
        '{"pass": "contradictions", "inspected": 12, "proposed": 2, "skipped_existing": 1, "llm_calls": 3, "tokens": 4200}',
        "```",
      ].join("\n"),
    });

    const conceptUrl = `${server.url}/concepts/dream-journal/2026-04-12`;
    const activeBrowser = browser;

    const measureConceptTable = async (viewport: { width: number; height: number }) => {
      const ctx = await activeBrowser.newContext({ viewport });
      testCleanups.push(() => ctx.close());
      const page = await ctx.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message));

      await page.goto(conceptUrl, { waitUntil: "domcontentloaded" });
      await page
        .locator(".concept-title", { hasText: "Dream Journal — 2026-04-12" })
        .waitFor({ state: "visible", timeout: 20_000 });
      await page.locator(".md-table-wrap table").waitFor({ state: "visible", timeout: 20_000 });

      const metrics = await page.evaluate(() => {
        type RectLike = { left: number; right: number; width: number; height: number };
        type ElLike = {
          scrollWidth: number;
          clientWidth: number;
          getBoundingClientRect: () => RectLike;
          querySelector: (sel: string) => ElLike | null;
          querySelectorAll: (sel: string) => ArrayLike<ElLike>;
        };
        const g = globalThis as unknown as {
          innerWidth: number;
          getComputedStyle: (el: ElLike) => { overflowX: string };
          document: {
            documentElement: { scrollWidth: number };
            querySelector: (sel: string) => ElLike | null;
          };
        };

        const mainCol = g.document.querySelector(".concept-main-col");
        const measure = g.document.querySelector(".concept-reading-measure");
        const wrap = g.document.querySelector(".md-table-wrap");
        const table = wrap?.querySelector("table") ?? null;
        const codeBlock = g.document.querySelector(".markdown pre.md-code-block");
        if (!mainCol || !measure || !wrap || !table || !codeBlock) {
          throw new Error("Missing expected ConceptPage table layout elements");
        }

        const headers = Array.from(table.querySelectorAll("thead th"));
        const firstThRect = headers[0]?.getBoundingClientRect();
        const lastThRect = headers[headers.length - 1]?.getBoundingClientRect();
        const mainColRect = mainCol.getBoundingClientRect();
        const measureRect = measure.getBoundingClientRect();
        const wrapRect = wrap.getBoundingClientRect();
        const tableRect = table.getBoundingClientRect();
        const codeRect = codeBlock.getBoundingClientRect();

        return {
          headerCount: headers.length,
          mainColRight: mainColRect.right,
          measureWidth: measureRect.width,
          wrapLeft: wrapRect.left,
          wrapRight: wrapRect.right,
          wrapClientWidth: wrap.clientWidth,
          wrapScrollWidth: wrap.scrollWidth,
          wrapOverflowXStyle: g.getComputedStyle(wrap).overflowX,
          tableWidth: tableRect.width,
          codeWidth: codeRect.width,
          firstColLeft: firstThRect?.left ?? 0,
          lastColRight: lastThRect?.right ?? 0,
          pageOverflowX: g.document.documentElement.scrollWidth - g.innerWidth,
        };
      });

      expect(pageErrors).toEqual([]);
      return metrics;
    };

    // 1. Desktop 1280px: 6-column Pass summary table fits without horizontal overflow and uses >640px container
    const desktop1280 = await measureConceptTable({ width: 1280, height: 900 });
    expect(desktop1280.headerCount).toBe(6);
    expect(desktop1280.measureWidth).toBeGreaterThan(680);
    expect(desktop1280.wrapClientWidth).toBeGreaterThan(680);
    expect(desktop1280.wrapClientWidth).toBeGreaterThanOrEqual(desktop1280.measureWidth - 2);
    expect(desktop1280.wrapScrollWidth).toBeLessThanOrEqual(desktop1280.wrapClientWidth);
    expect(desktop1280.tableWidth).toBeLessThanOrEqual(desktop1280.wrapClientWidth + 1);
    expect(desktop1280.firstColLeft).toBeGreaterThanOrEqual(desktop1280.wrapLeft - 1);
    expect(desktop1280.lastColRight).toBeLessThanOrEqual(desktop1280.wrapRight + 1);
    expect(desktop1280.codeWidth).toBeGreaterThanOrEqual(desktop1280.measureWidth - 2);
    expect(desktop1280.pageOverflowX).toBeLessThanOrEqual(0);

    // 2. Desktop 1440px: expands smoothly to fill the wider column with zero table or page overflow
    const desktop1440 = await measureConceptTable({ width: 1440, height: 900 });
    expect(desktop1440.headerCount).toBe(6);
    expect(desktop1440.measureWidth).toBeGreaterThan(800);
    expect(desktop1440.measureWidth).toBeGreaterThan(desktop1280.measureWidth + 80);
    expect(desktop1440.wrapClientWidth).toBeGreaterThan(800);
    expect(desktop1440.wrapClientWidth).toBeGreaterThanOrEqual(desktop1440.measureWidth - 2);
    expect(desktop1440.wrapScrollWidth).toBeLessThanOrEqual(desktop1440.wrapClientWidth);
    expect(desktop1440.tableWidth).toBeLessThanOrEqual(desktop1440.wrapClientWidth + 1);
    expect(desktop1440.firstColLeft).toBeGreaterThanOrEqual(desktop1440.wrapLeft - 1);
    expect(desktop1440.lastColRight).toBeLessThanOrEqual(desktop1440.wrapRight + 1);
    expect(desktop1440.codeWidth).toBeGreaterThanOrEqual(desktop1440.measureWidth - 2);
    expect(desktop1440.pageOverflowX).toBeLessThanOrEqual(0);

    // 3. Mobile 390px: zero page horizontal overflow and .md-table-wrap stays scroll-safe
    const mobile390 = await measureConceptTable({ width: 390, height: 844 });
    expect(mobile390.headerCount).toBe(6);
    expect(mobile390.wrapOverflowXStyle).toBe("auto");
    expect(mobile390.wrapScrollWidth).toBeGreaterThan(mobile390.wrapClientWidth);
    expect(mobile390.wrapRight).toBeLessThanOrEqual(mobile390.mainColRight + 1);
    expect(mobile390.pageOverflowX).toBeLessThanOrEqual(0);
  }, 60_000);

  it("Knowledge fluid layout, single-line section tiles, search/filter bar, keyboard, URL history, late responses, and responsive light/dark audit", async () => {
    if (!packed || !browser) {
      throw new Error("Expected packed CLI and browser to be initialized in beforeAll");
    }

    const workDir = await mkdtemp(join(tmpdir(), "loredesk-ui-knowledge-e2e-"));
    testCleanups.push(() => rm(workDir, { recursive: true, force: true }));
    const dbPath = join(workDir, "knowledge.db");
    runNpx(packed.tarball, ["init", "--db", dbPath, "--json"], {
      cwd: workDir,
      env: packed.npxEnv,
    });
    const server: StartedServer = await startPackedServer(packed.tarball, dbPath, {
      cwd: workDir,
      env: packed.npxEnv,
    });
    testCleanups.push(() => server.stop());

    const client = createClient({ baseUrl: server.url, actor: "human:local" });

    // Seed >12 sections (including long nested paths), multiple OKF types, draft, archived-only section, root concept, and >25 searchable concepts
    const longNestedSection = "projects/hbh-czyszczenie-danych/architektura";
    await client.write({
      id: `${longNestedSection}/overview`,
      type: "Architecture",
      title: "HBH Architecture Overview",
      body: "Detailed architecture overview for HBH data cleanup.",
      status: "published",
    });
    await client.write({
      id: "company/pricing",
      type: "Policy",
      title: "Pricing Policy",
      body: "Standard pricing policy with 10% discount cap.",
      status: "published",
    });
    await client.write({
      id: "company/draft-pricing",
      type: "ADR",
      title: "Draft Pricing ADR",
      body: "Draft pricing notes for Q4.",
      status: "draft",
    });
    await client.write({
      id: "legacy-archive/old-doc",
      type: "LegacySpec",
      title: "Legacy Archived Spec",
      body: "Archived specification for old pricing flow.",
      status: "archived",
    });
    await client.write({
      id: "root-handbook",
      type: "Handbook",
      title: "Root Desk Handbook",
      body: "Root concept with no folder segment.",
      status: "published",
    });

    // Seed 12 additional sections so total sections > 12 (tests desktop 12 / mobile 6 clamp)
    for (let i = 1; i <= 12; i++) {
      const slug = `sec-${String(i).padStart(2, "0")}`;
      await client.write({
        id: `${slug}/doc-1`,
        type: "Guide",
        title: `Section ${slug} Guide`,
        body: `Content for ${slug}.`,
        status: "published",
      });
    }

    // Seed 30 concepts matching "telemetry" to test >25 pagination & Load more
    for (let i = 1; i <= 30; i++) {
      const pad = String(i).padStart(2, "0");
      await client.write({
        id: `telemetry/node-${pad}`,
        type: "TelemetryDoc",
        title: `Telemetry Pipeline ${pad}`,
        body: `Telemetry metrics collector specification ${pad}.`,
        status: "published",
      });
    }

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    testCleanups.push(() => context.close());
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.goto(`${server.url}/`, { waitUntil: "domcontentloaded" });
    await page.getByRole("heading", { level: 1, name: "Knowledge" }).waitFor({ state: "visible" });
    await page.getByTestId("knowledge-sections-grid").waitFor({ state: "visible" });

    // 1. Default desktop clamping: 12 visible section tiles + "Show all N sections" button
    const visibleTileCountDefault = await page
      .locator(".knowledge-sections-grid .section-card:visible")
      .count();
    expect(visibleTileCountDefault).toBe(12);
    const showAllBtn = page.getByTestId("knowledge-sections-more");
    await showAllBtn.waitFor({ state: "visible" });
    expect(await showAllBtn.textContent()).toMatch(/^Show all \d+ sections$/);
    await showAllBtn.click();
    expect(await showAllBtn.textContent()).toBe("Show fewer");
    expect(
      await page.locator(".knowledge-sections-grid .section-card:visible").count(),
    ).toBeGreaterThan(12);
    await showAllBtn.click();
    expect(await page.locator(".knowledge-sections-grid .section-card:visible").count()).toBe(12);

    // 2. `/` shortcut focuses #knowledge-search-input on Home, Enter submits without duplicate, two-step Escape clears then blurs
    await page.keyboard.press("/");
    const focusedOnHome = await page.evaluate(() => {
      const g = globalThis as unknown as {
        document: { activeElement?: { id?: string } | null };
      };
      return g.document.activeElement?.id ?? "";
    });
    expect(focusedOnHome).toBe("knowledge-search-input");

    const searchInput = page.getByTestId("knowledge-search-input");
    let searchRequestCount = 0;
    const onRequest = (req: { url: () => string }) => {
      if (req.url().includes("/api/v1/search?")) searchRequestCount += 1;
    };
    page.on("request", onRequest);

    await searchInput.fill("telemetry");
    await searchInput.press("Enter");
    await expect
      .poll(() => page.getByTestId("knowledge-filter-count").textContent(), { timeout: 10_000 })
      .toBe("Showing 25 of 30 matching results");

    const countAfterFirstEnter = searchRequestCount;
    await searchInput.press("Enter");
    await page.waitForTimeout(350);
    expect(searchRequestCount).toBe(countAfterFirstEnter);
    page.off("request", onRequest);

    // In active mode: results card comes BEFORE collapsed Sections card in DOM order
    const domOrderOk = await page.evaluate(() => {
      const g = globalThis as unknown as {
        document: {
          querySelector: (
            sel: string,
          ) => { compareDocumentPosition: (other: unknown) => number } | null;
        };
      };
      const results = g.document.querySelector('[data-testid="home-search-results"]');
      const sections = g.document.querySelector('[data-testid="home-sections-card"]');
      if (!results || !sections) return false;
      // Node.DOCUMENT_POSITION_FOLLOWING === 4
      return (results.compareDocumentPosition(sections) & 4) !== 0;
    });
    expect(domOrderOk).toBe(true);
    expect(await page.getByTestId("knowledge-sections-toggle").textContent()).toBe("Show sections");

    // Load more loads remaining 5 hits (total 30, no duplicates)
    await page.getByTestId("knowledge-load-more").click();
    await expect
      .poll(() => page.getByTestId("knowledge-filter-count").textContent(), { timeout: 10_000 })
      .toBe("30 matching results");
    expect(await page.locator('[data-testid="home-search-results"] .list-item').count()).toBe(30);

    // Two-step Escape: 1st clears query & keeps focus; 2nd blurs
    await searchInput.focus();
    await searchInput.press("Escape");
    expect(await searchInput.inputValue()).toBe("");
    const activeAfterFirstEsc = await page.evaluate(() => {
      const g = globalThis as unknown as {
        document: { activeElement?: { id?: string } | null };
      };
      return g.document.activeElement?.id ?? "";
    });
    expect(activeAfterFirstEsc).toBe("knowledge-search-input");
    await searchInput.press("Escape");
    const activeAfterSecondEsc = await page.evaluate(() => {
      const g = globalThis as unknown as {
        document: { activeElement?: { id?: string } | null };
      };
      return g.document.activeElement?.id ?? "";
    });
    expect(activeAfterSecondEsc).not.toBe("knowledge-search-input");

    // 3. Filters, status=archived merging archived_sections, Browse all concepts, Clear filters, reload, legacy ?under= rewrite, and Back/Forward
    await page.getByTestId("knowledge-status-filter").selectOption("archived");
    await expect
      .poll(() => page.getByTestId("knowledge-filter-count").textContent(), { timeout: 10_000 })
      .toBe("1 matching result");
    // Archived-only section "legacy-archive" is now selectable in Section select
    await page.getByTestId("knowledge-section-filter").selectOption("legacy-archive");
    await expect
      .poll(() => page.getByTestId("home-concepts-results").textContent(), { timeout: 10_000 })
      .toContain("Legacy Archived Spec");

    // Reload preserves URL state
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByTestId("home-concepts-results").waitFor({ state: "visible" });
    expect(await page.getByTestId("knowledge-status-filter").inputValue()).toBe("archived");
    expect(await page.getByTestId("knowledge-section-filter").inputValue()).toBe("legacy-archive");

    // Clear filters resets state and returns focus to #knowledge-search-input
    await page.getByTestId("knowledge-filter-clear").click();
    expect(page.url()).toBe(`${server.url}/`);
    const focusedAfterClear = await page.evaluate(() => {
      const g = globalThis as unknown as {
        document: { activeElement?: { id?: string } | null };
      };
      return g.document.activeElement?.id ?? "";
    });
    expect(focusedAfterClear).toBe("knowledge-search-input");

    // Browse all concepts sets ?sort=updated and includes root concept
    await page.getByTestId("knowledge-browse-all").click();
    await expect.poll(() => page.url(), { timeout: 5_000 }).toBe(`${server.url}/?sort=updated`);
    await page.getByTestId("home-concepts-results").waitFor({ state: "visible" });

    // Legacy ?under=company rewrites to ?section=company via replaceState and Back/Forward restores state
    await page.goto(`${server.url}/?under=company`, { waitUntil: "domcontentloaded" });
    await expect.poll(() => page.url(), { timeout: 5_000 }).toBe(`${server.url}/?section=company`);
    await page.getByTestId("home-concepts-results").waitFor({ state: "visible" });
    await page.goBack({ waitUntil: "domcontentloaded" });
    await expect.poll(() => page.url(), { timeout: 5_000 }).toBe(`${server.url}/?sort=updated`);
    await page.goForward({ waitUntil: "domcontentloaded" });
    await expect.poll(() => page.url(), { timeout: 5_000 }).toBe(`${server.url}/?section=company`);

    // 4. Late/out-of-order response after changing query must NOT overwrite newer results
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    let slowSeen = false;
    await page.route("**/api/v1/search?*", async (route) => {
      const reqUrl = route.request().url();
      if (reqUrl.includes("q=pricing") && !slowSeen) {
        slowSeen = true;
        await slowGate;
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            hits: [
              {
                id: "company/stale-slow-hit",
                type: "Policy",
                title: "STALE SLOW RESPONSE",
                snippet: "Should never appear",
                score: 1,
                status: "published",
                updated_at: "2026-12-01T10:00:00.000Z",
                version: 1,
              },
            ],
            total: 1,
            limit: 25,
            offset: 0,
            next_offset: null,
          }),
        });
        return;
      }
      await route.continue();
    });

    await page.goto(`${server.url}/`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("knowledge-search-input").waitFor({ state: "visible" });
    await page.getByTestId("knowledge-search-input").fill("pricing");
    await page.getByTestId("knowledge-search-input").press("Enter");
    await expect.poll(() => slowSeen, { timeout: 5_000 }).toBe(true);

    // Immediately change query to "handbook" before slow "pricing" returns
    await page.getByTestId("knowledge-search-input").fill("handbook");
    await page.getByTestId("knowledge-search-input").press("Enter");
    await expect
      .poll(() => page.getByTestId("home-search-results").textContent(), { timeout: 10_000 })
      .toContain("Root Desk Handbook");

    // Now release the stale slow response and confirm it is ignored
    releaseSlow();
    await page.waitForTimeout(250);
    expect(await page.getByTestId("home-search-results").textContent()).toContain(
      "Root Desk Handbook",
    );
    expect(await page.getByTestId("home-search-results").textContent()).not.toContain(
      "STALE SLOW RESPONSE",
    );
    await page.unrouteAll();

    // Client-side navigation away from Knowledge must preserve the destination's filters.
    await page.evaluate(() => {
      const g = globalThis as unknown as {
        window: {
          history: { pushState(state: unknown, title: string, url: string): void };
          dispatchEvent(event: unknown): void;
        };
        PopStateEvent: new (type: string) => unknown;
      };
      g.window.history.pushState(null, "", "/tasks?project=projects%2Fdemo&state=open");
      g.window.dispatchEvent(new g.PopStateEvent("popstate"));
    });
    await page.getByTestId("tasks-search-input").waitFor({ state: "visible", timeout: 15_000 });
    await expect
      .poll(() => new URL(page.url()).search, { timeout: 5_000 })
      .toBe("?project=projects%2Fdemo&state=open");
    await page.goBack({ waitUntil: "domcontentloaded" });
    await page.getByTestId("home-search-results").waitFor({ state: "visible", timeout: 15_000 });
    await page.evaluate(() => {
      const g = globalThis as unknown as {
        window: {
          history: { pushState(state: unknown, title: string, url: string): void };
          dispatchEvent(event: unknown): void;
        };
        PopStateEvent: new (type: string) => unknown;
      };
      g.window.history.pushState(null, "", "/tasks?q=open&state=open");
      g.window.dispatchEvent(new g.PopStateEvent("popstate"));
    });
    await page.getByTestId("tasks-search-input").waitFor({ state: "visible", timeout: 15_000 });
    // Use task-owned query keys: MyTasksPage sanitizes unknown params such as `status`/`sort` on mount.
    await expect
      .poll(() => new URL(page.url()).search, { timeout: 5_000 })
      .toBe("?q=open&state=open");

    // 5. `/` shortcut still works on /tasks
    await page.goto(`${server.url}/tasks`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("tasks-search-input").waitFor({ state: "visible", timeout: 15_000 });
    await page.keyboard.press("/");
    const focusedOnTasks = await page.evaluate(() => {
      const g = globalThis as unknown as {
        document: { activeElement?: { id?: string } | null };
      };
      return g.document.activeElement?.id ?? "";
    });
    expect(focusedOnTasks).toBe("tasks-search-input");

    // 6. Responsive & Light/Dark layout audit at 1920, 1440, 1024, 390 px
    for (const theme of ["light", "dark"] as const) {
      for (const width of [1920, 1440, 1024, 390] as const) {
        const vpCtx = await browser.newContext({
          viewport: { width, height: width === 390 ? 844 : 900 },
        });
        testCleanups.push(() => vpCtx.close());
        const vpPage = await vpCtx.newPage();
        vpPage.on("pageerror", (err) => pageErrors.push(err.message));

        await vpPage.goto(`${server.url}/?theme=${theme}`, { waitUntil: "domcontentloaded" });
        await vpPage.getByTestId("knowledge-sections-grid").waitFor({ state: "visible" });
        // Expand all sections to verify the long nested path tile too
        const moreBtn = vpPage.getByTestId("knowledge-sections-more");
        if ((await moreBtn.count()) > 0 && (await moreBtn.isVisible())) {
          await moreBtn.click();
        }

        const audit = await vpPage.evaluate(() => {
          const g = globalThis as unknown as {
            innerWidth: number;
            getComputedStyle: (el: unknown) => { fontSize: string; gridTemplateColumns: string };
            document: {
              documentElement: { scrollWidth: number };
              querySelector: (sel: string) => {
                getBoundingClientRect: () => {
                  width: number;
                  height: number;
                  top: number;
                  bottom: number;
                };
              } | null;
              querySelectorAll: (sel: string) => Array<{
                getBoundingClientRect: () => {
                  width: number;
                  height: number;
                  top: number;
                  bottom: number;
                };
                querySelector: (sel: string) => {
                  getBoundingClientRect: () => {
                    width: number;
                    height: number;
                    top: number;
                    bottom: number;
                  };
                } | null;
              }>;
            };
          };
          const pageEl = g.document.querySelector(".knowledge-page");
          const gridEl = g.document.querySelector(".home-grid");
          const rightCol = g.document.querySelector(".home-grid > .stack:last-child");
          const tiles = [...g.document.querySelectorAll(".knowledge-sections-grid .section-card")];
          const tileHeights = tiles.map((t) => Math.round(t.getBoundingClientRect().height));
          const sameLineCounters = tiles.every((t) => {
            const path = t.querySelector(".section-card-path");
            const count = t.querySelector(".section-card-count");
            if (!path || !count) return false;
            const pr = path.getBoundingClientRect();
            const cr = count.getBoundingClientRect();
            const pMid = (pr.top + pr.bottom) / 2;
            const cMid = (cr.top + cr.bottom) / 2;
            return Math.abs(pMid - cMid) <= 4;
          });
          const searchEl = g.document.querySelector("#knowledge-search-input");
          return {
            overflowX: g.document.documentElement.scrollWidth - g.innerWidth,
            pageWidth: pageEl?.getBoundingClientRect().width ?? 0,
            rightColWidth: rightCol?.getBoundingClientRect().width ?? 0,
            gridColsCount: gridEl
              ? g.getComputedStyle(gridEl).gridTemplateColumns.trim().split(/\s+/).length
              : 0,
            tileHeights,
            sameLineCounters,
            searchHeight: searchEl?.getBoundingClientRect().height ?? 0,
            searchFontSize: searchEl ? Number.parseFloat(g.getComputedStyle(searchEl).fontSize) : 0,
          };
        });

        expect(audit.overflowX, `overflow at ${width}px (${theme})`).toBeLessThanOrEqual(0);
        expect(audit.sameLineCounters, `single-line counters at ${width}px (${theme})`).toBe(true);
        const minH = Math.min(...audit.tileHeights);
        const maxH = Math.max(...audit.tileHeights);
        expect(maxH - minH, `uniform tile heights at ${width}px (${theme})`).toBeLessThanOrEqual(2);
        expect(minH).toBeGreaterThanOrEqual(44);

        if (width === 1920) {
          expect(audit.pageWidth).toBeGreaterThan(1500);
          expect(audit.gridColsCount).toBe(2);
          expect(audit.rightColWidth).toBeGreaterThanOrEqual(300);
          expect(audit.rightColWidth).toBeLessThanOrEqual(385);
        } else if (width === 1440) {
          expect(audit.gridColsCount).toBe(2);
          expect(audit.rightColWidth).toBeGreaterThanOrEqual(298);
          expect(audit.rightColWidth).toBeLessThanOrEqual(385);

          // Single-row Knowledge filter bar & aligned column tops & non-stretched Sections card
          const polish1440 = await vpPage.evaluate(() => {
            const g = globalThis as unknown as {
              getComputedStyle: (el: unknown) => {
                paddingBottom: string;
                borderBottomWidth: string;
              };
              document: {
                querySelector: (sel: string) => {
                  getBoundingClientRect: () => {
                    top: number;
                    bottom: number;
                    height: number;
                  };
                  lastElementChild?: {
                    getBoundingClientRect: () => { bottom: number };
                  } | null;
                } | null;
              };
            };
            const selectors = [
              ".knowledge-filter-bar > .tasks-search",
              "#knowledge-section-filter",
              "#knowledge-type-filter",
              "#knowledge-status-filter",
              "#knowledge-sort-select",
            ];
            const tops = selectors.map((sel) => {
              const el = g.document.querySelector(sel);
              return el ? el.getBoundingClientRect().top : Number.NaN;
            });
            const leftCol = g.document.querySelector(".home-grid > .home-knowledge-main");
            const rightCol = g.document.querySelector(".home-grid > .stack:last-child");
            const sectionsCard = g.document.querySelector('[data-testid="home-sections-card"]');
            const sectionsBottomGap = (() => {
              if (!sectionsCard?.lastElementChild) return Number.NaN;
              const cs = g.getComputedStyle(sectionsCard);
              const expected =
                Number.parseFloat(cs.paddingBottom) + Number.parseFloat(cs.borderBottomWidth);
              const actual =
                sectionsCard.getBoundingClientRect().bottom -
                sectionsCard.lastElementChild.getBoundingClientRect().bottom;
              return Math.abs(actual - expected);
            })();
            return {
              maxTopDelta: Math.max(...tops) - Math.min(...tops),
              colTopDelta:
                leftCol && rightCol
                  ? Math.abs(
                      leftCol.getBoundingClientRect().top - rightCol.getBoundingClientRect().top,
                    )
                  : Number.NaN,
              sectionsBottomGap,
            };
          });
          expect(
            polish1440.maxTopDelta,
            `filter bar 1-row top delta at 1440px (${theme})`,
          ).toBeLessThanOrEqual(1.5);
          expect(
            polish1440.colTopDelta,
            `left/right column top delta at 1440px (${theme})`,
          ).toBeLessThanOrEqual(1.5);
          expect(
            polish1440.sectionsBottomGap,
            `Sections card tight bottom fit at 1440px (${theme})`,
          ).toBeLessThanOrEqual(2);

          // Same 1-row alignment when a long section is selected and when querying multi-result view
          await vpPage.getByTestId("knowledge-section-filter").selectOption(longNestedSection);
          await vpPage.getByTestId("home-concepts-results").waitFor({ state: "visible" });
          const longSectionDelta = await vpPage.evaluate(() => {
            const g = globalThis as unknown as {
              document: {
                querySelector: (sel: string) => {
                  getBoundingClientRect: () => { top: number };
                } | null;
              };
            };
            const tops = [
              ".knowledge-filter-bar > .tasks-search",
              "#knowledge-section-filter",
              "#knowledge-type-filter",
              "#knowledge-status-filter",
              "#knowledge-sort-select",
            ].map((s) => g.document.querySelector(s)?.getBoundingClientRect().top ?? Number.NaN);
            return Math.max(...tops) - Math.min(...tops);
          });
          expect(longSectionDelta).toBeLessThanOrEqual(1.5);

          await vpPage.getByTestId("knowledge-filter-clear").click();
          await vpPage.getByTestId("knowledge-search-input").fill("telemetry");
          await vpPage.getByTestId("knowledge-search-input").press("Enter");
          await vpPage.getByTestId("home-search-results").waitFor({ state: "visible" });
          const queryRowDelta = await vpPage.evaluate(() => {
            const g = globalThis as unknown as {
              document: {
                querySelector: (sel: string) => {
                  getBoundingClientRect: () => { top: number };
                } | null;
              };
            };
            const tops = [
              ".knowledge-filter-bar > .tasks-search",
              "#knowledge-section-filter",
              "#knowledge-type-filter",
              "#knowledge-status-filter",
              "#knowledge-sort-select",
            ].map((s) => g.document.querySelector(s)?.getBoundingClientRect().top ?? Number.NaN);
            return Math.max(...tops) - Math.min(...tops);
          });
          expect(queryRowDelta).toBeLessThanOrEqual(1.5);
        } else {
          expect(audit.gridColsCount).toBe(1);
        }

        if (width === 390) {
          expect(audit.searchHeight).toBeGreaterThanOrEqual(44);
          expect(audit.searchFontSize).toBeGreaterThanOrEqual(16);
          const toggle = vpPage.getByTestId("knowledge-filter-toggle");
          await toggle.waitFor({ state: "visible" });
          await toggle.click();
          await vpPage.getByTestId("knowledge-filter-panel").waitFor({ state: "visible" });

          const mobileControls = await vpPage.evaluate(() => {
            const g = globalThis as unknown as {
              innerWidth: number;
              getComputedStyle: (el: unknown) => { fontSize: string };
              document: {
                documentElement: { scrollWidth: number };
                querySelector: (sel: string) => {
                  getBoundingClientRect: () => { height: number; width: number };
                } | null;
              };
            };
            const toggleEl = g.document.querySelector('[data-testid="knowledge-filter-toggle"]');
            const secSel = g.document.querySelector("#knowledge-section-filter");
            const browseBtn = g.document.querySelector('[data-testid="knowledge-browse-all"]');
            return {
              overflowX: g.document.documentElement.scrollWidth - g.innerWidth,
              toggleH: toggleEl?.getBoundingClientRect().height ?? 0,
              selectH: secSel?.getBoundingClientRect().height ?? 0,
              selectFont: secSel ? Number.parseFloat(g.getComputedStyle(secSel).fontSize) : 0,
              browseH: browseBtn?.getBoundingClientRect().height ?? 0,
            };
          });
          expect(mobileControls.overflowX).toBeLessThanOrEqual(0);
          expect(mobileControls.toggleH).toBeGreaterThanOrEqual(44);
          expect(mobileControls.selectH).toBeGreaterThanOrEqual(44);
          expect(mobileControls.selectFont).toBeGreaterThanOrEqual(16);
          expect(mobileControls.browseH).toBeGreaterThanOrEqual(44);

          // Selecting a filter then Clear filters on mobile resets URL & returns focus to search
          await vpPage.getByTestId("knowledge-status-filter").selectOption("published");
          await vpPage.getByTestId("knowledge-filter-clear").waitFor({ state: "visible" });
          await vpPage.getByTestId("knowledge-filter-clear").click();
          await expect
            .poll(() => new URL(vpPage.url()).searchParams.get("status"), { timeout: 5_000 })
            .toBeNull();
          const focusedMobileClear = await vpPage.evaluate(() => {
            const g = globalThis as unknown as {
              document: { activeElement?: { id?: string } | null };
            };
            return g.document.activeElement?.id ?? "";
          });
          expect(focusedMobileClear).toBe("knowledge-search-input");
        }
        await vpCtx.close();
      }
    }

    // 7. Polish pass checks: focus ring, single `/` hint, Vault alignment & drawers, Concept Mini graph, single theme toggle
    await page.goto(`${server.url}/`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("knowledge-search-input").waitFor({ state: "visible" });

    // Single `/` hint on `/` (sidebar hint hidden)
    const homeVisibleKbds = await page.locator(".kbd-hint:visible").count();
    expect(homeVisibleKbds).toBe(1);
    expect(await page.locator(".sidebar-search-kbd").isVisible()).toBe(false);

    // Focus via `/` on Knowledge: inner input has outline-style: none, wrapper has 8px radius, solid outline, no box-shadow
    await page.keyboard.press("/");
    const homeFocusStyles = await page.evaluate(() => {
      const g = globalThis as unknown as {
        getComputedStyle: (el: unknown) => {
          outlineStyle: string;
          borderRadius: string;
          boxShadow: string;
        };
        document: { querySelector: (sel: string) => unknown };
      };
      const wrapper = g.document.querySelector(".knowledge-filter-bar > .tasks-search");
      const input = g.document.querySelector("#knowledge-search-input");
      const ws = wrapper ? g.getComputedStyle(wrapper) : null;
      const is = input ? g.getComputedStyle(input) : null;
      return {
        inputOutline: is?.outlineStyle ?? "",
        wrapperRadius: ws?.borderRadius ?? "",
        wrapperOutline: ws?.outlineStyle ?? "",
        wrapperShadow: ws?.boxShadow ?? "",
      };
    });
    expect(homeFocusStyles.inputOutline).toBe("none");
    expect(homeFocusStyles.wrapperRadius).toBe("8px");
    expect(homeFocusStyles.wrapperOutline).toBe("solid");
    expect(homeFocusStyles.wrapperShadow).toBe("none");

    // Same focus ring & single `/` hint on `/tasks`
    await page.goto(`${server.url}/tasks`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("tasks-search-input").waitFor({ state: "visible", timeout: 15_000 });
    expect(await page.locator(".kbd-hint:visible").count()).toBe(1);
    expect(await page.locator(".sidebar-search-kbd").isVisible()).toBe(false);
    await page.keyboard.press("/");
    const tasksFocusStyles = await page.evaluate(() => {
      const g = globalThis as unknown as {
        getComputedStyle: (el: unknown) => {
          outlineStyle: string;
          borderRadius: string;
          boxShadow: string;
        };
        document: { querySelector: (sel: string) => unknown };
      };
      const wrapper = g.document.querySelector(".tasks-search");
      const input = g.document.querySelector("#tasks-search-input");
      const ws = wrapper ? g.getComputedStyle(wrapper) : null;
      const is = input ? g.getComputedStyle(input) : null;
      return {
        inputOutline: is?.outlineStyle ?? "",
        wrapperRadius: ws?.borderRadius ?? "",
        wrapperOutline: ws?.outlineStyle ?? "",
        wrapperShadow: ws?.boxShadow ?? "",
      };
    });
    expect(tasksFocusStyles.inputOutline).toBe("none");
    expect(tasksFocusStyles.wrapperRadius).toBe("8px");
    expect(tasksFocusStyles.wrapperOutline).toBe("solid");
    expect(tasksFocusStyles.wrapperShadow).toBe("none");

    // On `/projects`, sidebar `/` hint IS visible and clicking sidebar search + Enter navigates to `/?q=...`
    await page.goto(`${server.url}/projects`, { waitUntil: "domcontentloaded" });
    await page.locator(".sidebar-search-kbd").waitFor({ state: "visible" });
    const sidebarSearch = page.getByLabel("Global search");
    await sidebarSearch.click();
    await sidebarSearch.fill("handbook");
    await sidebarSearch.press("Enter");
    await expect
      .poll(() => new URL(page.url()).searchParams.get("q"), { timeout: 10_000 })
      .toBe("handbook");

    // Concept page with 0 links hides Mini graph and uses lowercase badges
    await page.goto(`${server.url}/concepts/root-handbook`, { waitUntil: "domcontentloaded" });
    await page.locator(".concept-title").waitFor({ state: "visible" });
    expect(await page.locator(".concept-mini-graph-toggle").count()).toBe(0);
    expect(await page.locator(".concept-meta-strip .badge-policy").textContent()).toBe("handbook");
    expect(await page.locator(".concept-meta-strip .badge-published").textContent()).toBe(
      "published",
    );

    // Vault (Settings -> Credentials): aligned Provider/Model selects (incl. Fetch models & Custom model), hidden Add/Edit, single empty webhook action
    await page.route("**/api/v1/vault/status", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ok: true,
          cipher: "aes-256-gcm",
          backend: "keyfile-0600",
          backend_label: "0600 keyfile",
          vault_path_hint: "~/.loredesk/vault.enc",
          vault_permissions: "0600",
          outside_lore_db: true,
          excluded_from_clone: true,
          locked: false,
        }),
      });
    });
    await page.route("**/api/v1/vault/credentials", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          credentials: [
            {
              kind: "sleep_llm",
              configured: false,
              stored_in_vault: false,
              provider: null,
              base_url: null,
              model: null,
              auto_sleep_interval: "24h",
              requires_secret: false,
              masked_hint: null,
              updated_at: null,
              env_override: { active: false, vars: [] },
            },
            {
              kind: "embeddings_api",
              configured: false,
              stored_in_vault: false,
              provider: null,
              base_url: null,
              model: null,
              requires_secret: false,
              masked_hint: null,
              updated_at: null,
              env_override: { active: false, vars: [] },
            },
            {
              kind: "webhooks",
              configured: false,
              items: [],
              env_override: { active: false, vars: [] },
            },
          ],
        }),
      });
    });
    await page.route("**/api/v1/vault/models", async (route) => {
      const reqBody = route.request().postDataJSON() as {
        purpose?: string;
        provider?: string;
      };
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ok: true,
          purpose: reqBody.purpose ?? "sleep",
          provider: reqBody.provider ?? "openai",
          models: [{ id: "model-alpha" }, { id: "model-beta" }],
          total_unfiltered: 2,
          filter: "matched",
          truncated: false,
          key_source: "provided",
        }),
      });
    });

    await page.goto(`${server.url}/settings?tab=credentials`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("cred-list").waitFor({ state: "visible" });
    expect(await page.getByTestId("cred-webhooks-add-btn").isVisible()).toBe(true);
    expect(await page.getByTestId("webhook-add-btn").count()).toBe(0);

    const measureVaultSelectDelta = async (drawerId: string): Promise<number> =>
      page.evaluate((id: string) => {
        const g = globalThis as unknown as {
          document: {
            querySelectorAll: (sel: string) => Array<{
              getBoundingClientRect: () => { top: number; bottom: number };
            }>;
          };
        };
        const selects = [
          ...g.document.querySelectorAll(
            `[data-testid="${id}"] .vault-form-grid-models select.vault-drawer-select`,
          ),
        ];
        const first = selects[0];
        const second = selects[1];
        if (!first || !second) return Number.NaN;
        const a = first.getBoundingClientRect();
        const b = second.getBoundingClientRect();
        return Math.max(Math.abs(a.top - b.top), Math.abs(a.bottom - b.bottom));
      }, drawerId);

    for (const [addTestId, drawerTestId] of [
      ["cred-sleep-add-btn", "drawer-sleep"],
      ["cred-embeddings-add-btn", "drawer-embeddings"],
    ] as const) {
      await page.getByTestId(addTestId).click();
      await page.getByTestId(drawerTestId).waitFor({ state: "visible" });
      expect(await page.getByTestId(addTestId).count()).toBe(0);
      expect(
        await measureVaultSelectDelta(drawerTestId),
        `${drawerTestId} Provider/Model select alignment`,
      ).toBeLessThanOrEqual(1.5);

      // Click Fetch models and verify alignment after button switches to Refresh
      const fetchBtn = page.locator(`[data-testid="${drawerTestId}"] .vault-model-fetch`);
      await fetchBtn.click();
      await expect.poll(() => fetchBtn.textContent(), { timeout: 5_000 }).toBe("Refresh");
      expect(
        await measureVaultSelectDelta(drawerTestId),
        `${drawerTestId} Provider/Model select alignment after Fetch models`,
      ).toBeLessThanOrEqual(1.5);

      // Switch model picker to Custom model… and confirm selects stay aligned
      const modelSelect = page.locator(
        `[data-testid="${drawerTestId}"] .vault-model-field select.vault-drawer-select`,
      );
      await modelSelect.selectOption("custom");
      expect(
        await measureVaultSelectDelta(drawerTestId),
        `${drawerTestId} Provider/Model select alignment in Custom mode`,
      ).toBeLessThanOrEqual(1.5);
    }
    await page.unrouteAll();

    // Single visible theme toggle on `/`, `/tasks`, `/concepts/root-handbook`, `/agents` on desktop & mobile
    const themeToggleSelector =
      'button[aria-label="Switch to dark theme"], button[aria-label="Switch to light theme"], button[aria-label="Dark theme"], button[aria-label="Light theme"]';
    for (const [vpWidth, vpHeight] of [
      [1440, 900],
      [390, 844],
    ] as const) {
      const tCtx = await browser.newContext({ viewport: { width: vpWidth, height: vpHeight } });
      testCleanups.push(() => tCtx.close());
      const tPage = await tCtx.newPage();
      tPage.on("pageerror", (err) => pageErrors.push(err.message));
      for (const path of ["/", "/tasks", "/concepts/root-handbook", "/agents"]) {
        await tPage.goto(`${server.url}${path}`, { waitUntil: "domcontentloaded" });
        await tPage.locator(themeToggleSelector).first().waitFor({ state: "visible" });
        const visibleCount = await tPage.locator(`${themeToggleSelector}:visible`).count();
        expect(visibleCount, `theme toggle count on ${path} at ${vpWidth}px`).toBe(1);
      }
      await tCtx.close();
    }

    expect(pageErrors).toEqual([]);
  }, 180_000);

  it("hides stale blocking callout after answering (fetching dependent title via GET /tasks/:id), hides Approve/Decline on agent tasks, and keeps valid human approvals actionable", async () => {
    if (!packed || !browser) {
      throw new Error("Expected packed CLI and browser to be initialized in beforeAll");
    }

    const workDir = await mkdtemp(join(tmpdir(), "loredesk-ui-task-panels-e2e-"));
    testCleanups.push(() => rm(workDir, { recursive: true, force: true }));
    const dbPath = join(workDir, "desk.db");

    runNpx(packed.tarball, ["init", "--template", "business", "--db", dbPath, "--json"], {
      cwd: workDir,
      env: packed.npxEnv,
    });

    const server: StartedServer = await startPackedServer(packed.tarball, dbPath, {
      cwd: workDir,
      env: packed.npxEnv,
    });
    testCleanups.push(() => server.stop());

    const agentClient = createClient({ baseUrl: server.url, actor: "agent:coder" });
    const ctoClient = createClient({ baseUrl: server.url, actor: "human:cto" });

    const agentTaskTitle = "Implement EU invoice currency export";
    const agentTask = await agentClient.taskCreate({
      title: agentTaskTitle,
      body: "Export EU customer invoices in the chosen default currency.",
      assignee: "agent:coder",
    });

    const questionTitle = "Which currency should EU invoices default to?";
    const questionTask = await agentClient.taskCreate({
      title: questionTitle,
      body: "Should EU customer invoices default to EUR or USD?",
      assignee: "human:cto",
      blocks: agentTask.id,
      priority: 1,
    });
    expect(questionTask.blocked_parent).toBe(agentTask.id);

    const approvalTitle = "Approve 15% enterprise renewal discount";
    const approvalTask = await agentClient.taskCreate({
      title: approvalTitle,
      body: "Approve 15% discount for 2-year renewal?",
      assignee: "human:cto",
      priority: 1,
    });

    const multiBlockedTitle = "Ship multi-region tax rules";
    const multiBlockedAgentTask = await agentClient.taskCreate({
      title: multiBlockedTitle,
      body: "Depends on two human answers before proceeding.",
      assignee: "agent:coder",
    });
    const multiQ1 = await agentClient.taskCreate({
      title: "Confirm VAT reverse-charge wording",
      body: "Is standard EU VAT reverse-charge text acceptable?",
      assignee: "human:cto",
      blocks: multiBlockedAgentTask.id,
    });
    await agentClient.taskCreate({
      title: "Confirm UK invoice footer",
      body: "Which company registration number goes in the UK footer?",
      assignee: "human:cto",
      blocks: multiBlockedAgentTask.id,
    });

    const unassignedTask = await agentClient.taskCreate({
      title: "Audit billing retry queue",
      body: "Check failed invoice webhook retries.",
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

    // (a) Active blocking question in split detail view shows active blocking callout with dependent title
    // and free-form answer card (no Approve / Decline radios)
    await page.goto(
      `${server.url}/tasks?selected=${encodeURIComponent(questionTask.id)}&tab=all&as=human:cto`,
      { waitUntil: "domcontentloaded" },
    );
    await page
      .locator(".task-detail-title", { hasText: questionTitle })
      .waitFor({ state: "visible" });
    const activeCallout = page.getByTestId("blocking-callout");
    await activeCallout.waitFor({ state: "visible" });
    expect(await activeCallout.textContent()).toContain(
      `agent:coder is waiting. Its task “${agentTaskTitle}” is blocked until you answer.`,
    );

    const questionDecisionCard = page.getByTestId("decision-card");
    await questionDecisionCard.waitFor({ state: "visible" });
    expect(await questionDecisionCard.getAttribute("data-decision-mode")).toBe("answer");
    expect(await questionDecisionCard.locator(".decision-heading").textContent()).toBe(
      "Your answer",
    );
    expect(await questionDecisionCard.locator('input[name="task-decision"]').count()).toBe(0);

    // (b) Opening the agent's blocked task as human:cto must NOT show Your decision / Approve / Decline
    await page.goto(
      `${server.url}/tasks?selected=${encodeURIComponent(agentTask.id)}&as=human:cto`,
      { waitUntil: "domcontentloaded" },
    );
    await page
      .locator(".task-detail-title", { hasText: agentTaskTitle })
      .waitFor({ state: "visible" });
    expect(await page.locator(".meta-chip", { hasText: "Blocked" }).count()).toBeGreaterThan(0);
    expect(await page.getByTestId("decision-card").count()).toBe(0);
    expect(await page.locator(".decision-heading", { hasText: "Your decision" }).count()).toBe(0);
    expect(await page.locator(".decision-option").count()).toBe(0);
    await page.locator(".banner-warn", { hasText: "Assigned to agent:coder" }).waitFor({
      state: "visible",
    });
    await page.locator("#task-comment-input").waitFor({ state: "visible" });

    // (c) Answer the blocking question via the UI -> agentTask unblocks to open & stale banner disappears
    await page.goto(
      `${server.url}/tasks?selected=${encodeURIComponent(questionTask.id)}&tab=all&as=human:cto`,
      { waitUntil: "domcontentloaded" },
    );
    await page.getByTestId("blocking-callout").waitFor({ state: "visible" });
    await page.locator("#task-answer-input").fill("Use EUR for all EU customer invoices.");
    await page.getByRole("button", { name: "Send answer" }).click();

    await page.getByTestId("related-task-callout").waitFor({ state: "visible" });
    expect(await page.getByTestId("blocking-callout").count()).toBe(0);
    expect(await page.locator(".blocking-callout").count()).toBe(0);
    expect(await page.getByTestId("decision-card").count()).toBe(0);
    expect(await page.getByTestId("related-task-callout").textContent()).toContain(
      `Previously blocked “${agentTaskTitle}” — now open.`,
    );

    const refreshedAgentTask = await agentClient.readConcept(agentTask.id);
    expect(refreshedAgentTask.task?.state).toBe("open");

    // Deep-link to the answered question directly (lands on Done tab where open agentTask is NOT in taskMap):
    // UI must fetch agentTask via GET /api/v1/tasks/{id}, resolve its title, and never show stale blocking banner
    await page.goto(
      `${server.url}/tasks?selected=${encodeURIComponent(questionTask.id)}&as=human:cto`,
      { waitUntil: "domcontentloaded" },
    );
    await page
      .locator(".task-detail-title", { hasText: questionTitle })
      .waitFor({ state: "visible" });
    await expect
      .poll(async () => (await page.getByTestId("related-task-callout").textContent()) ?? "", {
        timeout: 10_000,
      })
      .toContain(`Previously blocked “${agentTaskTitle}” — now open.`);
    expect(await page.getByTestId("blocking-callout").count()).toBe(0);
    expect(await page.getByText(/is blocked until you answer/i).count()).toBe(0);

    // (d) Opening the agent's task when open and when claimed as human:cto must NOT show Approve / Decline
    await page.goto(
      `${server.url}/tasks?selected=${encodeURIComponent(agentTask.id)}&as=human:cto`,
      { waitUntil: "domcontentloaded" },
    );
    await page
      .locator(".task-detail-title", { hasText: agentTaskTitle })
      .waitFor({ state: "visible" });
    expect(await page.locator(".meta-chip", { hasText: "Open" }).count()).toBeGreaterThan(0);
    expect(await page.getByTestId("decision-card").count()).toBe(0);
    expect(await page.locator(".decision-option").count()).toBe(0);

    await agentClient.taskClaim({ id: agentTask.id });
    await page.goto(
      `${server.url}/tasks?selected=${encodeURIComponent(agentTask.id)}&as=human:cto`,
      { waitUntil: "domcontentloaded" },
    );
    await page
      .locator(".task-detail-title", { hasText: agentTaskTitle })
      .waitFor({ state: "visible" });
    expect(await page.locator(".meta-chip", { hasText: "Claimed" }).count()).toBeGreaterThan(0);
    expect(await page.getByTestId("decision-card").count()).toBe(0);
    expect(await page.locator(".decision-option").count()).toBe(0);

    // (e) Multiple blockers: answering one question while another remains open shows accurate past-tense note
    await ctoClient.taskClaim({ id: multiQ1.id });
    await ctoClient.taskUpdate({
      id: multiQ1.id,
      state: "done",
      result: "Yes, use standard VAT text.",
    });
    await page.goto(`${server.url}/tasks?selected=${encodeURIComponent(multiQ1.id)}&as=human:cto`, {
      waitUntil: "domcontentloaded",
    });
    await expect
      .poll(async () => (await page.getByTestId("related-task-callout").textContent()) ?? "", {
        timeout: 10_000,
      })
      .toContain(`Previously blocked “${multiBlockedTitle}” — still blocked on another task.`);
    expect(await page.getByTestId("blocking-callout").count()).toBe(0);

    // (f) Valid pending human approval assigned to human:cto still renders Your decision with Approve / Decline
    await page.goto(
      `${server.url}/tasks?selected=${encodeURIComponent(approvalTask.id)}&tab=all&as=human:cto`,
      { waitUntil: "domcontentloaded" },
    );
    await page
      .locator(".task-detail-title", { hasText: approvalTitle })
      .waitFor({ state: "visible" });
    const approvalCard = page.getByTestId("decision-card");
    await approvalCard.waitFor({ state: "visible" });
    expect(await approvalCard.getAttribute("data-decision-mode")).toBe("decision");
    expect(await approvalCard.locator(".decision-heading").textContent()).toBe("Your decision");
    expect(await approvalCard.locator(".decision-option", { hasText: "Approve" }).count()).toBe(1);
    expect(await approvalCard.locator(".decision-option", { hasText: "Decline" }).count()).toBe(1);
    expect(await page.getByTestId("task-other-actions").count()).toBe(0);

    // Viewing the same pending approval as a different human hides the decision card
    await page.goto(
      `${server.url}/tasks?selected=${encodeURIComponent(approvalTask.id)}&tab=all&as=human:other`,
      { waitUntil: "domcontentloaded" },
    );
    await page
      .locator(".task-detail-title", { hasText: approvalTitle })
      .waitFor({ state: "visible" });
    expect(await page.getByTestId("decision-card").count()).toBe(0);

    // (g) Generic open unassigned task hides Approve / Decline until claimed, then shows completion card so human can complete it
    await page.goto(
      `${server.url}/tasks?selected=${encodeURIComponent(unassignedTask.id)}&tab=all&as=human:cto`,
      { waitUntil: "domcontentloaded" },
    );
    await page
      .locator(".task-detail-title", { hasText: "Audit billing retry queue" })
      .waitFor({ state: "visible" });
    expect(await page.getByTestId("decision-card").count()).toBe(0);
    const otherActions = page.getByTestId("task-other-actions");
    await otherActions.waitFor({ state: "visible" });
    await otherActions.getByRole("button", { name: /Other actions/ }).click();
    await otherActions.getByRole("button", { name: "Reassign" }).waitFor({ state: "visible" });
    await otherActions.getByRole("button", { name: "Cancel task" }).waitFor({ state: "visible" });
    await otherActions.getByRole("button", { name: "Claim" }).click();

    const claimedCard = page.getByTestId("decision-card");
    await claimedCard.waitFor({ state: "visible" });
    expect(await claimedCard.getAttribute("data-decision-mode")).toBe("answer");
    expect(await claimedCard.locator(".decision-option").count()).toBe(0);
    await page.locator("#task-answer-input").fill("Checked retries; queue is healthy.");
    await page.getByRole("button", { name: "Send answer" }).click();
    await claimedCard.waitFor({ state: "detached" });
    await page
      .locator(".banner-success", { hasText: "Checked retries; queue is healthy." })
      .waitFor({ state: "visible" });
    expect((await ctoClient.readConcept(unassignedTask.id)).task?.state).toBe("done");
    expect(await page.getByTestId("decision-card").count()).toBe(0);

    expect(consoleErrors, `Unexpected console errors: ${consoleErrors.join("\n")}`).toEqual([]);
    expect(pageErrors, `Unexpected page errors: ${pageErrors.join("\n")}`).toEqual([]);
  }, 120_000);
});
