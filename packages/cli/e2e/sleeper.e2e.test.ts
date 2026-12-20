import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createDesk, createFakeClock, openDatabase } from "@loredesk/core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { REPO_ROOT } from "./helpers.js";

const DAY_MS = 86_400_000;
const BIN_PATH = resolve(REPO_ROOT, "packages/cli/dist/bin.js");

interface MockLlmServer {
  baseUrl: string;
  setMode: (mode: "ok" | "error500" | "redirect302") => void;
  getRequests: () => { url: string; auth?: string }[];
  close: () => Promise<void>;
}

async function startMockLlmServer(secretToEcho: string): Promise<MockLlmServer> {
  let mode: "ok" | "error500" | "redirect302" = "ok";
  const requests: { url: string; auth?: string }[] = [];

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const auth = req.headers.authorization;
      requests.push({ url: req.url ?? "", ...(auth ? { auth } : {}) });

      if (mode === "redirect302") {
        res.statusCode = 302;
        res.setHeader("location", "http://127.0.0.1:9/stolen");
        res.end();
        return;
      }

      if (mode === "error500") {
        res.statusCode = 500;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            error: {
              message: `Upstream failure echoing key ${secretToEcho} and Bearer ${secretToEcho}`,
            },
          }),
        );
        return;
      }

      const rawBody = Buffer.concat(chunks).toString("utf8");
      const parsed = JSON.parse(rawBody) as {
        messages?: { role: string; content: string }[];
      };
      const sys = parsed.messages?.[0]?.content ?? "";

      let contentObj: Record<string, unknown> = {};
      if (sys.includes("duplicate or near-duplicate")) {
        contentObj = {
          duplicates: [
            {
              merge_from: "guides/release-notes-copy",
              merge_into: "guides/release-checklist",
              title: "Merge duplicate release checklists",
              rationale: `Overlap detected (echo ${secretToEcho}).`,
              proposed_body: "Unified release checklist.",
              why: "Duplicate release guides",
            },
          ],
        };
      } else if (sys.includes("contradictions or conflicting")) {
        contentObj = {
          contradictions: [
            {
              targets: ["decisions/cache-redis", "decisions/cache-none"],
              title: "Conflicting caching policy",
              summary: "One decision requires Redis caching while another forbids external caches.",
              resolution: "Keep one active caching policy and archive the other.",
              why: "Conflicting caching decisions",
            },
          ],
        };
      } else if (sys.includes("not been updated recently")) {
        contentObj = {
          stale: [
            {
              id: "runbooks/legacy-backup",
              title: "Review stale legacy backup runbook",
              rationale: "Frequently read but untouched for >30 days.",
              suggested_action: "Verify backup script paths.",
              proposed_tags: ["stale", "needs-review"],
              why: "High-read stale runbook",
            },
          ],
        };
      }

      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          id: "chatcmpl-e2e",
          model: "mock-llm",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: JSON.stringify(contentObj) },
            },
          ],
          usage: { prompt_tokens: 80, completion_tokens: 40, total_tokens: 120 },
        }),
      );
    });
  });

  await new Promise<void>((resolveListen) => {
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const addr = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    setMode: (next) => {
      mode = next;
    },
    getRequests: () => [...requests],
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      }),
  };
}

async function runBuiltCli(
  args: string[],
  envOverrides: Record<string, string | undefined> = {},
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  // Build a clean environment with no ambient LLM or Loredesk URL/token vars.
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const key of [
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "GEMINI_API_KEY",
    "LOREDESK_LLM_PROVIDER",
    "LOREDESK_LLM_MODEL",
    "LOREDESK_LLM_BASE_URL",
    "LOREDESK_LLM_API_KEY",
    "OLLAMA_HOST",
    "LOREDESK_URL",
    "LOREDESK_TOKEN",
    "LOREDESK_DB",
    "LOREDESK_AS",
    "LOREDESK_ACTOR",
  ]) {
    delete cleanEnv[key];
  }
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete cleanEnv[k];
    else cleanEnv[k] = v;
  }

  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [BIN_PATH, ...args], {
      cwd: REPO_ROOT,
      env: cleanEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));
    child.on("error", rejectRun);
    child.on("close", (code) => {
      resolveRun({
        status: code,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    });
  });
}

