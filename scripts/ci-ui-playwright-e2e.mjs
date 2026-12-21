#!/usr/bin/env node
// Web UI Playwright E2E test: boots a local Loredesk server against an isolated
// temp database and encrypted vault, seeds a runtime canary secret, visits the
// main UI views in headless Chromium, verifies vault masking, and asserts zero
// console/page errors and zero secret leaks in DOM or API responses.
//
// Usage: node scripts/ci-ui-playwright-e2e.mjs

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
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
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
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
      `ui-playwright-e2e: ok — verified ${views.length} views, ${vaultResponsesChecked} vault API response(s), 0 leaks, 0 errors`,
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
