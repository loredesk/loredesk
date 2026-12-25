#!/usr/bin/env node
// Web UI Playwright E2E test: boots a local Loredesk server against an isolated
// temp database and encrypted vault, seeds a runtime canary secret, visits the
// main UI views in headless Chromium, verifies vault masking, exercises the
// Pending closures / Proposed resolution approval flow, and asserts zero
// console/page errors and zero secret leaks in DOM or API responses.
//
// Usage: node scripts/ci-ui-playwright-e2e.mjs

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cliBinScript = join(rootDir, "packages", "cli", "dist", "bin.js");

const FALLBACK_CHROMIUM_PATHS = [
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];

/**
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd: string, env: NodeJS.ProcessEnv, label?: string }} options
 */
function runChecked(command, args, options) {
  const label = options.label ?? `${command} ${args.join(" ")}`;
  const res = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.error) {
    throw new Error(`${label} failed to spawn: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(
      `${label} exited with code ${String(res.status)}\n--- stdout ---\n${res.stdout ?? ""}\n--- stderr ---\n${res.stderr ?? ""}`,
    );
  }
}

/**
 * Allocates an ephemeral free TCP port on 127.0.0.1.
 * @returns {Promise<number>}
 */
function allocateFreePort() {
  return new Promise((resolvePort, rejectPort) => {
    const server = net.createServer();
    server.unref();
    server.once("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => rejectPort(new Error("Failed to allocate ephemeral port")));
        return;
      }
      const { port } = address;
      server.close((closeErr) => {
        if (closeErr) {
          rejectPort(closeErr);
        } else {
          resolvePort(port);
        }
      });
    });
  });
}

/**
 * Polls `/api/v1/health` (with `/api/v1/status` fallback) until HTTP 200.
 * @param {string} baseUrl
 * @param {import("node:child_process").ChildProcess} serverChild
 * @param {() => string} getLogs
 * @param {number} timeoutMs
 */
async function waitForServerReady(baseUrl, serverChild, getLogs, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (serverChild.exitCode !== null || serverChild.signalCode !== null) {
      throw new Error(
        `Server exited early (code=${String(serverChild.exitCode)}, signal=${String(serverChild.signalCode)}).\n${getLogs()}`,
      );
    }
    for (const path of ["/api/v1/health", "/api/v1/status"]) {
      try {
        const res = await fetch(`${baseUrl}${path}`);
        if (res.status === 200) {
          return;
        }
      } catch {
        // Server not accepting connections yet.
      }
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${baseUrl} to become ready.\n${getLogs()}`,
  );
}

/**
 * Launches headless Chromium using Playwright's default binary, an explicit env override,
 * or a system Chromium fallback when Playwright's bundled browser is not installed.
 * @returns {Promise<import("playwright-core").Browser>}
 */