async function seedE2eDesk(dbPath: string): Promise<void> {
  const clock = createFakeClock("2026-09-01T08:00:00.000Z");
  const storage = await openDatabase({ path: dbPath, clock });
  const desk = createDesk({ storage, clock });
  try {
    await desk.actors.addActor("agent:loredesk-sleeper", {
      name: "Sleeper",
      withToken: false,
    });
    await desk.actors.grantRole("agent:loredesk-sleeper", "sleeper");

    // Stale candidate: read 4 times, then backdated > 30 days
    await desk.changes.write("human:alice", {
      id: "runbooks/legacy-backup",
      type: "Guide",
      title: "Legacy Backup Runbook",
      tags: ["ops"],
      body: "Backup procedure from 2024.",
      status: "published",
    });
    for (let i = 0; i < 4; i++) {
      await desk.changes.read({ ids: ["runbooks/legacy-backup"] });
    }
    await desk.flushReadStats();

    clock.advance(45 * DAY_MS);

    // Near-duplicate pair
    await desk.changes.write("human:alice", {
      id: "guides/release-checklist",
      type: "Guide",
      title: "Release Checklist",
      tags: ["ops"],
      body: "Run tests, tag release, deploy canary, monitor metrics.",
      status: "published",
    });
    await desk.changes.write("human:alice", {
      id: "guides/release-notes-copy",
      type: "Guide",
      title: "Release Checklist Copy",
      tags: ["ops"],
      body: "Run tests, tag release, deploy canary, monitor metrics carefully.",
      status: "published",
    });

    // Contradicting decisions
    await desk.changes.write("human:alice", {
      id: "decisions/cache-redis",
      type: "Decision",
      title: "Use Redis Cache",
      tags: ["arch"],
      body: "All read endpoints must cache responses in Redis.",
      status: "published",
    });
    await desk.changes.write("human:alice", {
      id: "decisions/cache-none",
      type: "Decision",
      title: "No External Cache",
      tags: ["arch"],
      body: "External cache servers such as Redis are strictly prohibited.",
      status: "published",
    });
  } finally {
    await desk.close();
  }
}

