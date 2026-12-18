import { spawnSync } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startNodeServer } from "@loredesk/server";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertSafeOutboundUrl,
  buildGitHubConceptId,
  loadConfigFromEnv,
  type ReceiverLogger,
  resolveTokenActor,
  startReceiver,
  validateOutboundUrlSyntax,
} from "../../../examples/github-webhook/receiver.js";

const SILENT_LOGGER: ReceiverLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

function signGitHubPayload(secret: string, rawBody: Buffer | string): string {
  const bytes = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, "utf8");
  return `sha256=${createHmac("sha256", secret).update(bytes).digest("hex")}`;
}

async function startRedirectServer(): Promise<{ url: string; close(): Promise<void> }> {
  const server = createServer((_req: IncomingMessage, res: ServerResponse) => {
    res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data/" });
    res.end();
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.once("listening", () => {
      server.off("error", rejectListen);
      resolveListen();
    });
    server.listen(0, "127.0.0.1");
  });

  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: async () => {
      await new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => {
          if (err) rejectClose(err);
          else resolveClose();
        });
      });
    },
  };
}

describe("examples/github-webhook", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function setupHarness(options?: {
    allowedRepos?: string[];
    pushBranches?: string[];
    maxBodyBytes?: number;
    loredeskUrlOverride?: string;
    createIssueTasks?: boolean;
    taskAssignee?: string;
  }) {
    const dir = await mkdtemp(join(tmpdir(), "loredesk-github-webhook-e2e-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const dbPath = join(dir, "lore.db");
    const statePath = join(dir, "github-state.json");
    const webhookSecret = "ghwh_e2e_test_signing_secret_0123456789";

    const deskServer = await startNodeServer({
      dbPath,
      host: "127.0.0.1",
      port: 0,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => deskServer.close());

    const receiver = await startReceiver(
      {
        loredeskUrl: options?.loredeskUrlOverride ?? deskServer.url,
        loredeskActor: "agent:github",
        githubWebhookSecret: webhookSecret,
        host: "127.0.0.1",
        port: 0,
        statePath,
        allowPrivate: true,
        ...(options?.allowedRepos !== undefined ? { allowedRepos: options.allowedRepos } : {}),
        ...(options?.pushBranches !== undefined ? { pushBranches: options.pushBranches } : {}),
        ...(options?.maxBodyBytes !== undefined ? { maxBodyBytes: options.maxBodyBytes } : {}),
        ...(options?.createIssueTasks !== undefined
          ? { createIssueTasks: options.createIssueTasks }
          : {}),
        ...(options?.taskAssignee !== undefined ? { taskAssignee: options.taskAssignee } : {}),
      },
      { logger: SILENT_LOGGER },
    );
    cleanups.push(() => receiver.close());

    const sendWebhook = async (opts: {
      event?: string;
      delivery?: string;
      body: unknown;
      rawBody?: Buffer | string;
      signature?: string | null;
      contentType?: string | null;
      extraHeaders?: Record<string, string>;
    }) => {
      const raw =
        opts.rawBody !== undefined
          ? Buffer.isBuffer(opts.rawBody)
            ? opts.rawBody
            : Buffer.from(opts.rawBody, "utf8")
          : Buffer.from(JSON.stringify(opts.body), "utf8");
      const headers: Record<string, string> = { ...(opts.extraHeaders ?? {}) };
      if (opts.contentType !== null) {
        headers["Content-Type"] = opts.contentType ?? "application/json";
      }
      if (opts.event !== undefined) {
        headers["X-GitHub-Event"] = opts.event;
      }
      if (opts.delivery !== undefined) {
        headers["X-GitHub-Delivery"] = opts.delivery;
      }
      if (opts.signature !== null) {
        headers["X-Hub-Signature-256"] = opts.signature ?? signGitHubPayload(webhookSecret, raw);
      }
      return fetch(`${receiver.url}/github/webhook`, {
        method: "POST",
        headers,
        body: new Uint8Array(raw),
      });
    };

    const getConcept = async (id: string) => {
      const res = await fetch(`${deskServer.url}/api/v1/concepts/${id}`, {
        headers: { "X-Loredesk-Actor": "agent:github" },
      });
      return {
        status: res.status,
        body: res.ok
          ? ((await res.json()) as {
              id: string;
              type: string;
              title?: string;
              body: string;
              version: number;
              resource?: string;
              tags: string[];
              extra: Record<string, unknown>;
              task?: { state: string; result?: string; assignee?: string };
            })
          : null,
      };
    };

    return { deskServer, receiver, statePath, webhookSecret, sendWebhook, getConcept };
  }

  it("handles ping, issues lifecycle, pull_request merge closing linked tasks, and push events", async () => {
    const { deskServer, statePath, sendWebhook, getConcept } = await setupHarness();

    // 1. ping -> 200 pong, no desk write.
    const pingDelivery = randomUUID();
    const pingRes = await sendWebhook({
      event: "ping",
      delivery: pingDelivery,
      body: { zen: "Keep it logically awesome.", hook_id: 12345 },
    });
    expect(pingRes.status).toBe(200);
    expect(await pingRes.json()).toEqual({ ok: true, status: "pong" });

    const listAfterPing = (await (
      await fetch(`${deskServer.url}/api/v1/concepts`, {
        headers: { "X-Loredesk-Actor": "agent:github" },
      })
    ).json()) as { concepts: unknown[] };
    expect(listAfterPing.concepts).toHaveLength(0);

    // 2. issues opened -> creates concept github/acme/checkout-api/issues/42 (with UTF-8 bytes).
    const issueDelivery1 = randomUUID();
    const issueOpenPayload = {
      action: "opened",
      repository: {
        full_name: "Acme/Checkout.API",
        default_branch: "main",
      },
      issue: {
        number: 42,
        title: "Fix webhook retry bug 🚀 <script>alert(1)</script>",
        body: "Retries fail on HTTP 429.\n\nDetails: <b>urgent</b>",
        state: "open",
        html_url: "https://github.com/Acme/Checkout.API/issues/42",
        user: { login: "octocat" },
        labels: [{ name: "bug" }, { name: "priority:high" }],
      },
    };
    // Pretty-printed raw bytes verify HMAC is checked over exact wire bytes.
    const issueOpenRaw = Buffer.from(`${JSON.stringify(issueOpenPayload, null, 2)}\n`, "utf8");
    const openRes = await sendWebhook({
      event: "issues",
      delivery: issueDelivery1,
      body: issueOpenPayload,
      rawBody: issueOpenRaw,
    });
    expect(openRes.status).toBe(200);
    const openJson = (await openRes.json()) as { concept_id: string; version: number };
    expect(openJson.concept_id).toBe("github/acme/checkout-api/issues/42");
    expect(openJson.version).toBe(1);

    const issueV1 = await getConcept("github/acme/checkout-api/issues/42");
    expect(issueV1.status).toBe(200);
    expect(issueV1.body?.type).toBe("github-issue");
    expect(issueV1.body?.version).toBe(1);
    expect(issueV1.body?.resource).toBe("https://github.com/Acme/Checkout.API/issues/42");
    expect(issueV1.body?.title).toContain("#42:");
    expect(issueV1.body?.title).not.toContain("<script>");
    expect(issueV1.body?.body).toContain("`open`");
    expect(issueV1.body?.body).toContain("`bug`");
    expect(issueV1.body?.body).toContain("&lt;b&gt;urgent&lt;/b&gt;");
    expect(issueV1.body?.extra.github_state).toBe("open");

    // 3. Duplicate X-GitHub-Delivery -> 200 duplicate, no version bump.
    const dupIssueRes = await sendWebhook({
      event: "issues",
      delivery: issueDelivery1,
      body: issueOpenPayload,
      rawBody: issueOpenRaw,
    });
    expect(dupIssueRes.status).toBe(200);
    expect(await dupIssueRes.json()).toEqual({ ok: true, status: "duplicate" });
    const issueStillV1 = await getConcept("github/acme/checkout-api/issues/42");
    expect(issueStillV1.body?.version).toBe(1);

    // 4. issues edited -> updates concept, version increments to 2.
    const editRes = await sendWebhook({
      event: "issues",
      delivery: randomUUID(),
      body: {
        ...issueOpenPayload,
        action: "edited",
        issue: {
          ...issueOpenPayload.issue,
          title: "Fix webhook retry bug on 429",
          body: "Updated reproduction steps.",
        },
      },
    });
    expect(editRes.status).toBe(200);
    const issueV2 = await getConcept("github/acme/checkout-api/issues/42");
    expect(issueV2.body?.version).toBe(2);
    expect(issueV2.body?.title).toBe("#42: Fix webhook retry bug on 429");
    expect(issueV2.body?.body).toContain("Updated reproduction steps.");

    // 5. issues closed -> updates concept to closed (version 3).
    const closeIssueRes = await sendWebhook({
      event: "issues",
      delivery: randomUUID(),
      body: {
        ...issueOpenPayload,
        action: "closed",
        issue: {
          ...issueOpenPayload.issue,
          state: "closed",
        },
      },
    });
    expect(closeIssueRes.status).toBe(200);
    const issueV3 = await getConcept("github/acme/checkout-api/issues/42");
    expect(issueV3.body?.version).toBe(3);
    expect(issueV3.body?.body).toContain("`closed`");
    expect(issueV3.body?.extra.github_state).toBe("closed");

    // 6. issues closed when concept didn't exist yet -> creates it directly as closed.
    const closeMissingRes = await sendWebhook({
      event: "issues",
      delivery: randomUUID(),
      body: {
        action: "closed",
        repository: { full_name: "acme/checkout-api", default_branch: "main" },
        issue: {
          number: 99,
          title: "Already closed issue",
          body: null,
          state: "closed",
          html_url: "https://github.com/acme/checkout-api/issues/99",
          user: { login: "alice" },
          labels: [],
        },
      },
    });
    expect(closeMissingRes.status).toBe(200);
    const issue99 = await getConcept("github/acme/checkout-api/issues/99");
    expect(issue99.status).toBe(200);
    expect(issue99.body?.extra.github_state).toBe("closed");

    // 7. Pull request flow + linked task completion on merge.
    const prUrl = "https://github.com/acme/checkout-api/pull/7";
    const mergeSha = "abcdef1234567890abcdef1234567890abcdef12";

    // Create three Loredesk tasks:
    // - taskByMention: open, unassigned, mentioned in PR body
    // - taskByRef: open, unassigned, linked only via task.refs URL
    // - taskHeldByOther: claimed by agent:coder -> should be skipped gracefully
    // - taskUnmerged: linked to PR #8 (closed without merge) -> should remain open
    const taskByMention = await deskServer.desk.tasks.taskCreate("agent:coder", {
      title: "Implement webhook retry backoff",
      body: "Add exponential backoff for HTTP 429.",
    });
    const taskByRef = await deskServer.desk.tasks.taskCreate("agent:coder", {
      title: "Document retry header handling",
      body: "Linked via refs only.",
      refs: [{ type: "pr", url: prUrl, name: "#7" }],
    });
    const taskHeldByOther = await deskServer.desk.tasks.taskCreate("agent:coder", {
      title: "Owned by another agent",
      body: "Already leased by agent:coder.",
    });
    await deskServer.desk.tasks.taskClaim("agent:coder", { id: taskHeldByOther.id });

    const taskUnmerged = await deskServer.desk.tasks.taskCreate("agent:coder", {
      title: "Experimental draft feature",
      body: "Linked to closed unmerged PR.",
    });

    // PR #7 opened -> creates concept github/acme/checkout-api/pulls/7; tasks remain open.
    const prOpenRes = await sendWebhook({
      event: "pull_request",
      delivery: randomUUID(),
      body: {
        action: "opened",
        repository: { full_name: "acme/checkout-api", default_branch: "main" },
        pull_request: {
          number: 7,
          title: "Add 429 retry backoff",
          body: `Closes ${taskByMention.id} and references ${taskHeldByOther.id}.`,
          state: "open",
          merged: false,
          html_url: prUrl,
          user: { login: "coder" },
          head: { ref: "feat/retry", sha: "1111111111111111111111111111111111111111" },
          base: { ref: "main" },
          labels: [{ name: "enhancement" }],
        },
      },
    });
    expect(prOpenRes.status).toBe(200);
    const prV1 = await getConcept("github/acme/checkout-api/pulls/7");
    expect(prV1.status).toBe(200);
    expect(prV1.body?.type).toBe("github-pull-request");
    expect(prV1.body?.version).toBe(1);
    expect(prV1.body?.extra.github_state).toBe("open");

    expect((await getConcept(taskByMention.id)).body?.task?.state).toBe("open");
    expect((await getConcept(taskByRef.id)).body?.task?.state).toBe("open");

    // PR #7 closed with merged=true -> PR concept updated to merged; taskByMention & taskByRef become done;
    // taskHeldByOther is skipped gracefully.
    const prMergeRes = await sendWebhook({
      event: "pull_request",
      delivery: randomUUID(),
      body: {
        action: "closed",
        repository: { full_name: "acme/checkout-api", default_branch: "main" },
        pull_request: {
          number: 7,
          title: "Add 429 retry backoff",
          body: `Closes ${taskByMention.id} and references ${taskHeldByOther.id} and tasks/t-zzzzzz.`,
          state: "closed",
          merged: true,
          merge_commit_sha: mergeSha,
          merged_by: { login: "maintainer" },
          html_url: prUrl,
          user: { login: "coder" },
          head: { ref: "feat/retry", sha: "1111111111111111111111111111111111111111" },
          base: { ref: "main" },
          labels: [{ name: "enhancement" }],
        },
      },
    });
    expect(prMergeRes.status).toBe(200);
    const prMergeJson = (await prMergeRes.json()) as {
      concept_id: string;
      completed_tasks: string[];
    };
    expect(prMergeJson.concept_id).toBe("github/acme/checkout-api/pulls/7");
    expect(prMergeJson.completed_tasks).toEqual(
      expect.arrayContaining([taskByMention.id, taskByRef.id]),
    );
    expect(prMergeJson.completed_tasks).not.toContain(taskHeldByOther.id);

    const prV2 = await getConcept("github/acme/checkout-api/pulls/7");
    expect(prV2.body?.version).toBe(2);
    expect(prV2.body?.extra.github_state).toBe("merged");
    expect(prV2.body?.extra.github_merge_sha).toBe(mergeSha);
    expect(prV2.body?.body).toContain(mergeSha);

    const doneMention = await getConcept(taskByMention.id);
    expect(doneMention.body?.task?.state).toBe("done");
    expect(doneMention.body?.task?.result).toBe(`Merged in ${prUrl} (${mergeSha})`);

    const doneRef = await getConcept(taskByRef.id);
    expect(doneRef.body?.task?.state).toBe("done");
    expect(doneRef.body?.task?.result).toBe(`Merged in ${prUrl} (${mergeSha})`);

    const stillClaimed = await getConcept(taskHeldByOther.id);
    expect(stillClaimed.body?.task?.state).toBe("claimed");

    // PR #8 closed unmerged -> PR concept updated to closed, linked task stays open.
    const prUnmergedRes = await sendWebhook({
      event: "pull_request",
      delivery: randomUUID(),
      body: {
        action: "closed",
        repository: { full_name: "acme/checkout-api", default_branch: "main" },
        pull_request: {
          number: 8,
          title: "Abandoned experiment",
          body: `Related to ${taskUnmerged.id}`,
          state: "closed",
          merged: false,
          html_url: "https://github.com/acme/checkout-api/pull/8",
          user: { login: "coder" },
          head: { ref: "exp/foo" },
          base: { ref: "main" },
          labels: [],
        },
      },
    });
    expect(prUnmergedRes.status).toBe(200);
    const pr8 = await getConcept("github/acme/checkout-api/pulls/8");
    expect(pr8.status).toBe(200);
    expect(pr8.body?.extra.github_state).toBe("closed");
    expect((await getConcept(taskUnmerged.id)).body?.task?.state).toBe("open");

    // 8. push to default branch -> creates concept github/acme/checkout-api/pushes/<sha12>.
    const pushSha = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b";
    const pushRes = await sendWebhook({
      event: "push",
      delivery: randomUUID(),
      body: {
        ref: "refs/heads/main",
        after: pushSha,
        deleted: false,
        compare: "https://github.com/acme/checkout-api/compare/0000000...9f86d08",
        pusher: { name: "octocat" },
        repository: { full_name: "acme/checkout-api", default_branch: "main" },
        commits: [
          {
            id: pushSha,
            message: "feat(api): add idempotency key\n\nDetailed body line",
            author: { username: "octocat" },
          },
        ],
      },
    });
    expect(pushRes.status).toBe(200);
    const pushConcept = await getConcept("github/acme/checkout-api/pushes/9f86d081884c");
    expect(pushConcept.status).toBe(200);
    expect(pushConcept.body?.type).toBe("github-push");
    expect(pushConcept.body?.resource).toBe(
      "https://github.com/acme/checkout-api/compare/0000000...9f86d08",
    );
    expect(pushConcept.body?.body).toContain("feat(api): add idempotency key");
    expect(pushConcept.body?.body).toContain("`octocat`");

    // 9. push to non-default branch, tag push, and deleted branch -> ignored.
    const otherBranchSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const otherBranchRes = await sendWebhook({
      event: "push",
      delivery: randomUUID(),
      body: {
        ref: "refs/heads/feature/wip",
        after: otherBranchSha,
        deleted: false,
        repository: { full_name: "acme/checkout-api", default_branch: "main" },
        commits: [],
      },
    });
    expect(otherBranchRes.status).toBe(200);
    expect(await otherBranchRes.json()).toEqual({ ok: true, status: "ignored" });
    expect((await getConcept("github/acme/checkout-api/pushes/aaaaaaaaaaaa")).status).toBe(404);

    const tagPushRes = await sendWebhook({
      event: "push",
      delivery: randomUUID(),
      body: {
        ref: "refs/tags/v1.0.0",
        after: otherBranchSha,
        deleted: false,
        repository: { full_name: "acme/checkout-api", default_branch: "main" },
        commits: [],
      },
    });
    expect(tagPushRes.status).toBe(200);
    expect(await tagPushRes.json()).toEqual({ ok: true, status: "ignored" });

    const deletedBranchRes = await sendWebhook({
      event: "push",
      delivery: randomUUID(),
      body: {
        ref: "refs/heads/main",
        after: "0000000000000000000000000000000000000000",
        deleted: true,
        repository: { full_name: "acme/checkout-api", default_branch: "main" },
        commits: [],
      },
    });
    expect(deletedBranchRes.status).toBe(200);
    expect(await deletedBranchRes.json()).toEqual({ ok: true, status: "ignored" });

    // 10. Unknown event -> ignored.
    const unknownEventRes = await sendWebhook({
      event: "star",
      delivery: randomUUID(),
      body: {
        action: "created",
        repository: { full_name: "acme/checkout-api", default_branch: "main" },
      },
    });
    expect(unknownEventRes.status).toBe(200);
    expect(await unknownEventRes.json()).toEqual({ ok: true, status: "ignored" });

    // Verify deliveries were persisted atomically in the state file.
    const state = JSON.parse(await readFile(statePath, "utf8")) as {
      processedDeliveries: string[];
    };
    expect(state.processedDeliveries).toContain(pingDelivery);
    expect(state.processedDeliveries).toContain(issueDelivery1);

    // Concept ID normalization handles reserved OKF segments ("index", "log") safely.
    expect(buildGitHubConceptId("index", "log", "issues", "1")).toBe(
      "github/gh-index/gh-log/issues/1",
    );
  });

  it("supports GITHUB_PUSH_BRANCHES override and optional issue task creation with GITHUB_TASK_ASSIGNEE", async () => {
    const { sendWebhook, getConcept } = await setupHarness({
      pushBranches: ["release/v1"],
      createIssueTasks: true,
      taskAssignee: "agent:triage",
    });

    // Push to release/v1 is processed; push to main is ignored.
    const releaseSha = "1234567890abcdef1234567890abcdef12345678";
    const releasePush = await sendWebhook({
      event: "push",
      delivery: randomUUID(),
      body: {
        ref: "refs/heads/release/v1",
        after: releaseSha,
        deleted: false,
        pusher: { name: "release-bot" },
        repository: { full_name: "acme/api", default_branch: "main" },
        commits: [{ id: releaseSha, message: "chore: cut v1.0.1", author: { name: "Bot" } }],
      },
    });
    expect(releasePush.status).toBe(200);
    expect((await getConcept("github/acme/api/pushes/1234567890ab")).status).toBe(200);

    const mainPush = await sendWebhook({
      event: "push",
      delivery: randomUUID(),
      body: {
        ref: "refs/heads/main",
        after: "fedcba0987654321fedcba0987654321fedcba09",
        deleted: false,
        repository: { full_name: "acme/api", default_branch: "main" },
        commits: [],
      },
    });
    expect(mainPush.status).toBe(200);
    expect(await mainPush.json()).toEqual({ ok: true, status: "ignored" });

    // Optional issue task creation assigns to GITHUB_TASK_ASSIGNEE.
    const issueRes = await sendWebhook({
      event: "issues",
      delivery: randomUUID(),
      body: {
        action: "opened",
        repository: { full_name: "acme/api", default_branch: "main" },
        issue: {
          number: 101,
          title: "Investigate timeout",
          body: "Happens under load.",
          state: "open",
          html_url: "https://github.com/acme/api/issues/101",
          user: { login: "alice" },
          labels: [],
        },
      },
    });
    expect(issueRes.status).toBe(200);
    const issueJson = (await issueRes.json()) as { concept_id: string; task_id?: string };
    expect(issueJson.concept_id).toBe("github/acme/api/issues/101");
    expect(issueJson.task_id).toMatch(/^tasks\/t-[a-z2-7]{6}$/);
    const createdTask = await getConcept(issueJson.task_id as string);
    expect(createdTask.status).toBe(200);
    expect(createdTask.body?.task?.assignee).toBe("agent:triage");
  });

  it("deduplicates optional issue task creation across redeliveries and state file loss", async () => {
    const { deskServer, receiver, statePath, webhookSecret, sendWebhook, getConcept } =
      await setupHarness({
        createIssueTasks: true,
        taskAssignee: "agent:triage",
      });

    const listAllTasks = async () => {
      const res = await fetch(`${deskServer.url}/api/v1/tasks?limit=500`, {
        headers: { "X-Loredesk-Actor": "agent:github" },
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as { tasks: { id: string; state: string }[] }).tasks;
    };

    const issuePayload = {
      action: "opened",
      repository: { full_name: "Acme/API", default_branch: "main" },
      issue: {
        number: 101,
        title: "Investigate timeout",
        body: "Happens under load.",
        state: "open",
        html_url: "https://github.com/Acme/API/issues/101",
        user: { login: "alice" },
        labels: [],
      },
    };

    // 1. First issues.opened creates the concept and one task, and persists the issueTasks mapping.
    const firstRes = await sendWebhook({
      event: "issues",
      delivery: randomUUID(),
      body: issuePayload,
    });
    expect(firstRes.status).toBe(200);
    const firstJson = (await firstRes.json()) as {
      concept_id: string;
      version: number;
      task_id?: string;
    };
    expect(firstJson.concept_id).toBe("github/acme/api/issues/101");
    expect(firstJson.version).toBe(1);
    expect(firstJson.task_id).toMatch(/^tasks\/t-[a-z2-7]{6}$/);
    const taskId = firstJson.task_id as string;

    const stateAfterFirst = JSON.parse(await readFile(statePath, "utf8")) as {
      issueTasks?: Record<string, string>;
    };
    expect(stateAfterFirst.issueTasks?.["acme/api#101"]).toBe(taskId);
    expect(await listAllTasks()).toHaveLength(1);

    // 2. Redelivery with a DIFFERENT X-GitHub-Delivery hits issueTasks mapping -> no duplicate task,
    //    and unchanged concept upsert does not bump the concept version.
    const secondRes = await sendWebhook({
      event: "issues",
      delivery: randomUUID(),
      body: issuePayload,
    });
    expect(secondRes.status).toBe(200);
    const secondJson = (await secondRes.json()) as { version: number; task_id?: string };
    expect(secondJson.version).toBe(1);
    expect(secondJson.task_id).toBe(taskId);
    expect((await getConcept("github/acme/api/issues/101")).body?.version).toBe(1);
    expect(await listAllTasks()).toHaveLength(1);

    // 3. Delete the state file and restart the receiver -> desk lookup finds the existing task,
    //    repopulates issueTasks, and does NOT create a duplicate task.
    await receiver.close();
    await rm(statePath, { force: true });

    const restarted = await startReceiver(
      {
        loredeskUrl: deskServer.url,
        loredeskActor: "agent:github",
        githubWebhookSecret: webhookSecret,
        host: "127.0.0.1",
        port: 0,
        statePath,
        allowPrivate: true,
        createIssueTasks: true,
        taskAssignee: "agent:triage",
      },
      { logger: SILENT_LOGGER },
    );
    cleanups.push(() => restarted.close());

    const sendTo = async (url: string, body: unknown) => {
      const raw = Buffer.from(JSON.stringify(body), "utf8");
      return fetch(`${url}/github/webhook`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-GitHub-Event": "issues",
          "X-GitHub-Delivery": randomUUID(),
          "X-Hub-Signature-256": signGitHubPayload(webhookSecret, raw),
        },
        body: new Uint8Array(raw),
      });
    };

    const thirdRes = await sendTo(restarted.url, issuePayload);
    expect(thirdRes.status).toBe(200);
    const thirdJson = (await thirdRes.json()) as { version: number; task_id?: string };
    expect(thirdJson.version).toBe(1);
    expect(thirdJson.task_id).toBe(taskId);
    expect(await listAllTasks()).toHaveLength(1);

    const stateAfterRecovery = JSON.parse(await readFile(statePath, "utf8")) as {
      issueTasks?: Record<string, string>;
    };
    expect(stateAfterRecovery.issueTasks?.["acme/api#101"]).toBe(taskId);

    // 4. Complete the task (`done`), wipe the state file again, and restart -> still finds the
    //    existing done task on the desk and does not duplicate.
    await deskServer.desk.tasks.taskClaim("agent:triage", { id: taskId });
    await deskServer.desk.tasks.taskUpdate("agent:triage", {
      id: taskId,
      state: "done",
      result: "Triaged and resolved",
    });

    await restarted.close();
    await rm(statePath, { force: true });

    const restarted2 = await startReceiver(
      {
        loredeskUrl: deskServer.url,
        loredeskActor: "agent:github",
        githubWebhookSecret: webhookSecret,
        host: "127.0.0.1",
        port: 0,
        statePath,
        allowPrivate: true,
        createIssueTasks: true,
        taskAssignee: "agent:triage",
      },
      { logger: SILENT_LOGGER },
    );
    cleanups.push(() => restarted2.close());

    const fourthRes = await sendTo(restarted2.url, issuePayload);
    expect(fourthRes.status).toBe(200);
    const fourthJson = (await fourthRes.json()) as { task_id?: string };
    expect(fourthJson.task_id).toBe(taskId);
    expect(await listAllTasks()).toHaveLength(1);

    // 5. Manually created task with only task.refs (no concept backlink), already done, is also
    //    discovered via the bounded task.refs scan and prevents duplicate creation.
    const manualIssueUrl = "https://github.com/Acme/API/issues/202";
    const manualTask = await deskServer.desk.tasks.taskCreate("agent:coder", {
      title: "Manual issue task",
      body: "Created outside webhook receiver.",
      refs: [{ type: "issue", url: manualIssueUrl, name: "#202" }],
    });
    await deskServer.desk.tasks.taskClaim("agent:coder", { id: manualTask.id });
    await deskServer.desk.tasks.taskUpdate("agent:coder", {
      id: manualTask.id,
      state: "done",
      result: "Already handled",
    });

    const manualIssueRes = await sendTo(restarted2.url, {
      action: "opened",
      repository: { full_name: "Acme/API", default_branch: "main" },
      issue: {
        number: 202,
        title: "Already tracked manually",
        body: "Should not create a second task.",
        state: "open",
        html_url: manualIssueUrl,
        user: { login: "bob" },
        labels: [],
      },
    });
    expect(manualIssueRes.status).toBe(200);
    const manualIssueJson = (await manualIssueRes.json()) as { task_id?: string };
    expect(manualIssueJson.task_id).toBe(manualTask.id);
    expect(await listAllTasks()).toHaveLength(2);
    const stateAfterManual = JSON.parse(await readFile(statePath, "utf8")) as {
      issueTasks?: Record<string, string>;
    };
    expect(stateAfterManual.issueTasks?.["acme/api#202"]).toBe(manualTask.id);

    // 6. Concurrent issues.opened deliveries with different delivery IDs create only one task.
    const concurrentPayload = {
      action: "opened",
      repository: { full_name: "Acme/API", default_branch: "main" },
      issue: {
        number: 303,
        title: "Concurrent delivery race",
        body: "Two deliveries arrive together.",
        state: "open",
        html_url: "https://github.com/Acme/API/issues/303",
        user: { login: "carol" },
        labels: [],
      },
    };
    const [raceA, raceB] = await Promise.all([
      sendTo(restarted2.url, concurrentPayload),
      sendTo(restarted2.url, concurrentPayload),
    ]);
    expect(raceA.status).toBe(200);
    expect(raceB.status).toBe(200);
    const raceAJson = (await raceA.json()) as { task_id?: string };
    const raceBJson = (await raceB.json()) as { task_id?: string };
    expect(raceAJson.task_id).toMatch(/^tasks\/t-[a-z2-7]{6}$/);
    expect(raceBJson.task_id).toBe(raceAJson.task_id);
    expect(await listAllTasks()).toHaveLength(3);
  });

  it("completes merged-PR tasks claimed by the receiver actor itself without open-task scan starvation", async () => {
    const { deskServer, sendWebhook, getConcept } = await setupHarness();

    const prUrl = "https://github.com/acme/api/pull/77";
    const mergeSha = "1234567890abcdef1234567890abcdef12345678";

    // Create 50 unrelated open tasks (matching MAX_REF_SCAN_TASKS) so an unfair scan order would
    // starve claimed tasks.
    for (let i = 0; i < 50; i++) {
      await deskServer.desk.tasks.taskCreate("agent:coder", {
        title: `Backlog task ${i}`,
        body: "Unrelated open task.",
      });
    }

    // Task claimed by the receiver actor itself (`agent:github`), linked ONLY via task.refs.
    const selfClaimedRefTask = await deskServer.desk.tasks.taskCreate("agent:coder", {
      title: "Self-claimed task linked via refs",
      body: "Claimed by agent:github.",
      refs: [{ type: "pr", url: prUrl, name: "#77" }],
    });
    await deskServer.desk.tasks.taskClaim("agent:github", { id: selfClaimedRefTask.id });

    // Task claimed by the receiver actor itself (`agent:github`), linked via PR body mention.
    const selfClaimedMentionTask = await deskServer.desk.tasks.taskCreate("agent:coder", {
      title: "Self-claimed task linked via mention",
      body: "Also claimed by agent:github.",
    });
    await deskServer.desk.tasks.taskClaim("agent:github", { id: selfClaimedMentionTask.id });

    const mergeRes = await sendWebhook({
      event: "pull_request",
      delivery: randomUUID(),
      body: {
        action: "closed",
        repository: { full_name: "acme/api", default_branch: "main" },
        pull_request: {
          number: 77,
          title: "Close self-claimed tasks",
          body: `Closes ${selfClaimedMentionTask.id}`,
          state: "closed",
          merged: true,
          merge_commit_sha: mergeSha,
          html_url: prUrl,
          user: { login: "coder" },
          head: { ref: "feat/self-claim" },
          base: { ref: "main" },
          labels: [],
        },
      },
    });
    expect(mergeRes.status).toBe(200);
    const mergeJson = (await mergeRes.json()) as { completed_tasks: string[] };
    expect(mergeJson.completed_tasks).toEqual(
      expect.arrayContaining([selfClaimedMentionTask.id, selfClaimedRefTask.id]),
    );

    const doneRef = await getConcept(selfClaimedRefTask.id);
    expect(doneRef.body?.task?.state).toBe("done");
    expect(doneRef.body?.task?.result).toBe(`Merged in ${prUrl} (${mergeSha})`);

    const doneMention = await getConcept(selfClaimedMentionTask.id);
    expect(doneMention.body?.task?.state).toBe("done");
    expect(doneMention.body?.task?.result).toBe(`Merged in ${prUrl} (${mergeSha})`);
  });

  it("enforces signatures, content-type, headers, HTTP methods, body limits, and repo allowlist", async () => {
    const { receiver, webhookSecret, sendWebhook, getConcept } = await setupHarness({
      allowedRepos: ["Acme/Allowed-Repo"],
      maxBodyBytes: 4096,
    });

    // Health and routing checks.
    const healthRes = await fetch(`${receiver.url}/healthz`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({ ok: true });

    const wrongHealthMethod = await fetch(`${receiver.url}/healthz`, { method: "POST" });
    expect(wrongHealthMethod.status).toBe(405);
    expect(wrongHealthMethod.headers.get("allow")).toBe("GET");

    const notFoundRes = await fetch(`${receiver.url}/other`);
    expect(notFoundRes.status).toBe(404);

    const wrongMethodRes = await fetch(`${receiver.url}/github/webhook`, { method: "GET" });
    expect(wrongMethodRes.status).toBe(405);
    expect(wrongMethodRes.headers.get("allow")).toBe("POST");

    // Wrong Content-Type -> 415.
    const wrongCtRes = await sendWebhook({
      event: "ping",
      delivery: randomUUID(),
      body: { zen: "hi" },
      contentType: "application/x-www-form-urlencoded",
    });
    expect(wrongCtRes.status).toBe(415);

    const missingCtRes = await sendWebhook({
      event: "ping",
      delivery: randomUUID(),
      body: { zen: "hi" },
      contentType: null,
    });
    expect(missingCtRes.status).toBe(415);

    // Missing signature (and SHA-1 X-Hub-Signature alone) -> 401.
    const pingRaw = Buffer.from(JSON.stringify({ zen: "hi" }), "utf8");
    const sha1Header = `sha1=${createHmac("sha1", webhookSecret).update(pingRaw).digest("hex")}`;
    const missingSigRes = await sendWebhook({
      event: "ping",
      delivery: randomUUID(),
      body: { zen: "hi" },
      rawBody: pingRaw,
      signature: null,
      extraHeaders: { "X-Hub-Signature": sha1Header },
    });
    expect(missingSigRes.status).toBe(401);

    // Invalid signature -> 401.
    const badSigRes = await sendWebhook({
      event: "ping",
      delivery: randomUUID(),
      body: { zen: "hi" },
      signature: "sha256=0000000000000000000000000000000000000000000000000000000000000000",
    });
    expect(badSigRes.status).toBe(401);

    // Tampered body -> 401.
    const origBody = JSON.stringify({ zen: "original" });
    const sigForOrig = signGitHubPayload(webhookSecret, origBody);
    const tamperedRes = await sendWebhook({
      event: "ping",
      delivery: randomUUID(),
      body: { zen: "tampered" },
      signature: sigForOrig,
    });
    expect(tamperedRes.status).toBe(401);

    // Missing X-GitHub-Delivery / X-GitHub-Event -> 400.
    const missingDeliveryRes = await sendWebhook({
      event: "ping",
      body: { zen: "hi" },
    });
    expect(missingDeliveryRes.status).toBe(400);

    const invalidDeliveryRes = await sendWebhook({
      event: "ping",
      delivery: "../bad/delivery",
      body: { zen: "hi" },
    });
    expect(invalidDeliveryRes.status).toBe(400);

    const missingEventRes = await sendWebhook({
      delivery: randomUUID(),
      body: { zen: "hi" },
    });
    expect(missingEventRes.status).toBe(400);

    // Invalid JSON / non-object JSON -> 400 (after valid signature).
    const badJsonRes = await sendWebhook({
      event: "ping",
      delivery: randomUUID(),
      body: null,
      rawBody: "{not valid json",
    });
    expect(badJsonRes.status).toBe(400);

    const arrayJsonRes = await sendWebhook({
      event: "ping",
      delivery: randomUUID(),
      body: [1, 2, 3],
    });
    expect(arrayJsonRes.status).toBe(400);

    // Oversize body (> maxBodyBytes) -> 413 with Connection: close.
    const bigRaw = JSON.stringify({ pad: "x".repeat(5000) });
    const bigRes = await sendWebhook({
      event: "ping",
      delivery: randomUUID(),
      body: {},
      rawBody: bigRaw,
    });
    expect(bigRes.status).toBe(413);
    expect(bigRes.headers.get("connection")?.toLowerCase()).toBe("close");

    // Repo allowlist: denied repo ignored; allowed repo (case-insensitive) processed.
    const deniedDelivery = randomUUID();
    const deniedRes = await sendWebhook({
      event: "issues",
      delivery: deniedDelivery,
      body: {
        action: "opened",
        repository: { full_name: "other/secret-repo", default_branch: "main" },
        issue: {
          number: 1,
          title: "Should be ignored",
          body: "",
          state: "open",
          html_url: "https://github.com/other/secret-repo/issues/1",
          user: { login: "eve" },
          labels: [],
        },
      },
    });
    expect(deniedRes.status).toBe(200);
    expect(await deniedRes.json()).toEqual({ ok: true, status: "ignored" });
    expect((await getConcept("github/other/secret-repo/issues/1")).status).toBe(404);

    // Replaying the denied delivery hits duplicate cache.
    const deniedReplay = await sendWebhook({
      event: "issues",
      delivery: deniedDelivery,
      body: {
        action: "opened",
        repository: { full_name: "other/secret-repo", default_branch: "main" },
        issue: {
          number: 1,
          title: "Should be ignored",
          body: "",
          state: "open",
          html_url: "https://github.com/other/secret-repo/issues/1",
          user: { login: "eve" },
          labels: [],
        },
      },
    });
    expect(deniedReplay.status).toBe(200);
    expect(await deniedReplay.json()).toEqual({ ok: true, status: "duplicate" });

    const allowedRes = await sendWebhook({
      event: "issues",
      delivery: randomUUID(),
      body: {
        action: "opened",
        repository: { full_name: "acme/allowed-repo", default_branch: "main" },
        issue: {
          number: 3,
          title: "Allowed issue",
          body: "Syncs cleanly",
          state: "open",
          html_url: "https://github.com/acme/allowed-repo/issues/3",
          user: { login: "alice" },
          labels: [],
        },
      },
    });
    expect(allowedRes.status).toBe(200);
    expect((await getConcept("github/acme/allowed-repo/issues/3")).status).toBe(200);
  });

  it("enforces SSRF protection, rejects redirects from Loredesk, and validates token actors", async () => {
    // 1. Loopback LOREDESK_URL blocked without allowPrivate.
    expect(() =>
      validateOutboundUrlSyntax("http://127.0.0.1:4747", {
        allowPrivate: false,
        requireHttps: false,
        label: "LOREDESK_URL",
      }),
    ).toThrow(/loopback/i);

    expect(() =>
      validateOutboundUrlSyntax("http://localhost:4747", {
        allowPrivate: false,
        requireHttps: false,
        label: "LOREDESK_URL",
      }),
    ).toThrow(/localhost/i);

    // Cloud metadata / link-local blocked even when allowPrivate=true.
    await expect(
      assertSafeOutboundUrl("https://metadata.example.test/api", {
        allowPrivate: true,
        requireHttps: false,
        label: "LOREDESK_URL",
        lookup: async () => [{ address: "169.254.169.254", family: 4 }],
      }),
    ).rejects.toThrow(/link_local/i);

    // 2. Redirect (3xx) from Loredesk is rejected and delivery is NOT recorded as handled.
    const redirectServer = await startRedirectServer();
    cleanups.push(() => redirectServer.close());

    const { sendWebhook, statePath } = await setupHarness({
      loredeskUrlOverride: redirectServer.url,
    });
    const failedDelivery = randomUUID();
    const redirectRes = await sendWebhook({
      event: "issues",
      delivery: failedDelivery,
      body: {
        action: "opened",
        repository: { full_name: "acme/api", default_branch: "main" },
        issue: {
          number: 5,
          title: "Trigger redirect",
          body: "",
          state: "open",
          html_url: "https://github.com/acme/api/issues/5",
          user: { login: "alice" },
          labels: [],
        },
      },
    });
    expect(redirectRes.status).toBe(502);
    expect(await redirectRes.json()).toEqual({ error: "upstream_error" });
    // State file was not created because delivery failed (so GitHub can redeliver).
    await expect(readFile(statePath, "utf8")).rejects.toThrow();

    // 3. Token mode resolves actor via GET /api/v1/orient and rejects mismatched LOREDESK_ACTOR.
    const dir = await mkdtemp(join(tmpdir(), "loredesk-gh-token-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const deskServer = await startNodeServer({
      dbPath: join(dir, "lore.db"),
      host: "127.0.0.1",
      port: 0,
      uiDir: false,
      writeDiscovery: false,
    });
    cleanups.push(() => deskServer.close());
    const agent = await deskServer.desk.actors.issueToken("agent:github");
    expect(agent.token).toBeDefined();

    const baseConfig = {
      loredeskUrl: deskServer.url,
      githubWebhookSecret: "ghwh_token_test_secret",
      host: "127.0.0.1",
      port: 0,
      statePath: join(dir, "state.json"),
      allowPrivate: true,
    };

    const resolved = await resolveTokenActor({
      ...baseConfig,
      loredeskToken: agent.token as string,
    });
    expect(resolved.loredeskActor).toBe("agent:github");

    await expect(
      resolveTokenActor({
        ...baseConfig,
        loredeskToken: agent.token as string,
        loredeskActor: "agent:other",
      }),
    ).rejects.toThrow(/does not match/);

    await expect(
      resolveTokenActor({
        ...baseConfig,
        loredeskToken: "ld_invalid_token_value",
      }),
    ).rejects.toThrow(/HTTP 401/);
  });

  it("fails fast on invalid config and exits 1 under node --experimental-strip-types", () => {
    const validBase = {
      GITHUB_WEBHOOK_SECRET: "ghwh_config_test_secret",
      GITHUB_WEBHOOK_ALLOW_PRIVATE: "1",
    };

    // Missing or blank GITHUB_WEBHOOK_SECRET.
    expect(() => loadConfigFromEnv({})).toThrow(/GITHUB_WEBHOOK_SECRET/);
    expect(() => loadConfigFromEnv({ GITHUB_WEBHOOK_SECRET: "   " })).toThrow(
      /GITHUB_WEBHOOK_SECRET/,
    );

    // Loopback default blocked when allowPrivate is not set.
    expect(() => loadConfigFromEnv({ GITHUB_WEBHOOK_SECRET: "ghwh_secret" })).toThrow(/loopback/i);

    // Blank / degenerate GITHUB_ALLOWED_REPOS and GITHUB_PUSH_BRANCHES fail fast.
    for (const value of [",", " , ", ",,,", "\t"]) {
      expect(() => loadConfigFromEnv({ ...validBase, GITHUB_ALLOWED_REPOS: value })).toThrow(
        /Invalid GITHUB_ALLOWED_REPOS/,
      );
      expect(() => loadConfigFromEnv({ ...validBase, GITHUB_PUSH_BRANCHES: value })).toThrow(
        /Invalid GITHUB_PUSH_BRANCHES/,
      );
    }

    // Malformed repo entries and actor formats fail fast.
    expect(() => loadConfigFromEnv({ ...validBase, GITHUB_ALLOWED_REPOS: "not-a-repo" })).toThrow(
      /Invalid GITHUB_ALLOWED_REPOS/,
    );
    expect(() => loadConfigFromEnv({ ...validBase, GITHUB_TASK_ASSIGNEE: "badactor" })).toThrow(
      /Invalid GITHUB_TASK_ASSIGNEE/,
    );
    expect(() => loadConfigFromEnv({ ...validBase, LOREDESK_ACTOR: "badactor" })).toThrow(
      /Invalid LOREDESK_ACTOR/,
    );
    expect(() => loadConfigFromEnv({ ...validBase, GITHUB_WEBHOOK_MAX_BODY_BYTES: "0" })).toThrow(
      /Invalid GITHUB_WEBHOOK_MAX_BODY_BYTES/,
    );

    // Valid config parsing (case-insensitive repos, defaults).
    const parsed = loadConfigFromEnv({
      ...validBase,
      GITHUB_ALLOWED_REPOS: " Acme/One, acme/one , Beta/Two ",
      GITHUB_PUSH_BRANCHES: " main, release/v1 ",
      GITHUB_TASK_ASSIGNEE: "agent:triage",
    });
    expect(parsed.allowedRepos).toEqual(["acme/one", "beta/two"]);
    expect(parsed.pushBranches).toEqual(["main", "release/v1"]);
    expect(parsed.taskAssignee).toBe("agent:triage");
    expect(parsed.loredeskActor).toBe("agent:github");
    expect(parsed.port).toBe(4751);

    // Direct CLI execution via `node --experimental-strip-types` exits 1 on bad config.
    const receiverScript = resolve(
      import.meta.dirname,
      "../../../examples/github-webhook/receiver.ts",
    );
    const missingSecretRun = spawnSync(
      process.execPath,
      ["--experimental-strip-types", receiverScript],
      {
        env: { PATH: process.env.PATH ?? "" },
        encoding: "utf8",
        timeout: 20_000,
      },
    );
    expect(missingSecretRun.status).toBe(1);
    expect(missingSecretRun.stderr).toContain("GITHUB_WEBHOOK_SECRET");

    const badAllowlistRun = spawnSync(
      process.execPath,
      ["--experimental-strip-types", receiverScript],
      {
        env: {
          PATH: process.env.PATH ?? "",
          GITHUB_WEBHOOK_SECRET: "super_secret_should_not_leak",
          GITHUB_WEBHOOK_ALLOW_PRIVATE: "1",
          GITHUB_ALLOWED_REPOS: " , ",
        },
        encoding: "utf8",
        timeout: 20_000,
      },
    );
    expect(badAllowlistRun.status).toBe(1);
    expect(badAllowlistRun.stderr).toContain("Invalid GITHUB_ALLOWED_REPOS");
    expect(badAllowlistRun.stderr).not.toContain("super_secret_should_not_leak");
  });
});