async function launchBrowser() {
  const envExecutable = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim();
  if (envExecutable) {
    return chromium.launch({
      headless: true,
      executablePath: envExecutable,
    });
  }

  try {
    return await chromium.launch({ headless: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const isMissingExecutable =
      /executable doesn't exist|cannot find|enoent|browserType\.launch/i.test(message);
    if (!isMissingExecutable) {
      throw err;
    }

    const fallback = FALLBACK_CHROMIUM_PATHS.find((candidate) => existsSync(candidate));
    if (!fallback) {
      throw err;
    }

    console.log(`ui-playwright-e2e: using fallback Chromium executable at ${fallback}`);
    return chromium.launch({
      headless: true,
      executablePath: fallback,
    });
  }
}

/**
 * Terminates the server process with SIGTERM and a SIGKILL fallback after 5s.
 * @param {import("node:child_process").ChildProcess | undefined} child
 * @param {number} timeoutMs
 */
async function stopServer(child, timeoutMs = 5_000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  const exited = new Promise((resolveExit) => {
    child.once("exit", () => resolveExit(undefined));
  });

  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }

  let timer;
  const wait = (ms) =>
    new Promise((resolveWait) => {
      timer = setTimeout(() => resolveWait("timeout"), ms);
    });

  const termResult = await Promise.race([exited.then(() => "exited"), wait(timeoutMs)]);
  clearTimeout(timer);
  if (termResult === "exited") {
    return;
  }

  try {
    child.kill("SIGKILL");
  } catch {
    return;
  }

  const killResult = await Promise.race([exited.then(() => "exited"), wait(2_000)]);
  clearTimeout(timer);
  if (killResult !== "exited") {
    child.unref();
  }
}

async function main() {
  if (process.env.LOREDESK_UI_E2E_SKIP_BUILD !== "1") {
    console.log("ui-playwright-e2e: building loredesk CLI + UI package...");
    runChecked("pnpm", ["--filter", "loredesk", "build"], {
      cwd: rootDir,
      env: process.env,
    });
  } else {
    console.log("ui-playwright-e2e: skipping build (LOREDESK_UI_E2E_SKIP_BUILD=1)");
  }

  assert.ok(existsSync(cliBinScript), `Built CLI entrypoint not found at ${cliBinScript}`);

  const port = await allocateFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const tmpDir = await mkdtemp(join(tmpdir(), "loredesk-ui-e2e-"));
  const dbPath = join(tmpDir, "desk.db");
  const vaultPath = join(tmpDir, "vault.enc");
  const homeDir = join(tmpDir, "home");

  /** @type {import("node:child_process").ChildProcess | undefined} */
  let serverChild;
  /** @type {import("playwright-core").Browser | undefined} */
  let browser;

  try {
    await mkdir(homeDir, { recursive: true });

    /** @type {NodeJS.ProcessEnv} */
    const cleanEnv = { ...process.env };
    delete cleanEnv.LOREDESK_URL;
    delete cleanEnv.LOREDESK_DB;
    delete cleanEnv.LOREDESK_TOKEN;
    delete cleanEnv.LOREDESK_AS;
    cleanEnv.LOREDESK_VAULT_PATH = vaultPath;
    cleanEnv.LOREDESK_VAULT_DISABLE_KEYCHAIN = "1";
    cleanEnv.HOME = homeDir;

    console.log("ui-playwright-e2e: initializing saas-engineering desk...");
    runChecked(
      process.execPath,
      [cliBinScript, "init", "--template", "saas-engineering", "--db", dbPath],
      {
        cwd: tmpDir,
        env: cleanEnv,
        label: "loredesk init",
      },
    );

    let serverStdout = "";
    let serverStderr = "";
    console.log(`ui-playwright-e2e: starting server on ${baseUrl}...`);
    serverChild = spawn(
      process.execPath,
      [cliBinScript, "--db", dbPath, "--host", "127.0.0.1", "--port", String(port)],
      {
        cwd: tmpDir,
        env: cleanEnv,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    serverChild.stdout?.on("data", (chunk) => {
      serverStdout += chunk.toString("utf8");
    });
    serverChild.stderr?.on("data", (chunk) => {
      serverStderr += chunk.toString("utf8");
    });

    await waitForServerReady(
      baseUrl,
      serverChild,
      () => `--- stdout ---\n${serverStdout}\n--- stderr ---\n${serverStderr}`,
      15_000,
    );

    const canarySecret = [
      "sk",
      "ci",
      "canary",
      "never",
      "leak",
      randomBytes(6).toString("hex"),
    ].join("-");
    const tail4 = canarySecret.slice(-4);

    console.log("ui-playwright-e2e: seeding vault sleep_llm credential...");
    const putRes = await fetch(`${baseUrl}/api/v1/vault/credentials/sleep_llm`, {
      method: "PUT",
      headers: {
        Origin: baseUrl,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        provider: "openai",
        base_url: "https://api.openai.com/v1",
        model: "gpt-4o-mini",
        secret: canarySecret,
        auto_sleep_interval: "24h",
      }),
    });
    const putText = await putRes.text();
    assert.equal(
      putRes.status,
      200,
      `Expected PUT /api/v1/vault/credentials/sleep_llm to return 200, got ${putRes.status}: ${putText}`,
    );
    assert.equal(
      putText.includes(canarySecret),
      false,
      "PUT /api/v1/vault/credentials/sleep_llm response leaked raw canary secret",
    );
    assert.equal(
      putText.includes(tail4),
      true,
      `PUT /api/v1/vault/credentials/sleep_llm response missing masked tail (${tail4})`,
    );

    console.log("ui-playwright-e2e: launching headless Chromium...");
    browser = await launchBrowser();
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      acceptDownloads: true,
    });
    const page = await context.newPage();

    /** @type {string[]} */
    const pageErrors = [];
    /** @type {string[]} */
    const consoleErrors = [];
    /** @type {string[]} */
    const leaks = [];
    /** @type {Promise<void>[]} */
    const pendingResponseChecks = [];
    let vaultResponsesChecked = 0;

    page.on("pageerror", (err) => {
      pageErrors.push(err instanceof Error ? err.message : String(err));
    });

    page.on("console", (msg) => {
      if (msg.type() === "error") {
        consoleErrors.push(msg.text());
      }
    });

    page.on("response", (res) => {
      const url = res.url();
      if (!url.includes("/api/v1/vault/")) {
        return;
      }
      const check = (async () => {
        let bodyText;
        try {
          bodyText = await res.text();
        } catch {
          // Ignore non-text / redirected / aborted responses.
          return;
        }
        vaultResponsesChecked += 1;
        if (bodyText.includes(canarySecret)) {
          leaks.push(`Vault API response leaked canary secret (${res.status()} ${url})`);
        }
      })();
      pendingResponseChecks.push(check);
    });

    const views = [
      { label: "Home", path: "/" },
      { label: "My tasks", path: "/tasks" },
      { label: "Settings -> Credentials", path: "/settings?tab=credentials", expectTail: true },
    ];

    for (const view of views) {
      const targetUrl = `${baseUrl}${view.path}`;
      console.log(`ui-playwright-e2e: verifying ${view.label} (${view.path})...`);
      await page.goto(targetUrl, { waitUntil: "networkidle" });
      await page.waitForFunction(
        () => (document.body?.textContent?.trim().length ?? 0) > 0,
        undefined,
        { timeout: 10_000 },
      );

      if (view.expectTail) {
        await page.waitForFunction(
          (tail) => document.body?.textContent?.includes(tail) ?? false,
          tail4,
          { timeout: 10_000 },
        );
      }

      if (view.path === "/tasks") {
        const navLocator = page.locator(
          'nav.sidebar-nav[aria-label="Primary navigation"] .sidebar-nav-label',
        );
        await navLocator.first().waitFor({ state: "visible", timeout: 10_000 });
        const navLabels = (await navLocator.allTextContents()).map((label) => label.trim());
        assert.deepEqual(
          navLabels,
          ["My tasks", "Projects", "Knowledge", "Graph", "Agents", "Morning brief", "History"],
          `Expected primary nav labels in exact order, got: ${JSON.stringify(navLabels)}`,
        );
      }

      const snapshot = await page.evaluate(() => ({
        html: document.documentElement.innerHTML,
        text: document.body?.textContent ?? "",
      }));
      assert.ok(snapshot.text.trim().length > 0, `${view.label} rendered an empty body`);
      if (snapshot.html.includes(canarySecret)) {
        leaks.push(`${view.label} (${view.path}): documentElement.innerHTML leaked canary secret`);
      }
      if (snapshot.text.includes(canarySecret)) {
        leaks.push(`${view.label} (${view.path}): document.body.textContent leaked canary secret`);
      }
    }

    // Pending closures / Proposed resolution E2E flow
    console.log("ui-playwright-e2e: verifying Pending closures / Proposed resolution flow...");
    const reviewer = "human:e2e-reviewer";
    const agentHeaders = {
      Origin: baseUrl,
      "Content-Type": "application/json",
      "x-loredesk-actor": "agent:e2e-coder",
    };

    const createTaskRes = await fetch(`${baseUrl}/api/v1/tasks`, {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({
        title: "E2E: approve pending closure",
        body: "Created by ci-ui-playwright-e2e",
        assignee: reviewer,
      }),
    });
    const createTaskText = await createTaskRes.text();
    assert.ok(
      createTaskRes.status === 200 || createTaskRes.status === 201,
      `Expected POST /api/v1/tasks to return 200 or 201, got ${createTaskRes.status}: ${createTaskText}`,
    );
    const createTaskJson = JSON.parse(createTaskText);
    const taskId = createTaskJson.id ?? createTaskJson.task?.id;
    assert.ok(
      typeof taskId === "string" && taskId.length > 0,
      `Expected task id from POST /api/v1/tasks, got: ${createTaskText}`,
    );

    const encodedTaskId = taskId
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    const resolutionSummary = `E2E resolution: verified closure flow ${randomBytes(3).toString("hex")}`;

    const proposeRes = await fetch(`${baseUrl}/api/v1/tasks/${encodedTaskId}/propose-closure`, {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({
        result: resolutionSummary,
        comment: "Proposed by E2E agent",
      }),
    });
    const proposeText = await proposeRes.text();
    assert.equal(
      proposeRes.status,
      200,
      `Expected POST /api/v1/tasks/${encodedTaskId}/propose-closure to return 200, got ${proposeRes.status}: ${proposeText}`,
    );
    const proposeJson = JSON.parse(proposeText);
    assert.equal(
      proposeJson.state,
      "open",
      `Expected proposed task state to remain "open", got ${String(proposeJson.state)}`,
    );
    assert.equal(
      proposeJson.proposed_closure?.result,
      resolutionSummary,
      `Expected proposed_closure.result to match resolutionSummary, got ${proposeText}`,
    );

    const checkDomForCanary = async (label) => {
      const snapshot = await page.evaluate(() => ({
        html: document.documentElement.innerHTML,
        text: document.body?.textContent ?? "",
      }));
      assert.ok(snapshot.text.trim().length > 0, `${label} rendered an empty body`);
      if (snapshot.html.includes(canarySecret)) {
        leaks.push(`${label}: documentElement.innerHTML leaked canary secret`);
      }
      if (snapshot.text.includes(canarySecret)) {
        leaks.push(`${label}: document.body.textContent leaked canary secret`);
      }
    };

    const reviewerTasksUrl = `${baseUrl}/tasks?as=${encodeURIComponent(reviewer)}`;
    await page.goto(reviewerTasksUrl, { waitUntil: "networkidle" });

    const card = page.locator('[data-testid="pending-closures-card"]');
    await card.waitFor({ state: "visible", timeout: 10_000 });
    const cardText = (await card.textContent()) ?? "";
    assert.ok(
      cardText.includes("Pending closures"),
      `Expected pending-closures-card to contain "Pending closures", got: ${cardText}`,
    );
    const countText = (
      (await page.locator('[data-testid="pending-closures-count"]').textContent()) ?? ""
    ).trim();
    assert.equal(countText, "1", `Expected pending-closures-count to be "1", got "${countText}"`);

    const row = card.locator(`.closure-row-wrap[data-task-id="${taskId}"]`);
    assert.equal(
      await row.count(),
      1,
      `Expected exactly 1 closure row for ${taskId}, got ${await row.count()}`,
    );
    const rowText = (await row.textContent()) ?? "";
    assert.ok(
      rowText.includes(resolutionSummary),
      `Expected closure row to contain "${resolutionSummary}", got: ${rowText}`,
    );
    await checkDomForCanary(`Pending closures (${reviewerTasksUrl})`);

    // Proposed resolution banner is rendered on the task detail view.
    await row.locator(".closure-task-link").click();
    const proposalBanner = page.locator('[aria-label="Proposed resolution"]');
    await proposalBanner.waitFor({ state: "visible", timeout: 10_000 });
    await page.waitForFunction(
      () => document.body?.textContent?.includes("Proposed resolution") ?? false,
      undefined,
      { timeout: 10_000 },
    );
    const bannerText = (await proposalBanner.textContent()) ?? "";
    assert.ok(
      bannerText.includes("Proposed resolution"),
      `Expected Proposed resolution banner text to include "Proposed resolution", got: ${bannerText}`,
    );
    assert.ok(
      bannerText.includes(resolutionSummary),
      `Expected Proposed resolution banner to contain "${resolutionSummary}", got: ${bannerText}`,
    );
    await checkDomForCanary(`Proposed resolution detail (${taskId})`);

    // Return to the reviewer's tasks view and approve from the Pending closures card.
    await page.goto(reviewerTasksUrl, { waitUntil: "networkidle" });
    await card.waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(
      await row.count(),
      1,
      `Expected closure row for ${taskId} after navigating back, got ${await row.count()}`,
    );
    await checkDomForCanary(`Pending closures before approve (${reviewerTasksUrl})`);

    await row.getByRole("button", { name: "Approve", exact: true }).click();
    await card.waitFor({ state: "detached", timeout: 10_000 });
    assert.equal(
      await page.locator('[data-testid="pending-closures-card"]').count(),
      0,
      "Expected pending-closures-card to be removed after approval",
    );

    // Confirm persisted task state via REST:
    // GET /api/v1/tasks/{id}/proposal returns { id, state, assignee?, proposed_closure: ProposedClosure | null }
    // and GET /api/v1/concepts/{id} returns the full task concept { id, ..., task: { state, result?, proposed_closure?, ... } }.
    const reviewerHeaders = { "x-loredesk-actor": reviewer };
    const proposalCheckRes = await fetch(`${baseUrl}/api/v1/tasks/${encodedTaskId}/proposal`, {
      headers: reviewerHeaders,
    });
    const proposalCheckText = await proposalCheckRes.text();
    assert.equal(
      proposalCheckRes.status,
      200,
      `Expected GET /api/v1/tasks/${encodedTaskId}/proposal to return 200, got ${proposalCheckRes.status}: ${proposalCheckText}`,
    );
    const proposalCheckJson = JSON.parse(proposalCheckText);
    assert.equal(
      proposalCheckJson.state,
      "done",
      `Expected approved task state to be "done", got ${String(proposalCheckJson.state)}`,
    );
    assert.equal(
      proposalCheckJson.proposed_closure,
      null,
      `Expected proposed_closure to be null after approval, got ${proposalCheckText}`,
    );

    const conceptCheckRes = await fetch(`${baseUrl}/api/v1/concepts/${encodedTaskId}`, {
      headers: reviewerHeaders,
    });
    const conceptCheckText = await conceptCheckRes.text();
    assert.equal(
      conceptCheckRes.status,
      200,
      `Expected GET /api/v1/concepts/${encodedTaskId} to return 200, got ${conceptCheckRes.status}: ${conceptCheckText}`,
    );
    const conceptCheckJson = JSON.parse(conceptCheckText);
    assert.equal(
      conceptCheckJson.task?.state,
      "done",
      `Expected concept task.state to be "done", got ${String(conceptCheckJson.task?.state)}`,
    );
    assert.equal(
      conceptCheckJson.task?.proposed_closure ?? null,
      null,
      `Expected concept task.proposed_closure to be absent/null after approval, got ${conceptCheckText}`,
    );
    assert.equal(
      conceptCheckJson.task?.result,
      resolutionSummary,
      `Expected concept task.result to match approved resolutionSummary, got ${conceptCheckText}`,
    );

    const hasProposalRes = await fetch(`${baseUrl}/api/v1/tasks?has_proposal=true`, {
      headers: reviewerHeaders,
    });
    const hasProposalText = await hasProposalRes.text();
    assert.equal(
      hasProposalRes.status,
      200,
      `Expected GET /api/v1/tasks?has_proposal=true to return 200, got ${hasProposalRes.status}: ${hasProposalText}`,
    );
    const hasProposalJson = JSON.parse(hasProposalText);
    assert.ok(
      Array.isArray(hasProposalJson.tasks),
      `Expected { tasks: [...] } from GET /api/v1/tasks?has_proposal=true, got ${hasProposalText}`,
    );
    assert.equal(
      hasProposalJson.tasks.some((t) => t.id === taskId),
      false,
      `Expected ${taskId} not to appear in GET /api/v1/tasks?has_proposal=true after approval`,
    );

    console.log(
      `ui-playwright-e2e: Pending closures flow ok — approved ${taskId}, state=done, card removed`,
    );

    // Explicit epic sort_order / POST /api/v1/tasks/reorder E2E flow
    console.log("ui-playwright-e2e: verifying epic sort_order & task_reorder rendering...");
    const projSlug = `e2e-order-${randomBytes(3).toString("hex")}`;
    const createProjRes = await fetch(`${baseUrl}/api/v1/projects`, {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({
        slug: projSlug,
        title: "E2E Ordered Epics",
        goal: "Verify explicit epic sort_order rendering in project view",
        kinds: ["epic", "task"],
      }),
    });
    const createProjText = await createProjRes.text();
    assert.equal(
      createProjRes.status,
      201,
      `Expected POST /api/v1/projects to return 201, got ${createProjRes.status}: ${createProjText}`,
    );
    const projectId = `projects/${projSlug}`;

    const epicIds = [];
    for (const label of ["[e01] Alpha epic", "[e02] Beta epic", "[e03] Gamma epic"]) {
      const res = await fetch(`${baseUrl}/api/v1/tasks`, {
        method: "POST",
        headers: agentHeaders,
        body: JSON.stringify({
          title: label,
          body: `Epic body for ${label}`,
          project: projectId,
          kind: "epic",
        }),
      });
      const text = await res.text();
      assert.equal(
        res.status,
        201,
        `Expected POST /api/v1/tasks for ${label} to return 201, got ${res.status}: ${text}`,
      );
      const json = JSON.parse(text);
      epicIds.push(json.id);
    }

    // Reorder epics to [e01], [e02], [e03] even though [e03] was created last
    const reorderRes = await fetch(`${baseUrl}/api/v1/tasks/reorder`, {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({ task_ids: epicIds, start: 0 }),
    });
    const reorderText = await reorderRes.text();
    assert.equal(
      reorderRes.status,
      200,
      `Expected POST /api/v1/tasks/reorder to return 200, got ${reorderRes.status}: ${reorderText}`,
    );

    const projectUrl = `${baseUrl}/projects/${encodeURIComponent(projSlug)}`;
    await page.goto(projectUrl, { waitUntil: "networkidle" });
    await page.waitForFunction(
      () =>
        (document.body?.textContent?.includes("[e01] Alpha epic") ?? false) &&
        (document.body?.textContent?.includes("[e02] Beta epic") ?? false) &&
        (document.body?.textContent?.includes("[e03] Gamma epic") ?? false),
      undefined,
      { timeout: 10_000 },
    );

    const epicPositions = await page.evaluate(() => {
      const text = document.body?.textContent ?? "";
      return {
        e01: text.indexOf("[e01] Alpha epic"),
        e02: text.indexOf("[e02] Beta epic"),
        e03: text.indexOf("[e03] Gamma epic"),
      };
    });
    assert.ok(
      epicPositions.e01 >= 0 &&
        epicPositions.e02 > epicPositions.e01 &&
        epicPositions.e03 > epicPositions.e02,
      `Expected [e01] above [e02] above [e03] in DOM, got indices: ${JSON.stringify(epicPositions)}`,
    );
    await checkDomForCanary(`Project epic order (${projectUrl})`);
    console.log("ui-playwright-e2e: epic sort_order & task_reorder rendering ok");

    // My tasks project filter persistence E2E flow
    console.log("ui-playwright-e2e: verifying My tasks project filter & URL persistence...");
    const tasksUrl = `${baseUrl}/tasks`;
    await page.goto(tasksUrl, { waitUntil: "networkidle" });
    const projectFilterSelect = page.locator('[data-testid="tasks-project-filter"]');
    await projectFilterSelect.waitFor({ state: "visible", timeout: 10_000 });

    const projectOptionValues = await projectFilterSelect
      .locator("option")
      .evaluateAll((opts) =>
        opts
          .map((opt) => /** @type {HTMLOptionElement} */ (opt).value)
          .filter((val) => val !== "" && val !== "__none__"),
      );
    const targetProjectValue = projectOptionValues.includes(projectId)
      ? projectId
      : projectOptionValues[0];
    assert.ok(
      typeof targetProjectValue === "string" && targetProjectValue.length > 0,
      `Expected at least one project option in tasks-project-filter, got: ${JSON.stringify(projectOptionValues)}`,
    );

    await projectFilterSelect.selectOption(targetProjectValue);
    assert.ok(
      page.url().includes("project="),
      `Expected URL to contain "project=" after selecting project filter, got: ${page.url()}`,
    );
    assert.equal(
      new URL(page.url()).searchParams.get("project"),
      targetProjectValue,
      `Expected URL ?project= param to equal ${targetProjectValue}, got: ${page.url()}`,
    );

    await page.reload({ waitUntil: "networkidle" });
    await projectFilterSelect.waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(
      await projectFilterSelect.inputValue(),
      targetProjectValue,
      `Expected tasks-project-filter value to persist after reload (expected ${targetProjectValue})`,
    );
    await checkDomForCanary(`My tasks project filter (${page.url()})`);
    console.log(
      `ui-playwright-e2e: My tasks project filter ok — selected ${targetProjectValue}, persisted across reload`,
    );

    // Regression: project with 0 Needs you tasks shows project-scoped empty state (never "Inbox zero")
    console.log(
      "ui-playwright-e2e: verifying project-scoped empty state & 390px mobile layout on Needs you...",
    );
    const emptyProjSlug = `e2e-empty-${randomBytes(3).toString("hex")}`;
    const createEmptyProjRes = await fetch(`${baseUrl}/api/v1/projects`, {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({
        slug: emptyProjSlug,
        title: "E2E Empty Needs You Project",
        goal: "Verify project-scoped empty state without global Inbox zero",
        kinds: ["task"],
      }),
    });
    const createEmptyProjText = await createEmptyProjRes.text();
    assert.equal(
      createEmptyProjRes.status,
      201,
      `Expected POST /api/v1/projects for ${emptyProjSlug} to return 201, got ${createEmptyProjRes.status}: ${createEmptyProjText}`,
    );
    const emptyProjectId = `projects/${emptyProjSlug}`;

    // Create a task in emptyProjectId assigned to agent:e2e-coder (not Needs you for reviewer)
    const emptyProjTaskRes = await fetch(`${baseUrl}/api/v1/tasks`, {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({
        title: "E2E agent-only task in empty-needs-you project",
        body: "Assigned to agent so Needs you stays empty for the human actor",
        project: emptyProjectId,
        assignee: "agent:e2e-coder",
      }),
    });
    const emptyProjTaskText = await emptyProjTaskRes.text();
    assert.equal(
      emptyProjTaskRes.status,
      201,
      `Expected POST /api/v1/tasks for ${emptyProjectId} to return 201, got ${emptyProjTaskRes.status}: ${emptyProjTaskText}`,
    );

    // Ensure another project still has a Needs you task for the browser human actor
    const otherNeedsYouTaskRes = await fetch(`${baseUrl}/api/v1/tasks`, {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({
        title: "E2E human decision in other project",
        body: "Assigned to human reviewer so overall waiting count is non-zero",
        project: projectId,
        assignee: reviewer,
      }),
    });
    const otherNeedsYouTaskText = await otherNeedsYouTaskRes.text();
    assert.equal(
      otherNeedsYouTaskRes.status,
      201,
      `Expected POST /api/v1/tasks for ${projectId} Needs you task to return 201, got ${otherNeedsYouTaskRes.status}: ${otherNeedsYouTaskText}`,
    );

    const emptyProjectFilterUrl = `${baseUrl}/tasks?project=${encodeURIComponent(emptyProjectId)}`;
    await page.goto(emptyProjectFilterUrl, { waitUntil: "networkidle" });

    const emptyState = page.locator('[data-testid="tasks-project-filter-empty"]');
    await emptyState.waitFor({ state: "visible", timeout: 10_000 });
    const showAllBtn = page.locator('[data-testid="tasks-project-filter-show-all"]');
    await showAllBtn.waitFor({ state: "visible", timeout: 10_000 });
    const desktopBodyText = (await page.evaluate(() => document.body?.textContent ?? "")) ?? "";
    assert.equal(
      desktopBodyText.includes("Inbox zero"),
      false,
      `Expected filtered Needs you view not to include "Inbox zero", got: ${desktopBodyText.slice(0, 400)}`,
    );
    await checkDomForCanary(`My tasks project filter empty state (${emptyProjectFilterUrl})`);

    // Mobile 390x844 check: show-all button height >= 44, zero horizontal overflow, Show all restores Needs you
    const mobileContext = await browser.newContext({ viewport: { width: 390, height: 844 } });
    try {
      const mobilePage = await mobileContext.newPage();
      mobilePage.on("pageerror", (err) => {
        pageErrors.push(
          `mobile: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
        );
      });
      mobilePage.on("console", (msg) => {
        if (msg.type() === "error") {
          consoleErrors.push(`mobile: ${msg.text()}`);
        }
      });

      const mobileEmptyUrl = `${baseUrl}/tasks?as=${encodeURIComponent(reviewer)}&project=${encodeURIComponent(emptyProjectId)}`;
      await mobilePage.goto(mobileEmptyUrl, { waitUntil: "networkidle" });

      const mobileEmptyState = mobilePage.locator('[data-testid="tasks-project-filter-empty"]');
      await mobileEmptyState.waitFor({ state: "visible", timeout: 10_000 });
      const mobileShowAllBtn = mobilePage.locator('[data-testid="tasks-project-filter-show-all"]');
      await mobileShowAllBtn.waitFor({ state: "visible", timeout: 10_000 });

      const mobileBodyText =
        (await mobilePage.evaluate(() => document.body?.textContent ?? "")) ?? "";
      assert.equal(
        mobileBodyText.includes("Inbox zero"),
        false,
        `Expected mobile filtered Needs you view not to include "Inbox zero", got: ${mobileBodyText.slice(0, 400)}`,
      );

      const showAllBox = await mobileShowAllBtn.boundingBox();
      assert.ok(showAllBox !== null, "Expected mobile tasks-project-filter-show-all boundingBox");
      assert.ok(
        showAllBox.height >= 44,
        `Expected mobile tasks-project-filter-show-all height >= 44, got ${showAllBox.height}`,
      );

      const mobileFilterToggle = mobilePage.locator(".tasks-filter-toggle");
      if (await mobileFilterToggle.isVisible()) {
        await mobileFilterToggle.click();
        await mobilePage
          .locator("#tasks-filter-panel")
          .waitFor({ state: "visible", timeout: 10_000 });
      }
      const mobileProjectFilter = mobilePage.locator('[data-testid="tasks-project-filter"]');
      await mobileProjectFilter.waitFor({ state: "visible", timeout: 10_000 });
      const mobileSelectFontPx = await mobileProjectFilter.evaluate((el) =>
        Number.parseFloat(getComputedStyle(el).fontSize),
      );
      assert.ok(
        mobileSelectFontPx >= 16,
        `Expected mobile project filter select font-size >= 16px (no iOS zoom), got ${mobileSelectFontPx}`,
      );
      const mobileClearBtn = mobilePage.locator('[data-testid="tasks-filter-clear"]');
      await mobileClearBtn.waitFor({ state: "visible", timeout: 10_000 });
      const clearBox = await mobileClearBtn.boundingBox();
      assert.ok(clearBox !== null, "Expected mobile tasks-filter-clear boundingBox");
      assert.ok(
        clearBox.width >= 44 && clearBox.height >= 44,
        `Expected mobile clear button >= 44x44, got ${clearBox.width}x${clearBox.height}`,
      );

      const mobileOverflow = await mobilePage.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      assert.equal(
        mobileOverflow,
        0,
        `Expected zero horizontal overflow at 390x844, got ${mobileOverflow}`,
      );

      await mobileShowAllBtn.click();
      assert.equal(
        new URL(mobilePage.url()).searchParams.has("project"),
        false,
        `Expected URL to have no project param after clicking Show all projects, got: ${mobilePage.url()}`,
      );
      await mobilePage.locator('[data-testid="inbox-card"]').first().waitFor({
        state: "visible",
        timeout: 10_000,
      });
    } finally {
      await mobileContext.close();
    }

    // Desktop Show all projects click clears ?project= and reveals Needs you inbox cards
    await showAllBtn.click();
    assert.equal(
      new URL(page.url()).searchParams.has("project"),
      false,
      `Expected desktop URL to have no project param after clicking Show all projects, got: ${page.url()}`,
    );
    await page.locator('[data-testid="inbox-card"]').first().waitFor({
      state: "visible",
      timeout: 10_000,
    });
    console.log(
      "ui-playwright-e2e: project-scoped empty state & 390px mobile Show all regression ok",
    );

    // Settings -> Export desk (.tar.gz) E2E flow (desktop 1440px + mobile 390px)
    console.log("ui-playwright-e2e: verifying Settings Export desk (.tar.gz) flow...");
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${baseUrl}/settings`, { waitUntil: "networkidle" });

    const exportBtn = page.getByRole("button", { name: "Export .tar.gz" });
    await exportBtn.waitFor({ state: "visible", timeout: 10_000 });

    const desktopOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    assert.ok(
      desktopOverflow <= 0,
      `Expected 0px horizontal overflow on /settings at 1440px, got ${desktopOverflow}px`,
    );

    const [exportResponse, download] = await Promise.all([
      page.waitForResponse(
        (res) =>
          res.request().method() === "GET" && new URL(res.url()).pathname === "/api/v1/export",
        { timeout: 15_000 },
      ),
      page.waitForEvent("download", { timeout: 15_000 }),
      exportBtn.click(),
    ]);

    assert.equal(
      exportResponse.status(),
      200,
      `Expected GET /api/v1/export to return 200, got ${exportResponse.status()}`,
    );

    const suggestedFilename = download.suggestedFilename();
    assert.match(
      suggestedFilename,
      /^loredesk-export-\d{4}-\d{2}-\d{2}\.tar\.gz$/,
      `Expected download filename to match loredesk-export-YYYY-MM-DD.tar.gz, got "${suggestedFilename}"`,
    );

    const savedExportPath = join(tmpDir, suggestedFilename);
    await download.saveAs(savedExportPath);
    const archiveBytes = await readFile(savedExportPath);
    assert.ok(
      archiveBytes.length > 0,
      `Expected downloaded archive ${suggestedFilename} to be non-empty`,
    );
    assert.equal(
      archiveBytes[0],
      0x1f,
      `Expected gzip magic byte 0x1f, got 0x${archiveBytes[0]?.toString(16)}`,
    );
    assert.equal(
      archiveBytes[1],
      0x8b,
      `Expected gzip magic byte 0x8b, got 0x${archiveBytes[1]?.toString(16)}`,
    );

    const exportStatus = page.locator('[data-testid="settings-export-status"]');
    await exportStatus.waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(
      ((await exportStatus.textContent()) ?? "").trim(),
      `Exported ${suggestedFilename}`,
      `Expected export status to read "Exported ${suggestedFilename}"`,
    );
    await checkDomForCanary("Settings Export desk (/settings)");

    // Mobile 390px layout check: 0px horizontal overflow & button >= 44px tall
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(100);
    const mobileOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    assert.ok(
      mobileOverflow <= 0,
      `Expected 0px horizontal overflow on /settings at 390px, got ${mobileOverflow}px`,
    );
    const exportBtnBox = await exportBtn.boundingBox();
    assert.ok(exportBtnBox !== null, "Expected Export .tar.gz button bounding box at 390px");
    assert.ok(
      exportBtnBox.height >= 44,
      `Expected Export .tar.gz button height >= 44px at 390px, got ${exportBtnBox.height}px`,
    );
    console.log(
      `ui-playwright-e2e: Settings Export desk ok — downloaded ${suggestedFilename} (${archiveBytes.length} bytes), 0px overflow at 1440px/390px, mobile button ${Math.round(exportBtnBox.height)}px`,
    );

    await Promise.all(pendingResponseChecks);
    await context.close();

    assert.deepEqual(pageErrors, [], `Unexpected pageerror(s): ${JSON.stringify(pageErrors)}`);
    assert.deepEqual(
      consoleErrors,
      [],
      `Unexpected console error(s): ${JSON.stringify(consoleErrors)}`,
    );
    assert.ok(
      vaultResponsesChecked >= 1,
      `Expected at least 1 /api/v1/vault/ response to be checked, got ${vaultResponsesChecked}`,
    );
    assert.deepEqual(leaks, [], `Canary secret leak(s) detected: ${JSON.stringify(leaks)}`);

    console.log(
      `ui-playwright-e2e: ok — verified ${views.length} views, Pending closures / Proposed resolution flow, ${vaultResponsesChecked} vault API response(s), 0 leaks, 0 errors`,
    );
  } finally {
    await browser?.close();
    await stopServer(serverChild, 5_000);
    await rm(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(
    `ui-playwright-e2e: failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
  );
  process.exit(1);
});