describe("loredesk sleep run e2e (built CLI + offline mock HTTP LLM)", () => {
  const cleanups: (() => Promise<void>)[] = [];

  beforeAll(() => {
    execFileSync("pnpm", ["--filter", "loredesk", "build"], {
      cwd: REPO_ROOT,
      stdio: "pipe",
    });
  }, 180_000);

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  afterAll(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("fails cleanly with exit 1 and actionable error when no LLM provider is configured", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "loredesk-sleeper-e2e-noprov-"));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));
    const dbPath = join(workDir, "lore.db");
    await seedE2eDesk(dbPath);

    const res = await runBuiltCli(["sleep", "run", "--db", dbPath]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("NO_PROVIDER_CONFIGURED");
    expect(res.stderr).toContain("OPENAI_API_KEY");
  });

  it("runs dry-run, commits proposals without modifying verified concepts, is idempotent, and handles 500/302 safely with redaction", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "loredesk-sleeper-e2e-"));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));
    const dbPath = join(workDir, "lore.db");
    await seedE2eDesk(dbPath);

    const secretKey = "sk-proj-E2eSleeperSecretKey987654321";
    const mockServer = await startMockLlmServer(secretKey);
    cleanups.push(() => mockServer.close());

    // 1. Dry-run -> exit 0, desk unchanged, secret redacted
    const dryRes = await runBuiltCli(
      [
        "sleep",
        "run",
        "--db",
        dbPath,
        "--provider",
        "openai-compatible",
        "--base-url",
        mockServer.baseUrl,
        "--model",
        "mock-llm",
        "--dry-run",
        "--json",
      ],
      { LOREDESK_LLM_API_KEY: secretKey },
    );
    expect(dryRes.status, `stderr: ${dryRes.stderr}`).toBe(0);
    expect(dryRes.stdout).not.toContain(secretKey);
    expect(dryRes.stderr).not.toContain(secretKey);
    const dryJson = JSON.parse(dryRes.stdout) as {
      status: string;
      totals: { proposed: number; applied: number };
    };
    expect(dryJson.status).toBe("dry_run");
    expect(dryJson.totals.proposed).toBe(3);
    expect(dryJson.totals.applied).toBe(0);

    // 2. Provider 500 -> exit 1, desk unchanged, API key redacted from stdout & stderr
    mockServer.setMode("error500");
    const err500Res = await runBuiltCli(
      [
        "sleep",
        "run",
        "--db",
        dbPath,
        "--provider",
        "openai-compatible",
        "--base-url",
        mockServer.baseUrl,
        "--model",
        "mock-llm",
      ],
      { LOREDESK_LLM_API_KEY: secretKey },
    );
    expect(err500Res.status).toBe(1);
    expect(err500Res.stderr).toContain("PROVIDER_SERVER_ERROR");
    expect(err500Res.stdout).not.toContain(secretKey);
    expect(err500Res.stderr).not.toContain(secretKey);

    // 3. Provider 302 redirect -> exit 1, PROVIDER_REDIRECT_BLOCKED, secret redacted
    mockServer.setMode("redirect302");
    const redirRes = await runBuiltCli(
      [
        "sleep",
        "run",
        "--db",
        dbPath,
        "--provider",
        "openai-compatible",
        "--base-url",
        mockServer.baseUrl,
        "--model",
        "mock-llm",
      ],
      { LOREDESK_LLM_API_KEY: secretKey },
    );
    expect(redirRes.status).toBe(1);
    expect(redirRes.stderr).toContain("PROVIDER_REDIRECT_BLOCKED");
    expect(redirRes.stdout).not.toContain(secretKey);
    expect(redirRes.stderr).not.toContain(secretKey);

    // 4. Real run -> exit 0, --json stats, draft proposals created, verified concepts untouched
    mockServer.setMode("ok");
    const runRes = await runBuiltCli(
      [
        "sleep",
        "run",
        "--db",
        dbPath,
        "--provider",
        "openai-compatible",
        "--base-url",
        mockServer.baseUrl,
        "--model",
        "mock-llm",
        "--json",
      ],
      { LOREDESK_LLM_API_KEY: secretKey },
    );
    expect(runRes.status, `stderr: ${runRes.stderr}`).toBe(0);
    expect(runRes.stdout).not.toContain(secretKey);
    expect(runRes.stderr).not.toContain(secretKey);

    const runJson = JSON.parse(runRes.stdout) as {
      status: string;
      change_id: string;
      report_id: string;
      totals: { proposed: number; applied: number };
    };
    expect(runJson.status).toBe("committed");
    expect(runJson.change_id).toMatch(/^c-\d+$/);
    expect(runJson.report_id).toMatch(/^sleep\/\d{4}-\d{2}-\d{2}/);
    expect(runJson.totals.proposed).toBe(3);
    expect(runJson.totals.applied).toBe(3);

    // Verify DB state: draft proposals exist, no secret in DB, human-verified concepts untouched
    const verifyStorage = await openDatabase({ path: dbPath });
    const verifyDesk = createDesk({ storage: verifyStorage });
    try {
      const proposals = await verifyDesk.changes.listConcepts({
        under: "sleep/proposals",
        status: "draft",
      });
      expect(proposals).toHaveLength(3);

      const verified = await verifyDesk.changes.read({
        ids: [
          "guides/release-checklist",
          "guides/release-notes-copy",
          "decisions/cache-redis",
          "decisions/cache-none",
          "runbooks/legacy-backup",
        ],
      });
      for (const c of verified.concepts) {
        expect(c.version).toBe(1);
        expect(c.status).toBe("published");
        expect(c.author).toBe("human:alice");
      }

      const journal = (await verifyDesk.changes.read({ ids: [runJson.report_id] })).concepts[0];
      expect(journal?.body).not.toContain(secretKey);
    } finally {
      await verifyDesk.close();
    }

    // 5. Immediate second run -> exit 0, nothing_to_do
    const secondRes = await runBuiltCli(
      [
        "sleep",
        "run",
        "--db",
        dbPath,
        "--provider",
        "openai-compatible",
        "--base-url",
        mockServer.baseUrl,
        "--model",
        "mock-llm",
        "--json",
      ],
      { LOREDESK_LLM_API_KEY: secretKey },
    );
    expect(secondRes.status, `stderr: ${secondRes.stderr}`).toBe(0);
    const secondJson = JSON.parse(secondRes.stdout) as { status: string };
    expect(secondJson.status).toBe("nothing_to_do");
  });
});
