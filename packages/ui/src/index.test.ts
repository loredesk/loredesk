import { describe, expect, it } from "vitest";
import { buildCompactDiffLines, stripCompactMarkdownPrefix } from "./components/DiffView.js";
import {
  conceptHref,
  packageName,
  parseRoute,
  projectHref,
  resolveMarkdownConceptLink,
  settingsHref,
  tasksHref,
} from "./index.js";
import {
  ApiError,
  createApiClient,
  DEFAULT_RATE_LIMIT_RETRY_AFTER,
  formatApiError,
  formatRateLimitMessage,
  isRateLimitError,
  parseRetryAfterSeconds,
} from "./lib/api.js";
import {
  buildTimelineTicks,
  formatChangeLabel,
  formatConceptTypeLabel,
  formatKnowledgePreview,
  isValidActorId,
  priorityLabel,
  stripMarkdownSnippet,
} from "./lib/format.js";
import { graphHref } from "./lib/router.js";
import {
  clampSalience,
  formatSaliencePercent,
  formatSalienceValue,
  shouldShowSalienceBar,
} from "./lib/salience.js";
import {
  describeProjectTaskBlockBadge,
  isOpenHumanTask,
  isTaskBlockedOnHuman,
} from "./pages/ProjectDetailPage.js";

describe("@loredesk/ui", () => {
  it("loads the package entry point", () => {
    expect(packageName).toBe("@loredesk/ui");
  });

  it("parses and builds SPA routes", () => {
    expect(parseRoute("/", "")).toEqual({ page: "home", query: "", folder: "" });
    expect(parseRoute("/", "?q=pricing&under=company")).toEqual({
      page: "home",
      query: "pricing",
      folder: "company",
    });
    expect(parseRoute("/concepts/company/pricing", "")).toEqual({
      page: "concept",
      id: "company/pricing",
      edit: false,
    });
    expect(parseRoute("/concepts/company/pricing", "?edit=1")).toEqual({
      page: "concept",
      id: "company/pricing",
      edit: true,
    });
    expect(parseRoute("/tasks", "?selected=tasks/t-abc123")).toEqual({
      page: "tasks",
      selected: "tasks/t-abc123",
    });
    expect(parseRoute("/projects", "")).toEqual({ page: "projects" });
    expect(parseRoute("/projects/acme", "")).toEqual({
      page: "project",
      slug: "acme",
      id: "projects/acme",
    });
    expect(parseRoute("/graph", "?limit=5000&as_of=c-12")).toEqual({
      page: "graph",
      limit: 5000,
      asOf: "c-12",
    });
    expect(parseRoute("/settings", "")).toEqual({ page: "settings" });

    expect(conceptHref("company/pricing")).toBe("/concepts/company/pricing");
    expect(conceptHref("company/pricing", { edit: true })).toBe("/concepts/company/pricing?edit=1");
    expect(projectHref("projects/acme")).toBe("/projects/acme");
    expect(tasksHref("tasks/t-abc123")).toBe("/tasks?selected=tasks%2Ft-abc123");
    expect(settingsHref()).toBe("/settings");
  });

  it("resolves relative OKF markdown links to concept ids and ignores external links", () => {
    expect(resolveMarkdownConceptLink("../company/pricing.md", "tasks/t-123456")).toBe(
      "company/pricing",
    );
    expect(resolveMarkdownConceptLink("./quote.md#section", "customers/acme/index")).toBe(
      "customers/acme/quote",
    );
    expect(resolveMarkdownConceptLink("https://example.com/foo.md", "company/pricing")).toBe(
      undefined,
    );
    expect(resolveMarkdownConceptLink("#heading", "company/pricing")).toBe(undefined);
  });

  it("validates actor ids and formats priority labels", () => {
    expect(isValidActorId("human:patryk")).toBe(true);
    expect(isValidActorId("agent:sales-1")).toBe(true);
    expect(isValidActorId("invalid")).toBe(false);
    expect(priorityLabel(0)).toBe("P0 Urgent");
    expect(priorityLabel(2)).toBe("P2 Normal");
  });

  it("strips Markdown syntax and frontmatter from search snippets", () => {
    const raw = [
      "---",
      "type: Policy",
      "title: Pricing",
      "---",
      "",
      "## Overview",
      "",
      "- **Standard**: see [Pricing](../company/pricing.md) and *discounts*",
      "1. Run `loredesk search`",
      "",
      "```ts",
      "const limit = 10;",
      "```",
    ].join("\n");
    const plain = stripMarkdownSnippet(raw);
    expect(plain).toBe(
      "Overview Standard: see Pricing and discounts Run loredesk search const limit = 10;",
    );
    expect(plain).not.toContain("##");
    expect(plain).not.toContain("**");
    expect(plain).not.toContain("```");
    expect(plain).not.toContain("../company/pricing.md");
    expect(plain).not.toContain("type: Policy");
  });

  it("formats Knowledge previews cleanly (tables, fences, headings, operators, redacted, script text)", () => {
    // Truncated pipe snippet from spec
    expect(
      formatKnowledgePreview("…journal | 12 | 1 | 6 | 0 | Completed | Notes for the team…"),
    ).toBe("…journal · 12 · 1 · 6 · 0 · Completed · Notes for the team…");

    // Full GFM table & table without outer pipes & alignment separators
    expect(
      formatKnowledgePreview(
        ["## Status", "| Type | Done |", "| :--- | ---: |", "| journal | 12 |"].join("\n"),
      ),
    ).toBe("Status · Type · Done · journal · 12");
    expect(formatKnowledgePreview(["Type | Done", ":--- | ---:", "journal | 12"].join("\n"))).toBe(
      "Type · Done journal · 12",
    );

    // Empty cells dropped; separator-only or ellipsis-only returns ""
    expect(formatKnowledgePreview("| A |  | C |")).toBe("A · C");
    expect(formatKnowledgePreview("|---|---|")).toBe("");
    expect(formatKnowledgePreview("…|---|---|…")).toBe("");
    expect(formatKnowledgePreview("…")).toBe("");

    // Logical OR `||`, escaped `\|`, and single token pipe `a|b` preserved
    expect(formatKnowledgePreview("Use foo || bar in guards")).toBe("Use foo || bar in guards");
    expect(formatKnowledgePreview("| Expr | Status |\n| --- | --- |\n| a || b | ok |")).toBe(
      "Expr · Status · a || b · ok",
    );
    expect(formatKnowledgePreview("Keep a \\| b literal")).toBe("Keep a | b literal");
    expect(formatKnowledgePreview("Bitwise a|b operator")).toBe("Bitwise a|b operator");

    // Leftover code fences stripped while preserving code body
    expect(formatKnowledgePreview("…```ts const x = 1; ```…")).toBe("…const x = 1;…");
    expect(formatKnowledgePreview("…```ts const x = 1;")).toBe("…const x = 1;");
    expect(formatKnowledgePreview("~~~bash echo hi ~~~")).toBe("echo hi");

    // Heading hashes stripped only with following space; #123 and C# preserved
    expect(formatKnowledgePreview("…## Section heading")).toBe("…Section heading");
    expect(formatKnowledgePreview("#123 tracking C# guide")).toBe("#123 tracking C# guide");

    // Redacted marker & script inside inline code kept as plain text
    expect(formatKnowledgePreview("[redacted]")).toBe("[redacted]");
    expect(formatKnowledgePreview("Use `<script>alert(1)</script>` safely")).toBe(
      "Use <script>alert(1)</script> safely",
    );
  });

  it("normalizes concept type labels to lowercase with concept fallback", () => {
    expect(formatConceptTypeLabel("Task")).toBe("task");
    expect(formatConceptTypeLabel("ADR")).toBe("adr");
    expect(formatConceptTypeLabel("  Runbook  ")).toBe("runbook");
    expect(formatConceptTypeLabel("")).toBe("concept");
    expect(formatConceptTypeLabel("   ")).toBe("concept");
  });

  it("uses unambiguous ?view=history and ?view=diff query params in UI API client", async () => {
    const requested: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requested.push(url);
      if (url.includes("view=history")) {
        return new Response(JSON.stringify({ id: "b", revisions: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ id: "b", from: 1, to: 2, frontmatter: [], patch: "" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof globalThis.fetch;

    try {
      const api = createApiClient("human:patryk", "http://127.0.0.1:4747");
      await api.history("b");
      await api.history("b/history");
      await api.diff("b", 1, 2);
      await api.diff("b/diff", 1, 2);
      expect(requested).toEqual([
        "http://127.0.0.1:4747/api/v1/concepts/b?view=history",
        "http://127.0.0.1:4747/api/v1/concepts/b/history?view=history",
        "http://127.0.0.1:4747/api/v1/concepts/b?view=diff&from=1&to=2",
        "http://127.0.0.1:4747/api/v1/concepts/b/diff?view=diff&from=1&to=2",
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("supports history route, graph center/depth params, and tag/health API calls", async () => {
    expect(parseRoute("/history", "")).toEqual({ page: "history" });
    expect(parseRoute("/graph", "?center=company/pricing&depth=2&select=customers/acme")).toEqual({
      page: "graph",
      center: "company/pricing",
      depth: 2,
      select: "customers/acme",
    });
    expect(graphHref({ select: "company/pricing" })).toBe("/graph?select=company%2Fpricing");
    expect(parseRoute("/concepts/company/pricing", "?as_of=c-5")).toEqual({
      page: "concept",
      id: "company/pricing",
      edit: false,
      asOf: "c-5",
    });

    const calls: { method: string; url: string }[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls.push({ method: init?.method ?? "GET", url });
      if (url.endsWith("/api/v1/tags")) {
        return new Response(JSON.stringify({ name: "v1-release", change: "c-9" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          ok: true,
          desk_id: "desk_0123456789abcdef0123456789abcdef",
          auth: "local",
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    }) as typeof globalThis.fetch;

    try {
      const api = createApiClient("human:patryk", "http://127.0.0.1:4747");
      const tagRes = await api.createTag("v1-release");
      const healthRes = await api.health();
      expect(tagRes).toEqual({ name: "v1-release", change: "c-9" });
      expect(healthRes).toEqual({
        ok: true,
        desk_id: "desk_0123456789abcdef0123456789abcdef",
        auth: "local",
      });
      expect(calls).toEqual([
        { method: "POST", url: "http://127.0.0.1:4747/api/v1/tags" },
        { method: "GET", url: "http://127.0.0.1:4747/api/v1/health" },
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("deduplicates timeline ticks across multi-day, intra-day, and sub-minute spans", () => {
    const multiDay = [
      { id: "c-1", at: "2026-12-02T10:00:00Z" },
      { id: "c-2", at: "2026-12-06T10:00:00Z" },
      { id: "c-3", at: "2026-12-10T10:00:00Z" },
      { id: "c-4", at: "2026-12-14T10:00:00Z" },
      { id: "c-5", at: "2026-12-16T10:00:00Z" },
    ];
    expect(buildTimelineTicks(multiDay)).toEqual(["2 Dec", "6 Dec", "10 Dec", "14 Dec", "16 Dec"]);

    const sameDayHours = [
      { id: "c-1", at: "2026-12-16T09:00:00Z" },
      { id: "c-2", at: "2026-12-16T10:30:00Z" },
      { id: "c-3", at: "2026-12-16T12:15:00Z" },
      { id: "c-4", at: "2026-12-16T13:45:00Z" },
      { id: "c-5", at: "2026-12-16T15:00:00Z" },
    ];
    expect(buildTimelineTicks(sameDayHours)).toEqual(["09:00", "10:30", "12:15", "13:45", "15:00"]);

    const sameMinute = Array.from({ length: 26 }, (_, i) => ({
      id: `c-${i + 1}`,
      at: `2026-12-16T13:54:${String(i).padStart(2, "0")}Z`,
    }));
    const ticks = buildTimelineTicks(sameMinute);
    expect(ticks).toEqual(["c-1", "c-7", "c-13", "c-19", "c-26"]);
    expect(new Set(ticks).size).toBe(ticks.length);
  });

  it("compacts unified diffs to changed lines plus 1 line of context with ellipsis rows", () => {
    const patch = [
      "Index: company/pricing",
      "===================================================================",
      "--- company/pricing\tv1",
      "+++ company/pricing\tv2",
      "@@ -1,10 +1,10 @@",
      " ## Discounts",
      " ",
      "-- Agents may give up to 8%",
      "+- Agents may give up to 10%",
      " unchanged A",
      " unchanged B",
      " unchanged C",
      " unchanged D",
      "-- Old footer",
      "+- New footer",
      " trailing keep",
      " trailing skip",
    ].join("\n");

    const rows = buildCompactDiffLines(patch, 1);
    expect(rows).toEqual([
      { kind: "ellipsis", text: "⋯" },
      { kind: "context", text: " " },
      { kind: "del", text: "-- Agents may give up to 8%" },
      { kind: "add", text: "+- Agents may give up to 10%" },
      { kind: "context", text: " unchanged A" },
      { kind: "ellipsis", text: "⋯" },
      { kind: "context", text: " unchanged D" },
      { kind: "del", text: "-- Old footer" },
      { kind: "add", text: "+- New footer" },
      { kind: "context", text: " trailing keep" },
      { kind: "ellipsis", text: "⋯" },
    ]);
  });

  it("strips leading Markdown list markers and heading hashes in compact diff lines", () => {
    expect(stripCompactMarkdownPrefix("- Agents may give up to **8%**")).toBe(
      "Agents may give up to **8%**",
    );
    expect(stripCompactMarkdownPrefix("* Bullet item")).toBe("Bullet item");
    expect(stripCompactMarkdownPrefix("1. Ordered item")).toBe("Ordered item");
    expect(stripCompactMarkdownPrefix("## Discounts")).toBe("Discounts");
    expect(stripCompactMarkdownPrefix("  - Indented bullet")).toBe("Indented bullet");
  });

  it("classifies open human-assigned project tasks as needing human action while keeping agent tasks ready", () => {
    expect(isOpenHumanTask({ state: "open", assignee: "human:anna" })).toBe(true);
    expect(isTaskBlockedOnHuman({ state: "open", assignee: "human:anna" })).toBe(true);
    expect(isOpenHumanTask({ state: "done", assignee: "human:anna" })).toBe(false);
    expect(isTaskBlockedOnHuman({ state: "done", assignee: "human:anna" })).toBe(false);
    expect(isOpenHumanTask({ state: "open", assignee: "agent:coder-1" })).toBe(false);
    expect(isTaskBlockedOnHuman({ state: "open", assignee: "agent:coder-1" })).toBe(false);
    expect(isOpenHumanTask({ state: "open" })).toBe(false);
    expect(isTaskBlockedOnHuman({ state: "open" }, { assignee: "human:patryk" })).toBe(true);
  });

  it("describes project task badges consistently across Needs you / Needs <human> / Blocked on you / Blocked on <actor>", () => {
    // Open human-assigned task (not blocked)
    expect(
      describeProjectTaskBlockBadge(
        { state: "open", assignee: "human:patryk" },
        undefined,
        "human:patryk",
      ),
    ).toEqual({ prefix: "Needs you" });
    expect(
      describeProjectTaskBlockBadge(
        { state: "open", assignee: "human:anna" },
        undefined,
        "human:patryk",
      ),
    ).toEqual({ prefix: "Needs ", actor: "human:anna" });
    expect(
      describeProjectTaskBlockBadge({ state: "open", assignee: "human:patryk" }, undefined),
    ).toEqual({ prefix: "Needs ", actor: "human:patryk" });

    // Blocked task (state === "blocked" or active blocker present)
    expect(
      describeProjectTaskBlockBadge(
        { state: "blocked", assignee: "agent:sales" },
        { assignee: "human:patryk" },
        "human:patryk",
      ),
    ).toEqual({ prefix: "Blocked on you" });
    expect(
      describeProjectTaskBlockBadge(
        { state: "blocked", assignee: "agent:sales" },
        { assignee: "human:anna" },
        "human:patryk",
      ),
    ).toEqual({ prefix: "Blocked on ", actor: "human:anna" });
    expect(
      describeProjectTaskBlockBadge(
        { state: "blocked", assignee: "agent:sales" },
        undefined,
        "human:patryk",
      ),
    ).toEqual({ prefix: "Blocked" });
    expect(
      describeProjectTaskBlockBadge(
        { state: "open", assignee: "human:patryk" },
        { assignee: "human:anna" },
        "human:patryk",
      ),
    ).toEqual({ prefix: "Blocked on ", actor: "human:anna" });

    // Non-blocked / finished / agent tasks produce no badge
    expect(
      describeProjectTaskBlockBadge(
        { state: "open", assignee: "agent:coder" },
        undefined,
        "human:patryk",
      ),
    ).toBeNull();
    expect(
      describeProjectTaskBlockBadge(
        { state: "claimed", assignee: "human:patryk" },
        undefined,
        "human:patryk",
      ),
    ).toBeNull();
    expect(
      describeProjectTaskBlockBadge(
        { state: "done", assignee: "human:patryk" },
        undefined,
        "human:patryk",
      ),
    ).toBeNull();
    expect(
      describeProjectTaskBlockBadge(
        { state: "cancelled", assignee: "human:patryk" },
        undefined,
        "human:patryk",
      ),
    ).toBeNull();
  });

  it("sends Authorization Bearer in token mode and x-loredesk-actor in local mode", async () => {
    const recorded: { url: string; headers: Record<string, string> }[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      recorded.push({ url, headers: { ...headers } });
      if (url.endsWith("/api/v1/health")) {
        return new Response(
          JSON.stringify({
            ok: true,
            desk_id: "desk_0123456789abcdef0123456789abcdef",
            auth: "token",
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }
      if (headers.authorization === "Bearer ld_revoked") {
        return new Response(
          JSON.stringify({ error: { code: "UNAUTHORIZED", message: "Invalid bearer token" } }),
          { status: 401, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          actor: "human:owner",
          sections: [],
          my_open_tasks: [],
          waiting_on: [],
          inbox_cursor: 0,
          recent_changes: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof globalThis.fetch;

    try {
      // Unauthenticated health probe sends neither header
      const probeApi = createApiClient({ baseUrl: "http://127.0.0.1:4747" });
      await probeApi.health();
      expect(recorded[0]?.headers.authorization).toBeUndefined();
      expect(recorded[0]?.headers["x-loredesk-actor"]).toBeUndefined();

      // Local mode sends x-loredesk-actor and omits Authorization
      const localApi = createApiClient({
        actor: "human:patryk",
        baseUrl: "http://127.0.0.1:4747",
      });
      await localApi.orient();
      expect(recorded[1]?.headers["x-loredesk-actor"]).toBe("human:patryk");
      expect(recorded[1]?.headers.authorization).toBeUndefined();

      // Token mode sends Authorization: Bearer and omits x-loredesk-actor while keeping api.actor
      const tokenApi = createApiClient({
        actor: "human:owner",
        token: "ld_valid_secret",
        baseUrl: "http://127.0.0.1:4747",
      });
      expect(tokenApi.actor).toBe("human:owner");
      await tokenApi.orient();
      expect(recorded[2]?.headers.authorization).toBe("Bearer ld_valid_secret");
      expect(recorded[2]?.headers["x-loredesk-actor"]).toBeUndefined();

      // 401 UNAUTHORIZED invokes onUnauthorized callback and rejects with ApiError
      const unauthorizedErrors: ApiError[] = [];
      const revokedApi = createApiClient({
        actor: "human:owner",
        token: "ld_revoked",
        baseUrl: "http://127.0.0.1:4747",
        onUnauthorized: (err) => unauthorizedErrors.push(err),
      });
      await expect(revokedApi.orient()).rejects.toThrow(ApiError);
      expect(unauthorizedErrors).toHaveLength(1);
      expect(unauthorizedErrors[0]?.status).toBe(401);
      expect(unauthorizedErrors[0]?.code).toBe("UNAUTHORIZED");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("handles public-read health with desk_id and invokes onPublicReadOnly on 403 PUBLIC_READ_ONLY", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/v1/health")) {
        return new Response(
          JSON.stringify({
            ok: true,
            desk_id: "desk_0123456789abcdef0123456789abcdef",
            auth: "public-read",
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }
      if (init?.method === "POST") {
        return new Response(
          JSON.stringify({
            error: {
              code: "PUBLIC_READ_ONLY",
              message:
                "This is a read-only public desk. Writes need 'Authorization: Bearer <token>'.",
            },
          }),
          { status: 403, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof globalThis.fetch;

    try {
      const readOnlyErrors: ApiError[] = [];
      const anonApi = createApiClient({
        baseUrl: "http://127.0.0.1:4747",
        onPublicReadOnly: (err) => readOnlyErrors.push(err),
      });
      const health = await anonApi.health();
      expect(health).toEqual({
        ok: true,
        desk_id: "desk_0123456789abcdef0123456789abcdef",
        auth: "public-read",
      });
      await expect(anonApi.createTag("v1")).rejects.toThrow(ApiError);
      expect(readOnlyErrors).toHaveLength(1);
      expect(readOnlyErrors[0]?.status).toBe(403);
      expect(readOnlyErrors[0]?.code).toBe("PUBLIC_READ_ONLY");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("maps HTTP 429 RATE_LIMITED with Retry-After header and sensible fallback", async () => {
    const originalFetch = globalThis.fetch;
    let mode: "with-header" | "missing-header" | "plain-text" = "with-header";
    globalThis.fetch = (async () => {
      if (mode === "with-header") {
        return new Response(
          JSON.stringify({
            error: {
              code: "RATE_LIMITED",
              message: "Rate limit exceeded for anonymous public reads.",
            },
          }),
          {
            status: 429,
            headers: {
              "content-type": "application/json",
              "retry-after": "42",
            },
          },
        );
      }
      if (mode === "missing-header") {
        return new Response(
          JSON.stringify({
            error: {
              code: "RATE_LIMITED",
              message: "Rate limit exceeded.",
            },
          }),
          { status: 429, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("Too Many Requests", {
        status: 429,
        headers: { "content-type": "text/plain", "retry-after": "15" },
      });
    }) as typeof globalThis.fetch;

    try {
      const api = createApiClient({ baseUrl: "http://127.0.0.1:4747" });

      mode = "with-header";
      let err: unknown;
      try {
        await api.orient();
      } catch (caught) {
        err = caught;
      }
      expect(err).toBeInstanceOf(ApiError);
      expect(isRateLimitError(err)).toBe(true);
      const apiErr = err as ApiError;
      expect(apiErr.status).toBe(429);
      expect(apiErr.code).toBe("RATE_LIMITED");
      expect(apiErr.retryAfter).toBe(42);
      expect(apiErr.message).toBe("Too many requests, retry in 42s");
      expect(formatApiError(apiErr, { includeCode: true })).toBe("Too many requests, retry in 42s");

      mode = "missing-header";
      try {
        await api.orient();
      } catch (caught) {
        err = caught;
      }
      const fallbackErr = err as ApiError;
      expect(fallbackErr.status).toBe(429);
      expect(fallbackErr.code).toBe("RATE_LIMITED");
      expect(fallbackErr.retryAfter).toBe(DEFAULT_RATE_LIMIT_RETRY_AFTER);
      expect(fallbackErr.message).toBe(
        `Too many requests, retry in ${DEFAULT_RATE_LIMIT_RETRY_AFTER}s`,
      );

      mode = "plain-text";
      try {
        await api.orient();
      } catch (caught) {
        err = caught;
      }
      const plainErr = err as ApiError;
      expect(plainErr.status).toBe(429);
      expect(plainErr.code).toBe("RATE_LIMITED");
      expect(plainErr.retryAfter).toBe(15);
      expect(plainErr.message).toBe("Too many requests, retry in 15s");

      expect(parseRetryAfterSeconds("0")).toBe(0);
      expect(formatRateLimitMessage(0)).toBe("Too many requests, retry in 0s");
      expect(parseRetryAfterSeconds(null)).toBeUndefined();
      expect(parseRetryAfterSeconds("soon")).toBeUndefined();

      const otherErr = new ApiError(500, "INTERNAL", "Boom");
      expect(isRateLimitError(otherErr)).toBe(false);
      expect(formatApiError(otherErr, { includeCode: true })).toBe("[INTERNAL] Boom");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("shows the concept salience bar only when salience_ready is true and graphNode exists", () => {
    const node = { salience: 0.76 };
    expect(shouldShowSalienceBar(null, node)).toBe(false);
    expect(shouldShowSalienceBar(undefined, node)).toBe(false);
    expect(shouldShowSalienceBar({}, node)).toBe(false);
    expect(shouldShowSalienceBar({ salience_ready: false }, node)).toBe(false);
    expect(shouldShowSalienceBar({ salience_ready: true }, null)).toBe(false);
    expect(shouldShowSalienceBar({ salience_ready: true }, undefined)).toBe(false);
    expect(shouldShowSalienceBar({ salience_ready: true }, node)).toBe(true);

    expect(clampSalience(0.76)).toBe(0.76);
    expect(clampSalience(-0.25)).toBe(0);
    expect(clampSalience(1.4)).toBe(1);
    expect(clampSalience(Number.NaN)).toBe(0);

    expect(formatSaliencePercent(0.76)).toBe("76%");
    expect(formatSaliencePercent(0.5)).toBe("50%");
    expect(formatSaliencePercent(-0.5)).toBe("0%");
    expect(formatSaliencePercent(1.5)).toBe("100%");

    expect(formatSalienceValue(0.76)).toBe("0.76");
    expect(formatSalienceValue(0.5)).toBe("0.50");
    expect(formatSalienceValue(-0.5)).toBe("0.00");
    expect(formatSalienceValue(1.5)).toBe("1.00");
  });

  it("formats desk change labels without raw 'write change' strings", () => {
    expect(formatChangeLabel({ kind: "write" })).toEqual({ title: "Updated page" });
    expect(formatChangeLabel({ kind: "write", message: "write change" })).toEqual({
      title: "Updated page",
    });
    expect(formatChangeLabel({ kind: "create" })).toEqual({ title: "Created page" });
    expect(formatChangeLabel({ kind: "delete" })).toEqual({ title: "Archived page" });
    expect(formatChangeLabel({ kind: "archive" })).toEqual({ title: "Archived page" });
    expect(formatChangeLabel({ kind: "revert", reverts: "c-42" })).toEqual({
      title: "Restored before c-42",
    });
    expect(formatChangeLabel({ kind: "revert" })).toEqual({ title: "Restored version" });
    expect(formatChangeLabel({ kind: "tag" })).toEqual({ title: "Tagged desk state" });
    expect(
      formatChangeLabel({
        kind: "task",
        message: "propose closure for task tasks/t-pwo4v2",
      }),
    ).toEqual({
      title: "Proposed task closure",
      targetId: "tasks/t-pwo4v2",
    });
    expect(
      formatChangeLabel({
        kind: "write",
        message: "Clarified Enterprise pricing tiers",
      }),
    ).toEqual({
      title: "Clarified Enterprise pricing tiers",
    });
  });
});
