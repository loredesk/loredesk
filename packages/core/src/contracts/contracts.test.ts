import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ERROR_CODES, LoredeskError } from "../errors.js";
import { MAX_SORT_ORDER, MIN_SORT_ORDER } from "../tasks/types.js";
import {
  AclAccessSchema,
  AclListOutputSchema,
  AclRuleSchema,
  ActorsInputSchema,
  ActorsOutputSchema,
  assertNoDueInTaskUpdate,
  ChangesInputSchema,
  ConceptListInputSchema,
  DiffInputSchema,
  ERROR_HTTP_STATUS,
  ErrorEnvelopeSchema,
  EventsInputSchema,
  ExportInputSchema,
  formatErrorEnvelope,
  generateMcpTools,
  generateOpenApiSpec,
  generateSleeperMcpTools,
  HistoryInputSchema,
  InboxInputSchema,
  mapError,
  OrientInputSchema,
  ProjectCreateInputSchema,
  ProjectListInputSchema,
  ProposedClosureSchema,
  ReadInputSchema,
  RestSleepPatchBodySchema,
  RestTaskApproveClosureBodySchema,
  RestTaskDismissClosureBodySchema,
  RestTaskDoneBodySchema,
  RestTaskProposeClosureBodySchema,
  RestTaskUpdateBodySchema,
  RestWriteBodySchema,
  RevertInputSchema,
  RevertToolInputSchema,
  ScratchInputSchema,
  SearchInputSchema,
  SLEEPER_TOOL_CONTRACTS,
  SLEEPER_TOOL_NAMES,
  SleepApplyInputSchema,
  SleepApplyOutputSchema,
  SleepBeginInputSchema,
  SleepBeginOutputSchema,
  SleepEndInputSchema,
  SleepEndOutputSchema,
  stripUndefined,
  TagInputSchema,
  TaskApproveClosureOutputSchema,
  TaskClaimInputSchema,
  TaskCompleteHumanOutputSchema,
  TaskCreateInputSchema,
  TaskDismissClosureOutputSchema,
  TaskFieldsSchema,
  TaskListInputSchema,
  TaskProposalResponseSchema,
  TaskProposeDoneInputSchema,
  TaskProposeDoneOutputSchema,
  TaskReorderInputSchema,
  TaskReorderOutputSchema,
  TaskUpdateInputSchema,
  TOOL_CONTRACTS,
  TOOL_NAMES,
  WriteInputSchema,
} from "./index.js";

describe("MCP tool contracts", () => {
  it("defines exactly the 28 tools from docs/spec.md in order", () => {
    expect(TOOL_NAMES).toEqual([
      "orient",
      "search",
      "read",
      "write",
      "concept_list",
      "project_list",
      "project_create",
      "project_roadmap",
      "task_list",
      "task_create",
      "task_claim",
      "task_update",
      "agent_coordination",
      "task_handoff",
      "task_propose_done",
      "task_reorder",
      "inbox",
      "scratch",
      "history",
      "diff",
      "changes",
      "revert",
      "tag",
      "events",
      "actors",
      "export",
      "sleep_review",
      "okf_import",
    ]);
    expect(Object.keys(TOOL_CONTRACTS)).toEqual([...TOOL_NAMES]);
  });

  it("validates task closure proposal contracts (Issue #184)", () => {
    const proposal = ProposedClosureSchema.parse({
      result: "Drafted changelog",
      comment: "Ready to tag",
      proposed_by: "agent:coder",
      proposed_at: "2026-12-21T12:00:00.000Z",
    });
    expect(proposal.proposed_by).toBe("agent:coder");
    expect(() => TaskProposeDoneInputSchema.parse({ id: "tasks/t-123456", result: "" })).toThrow(
      z.ZodError,
    );
    expect(
      TaskProposeDoneOutputSchema.parse({
        id: "tasks/t-123456",
        state: "open",
        proposed_closure: proposal,
        version: 2,
        cli_hint: "loredesk task approve tasks/t-123456",
        ui_url: "http://127.0.0.1:4747/tasks?selected=tasks/t-123456",
      }).proposed_closure.result,
    ).toBe("Drafted changelog");
    expect(RestTaskProposeClosureBodySchema.parse({ result: "Done", comment: "Check it" })).toEqual(
      { result: "Done", comment: "Check it" },
    );
    expect(RestTaskApproveClosureBodySchema.parse({ result: "Edited", comment: "LGTM" })).toEqual({
      result: "Edited",
      comment: "LGTM",
    });
    expect(
      TaskApproveClosureOutputSchema.parse({
        id: "tasks/t-123456",
        state: "done",
        result: "Edited",
        comment: "LGTM",
        approved_by: "human:patryk",
        proposed_by: "agent:coder",
        version: 3,
      }).approved_by,
    ).toBe("human:patryk");
    expect(RestTaskDismissClosureBodySchema.parse({ reason: "Needs more tests" })).toEqual({
      reason: "Needs more tests",
    });
    expect(
      TaskDismissClosureOutputSchema.parse({
        id: "tasks/t-123456",
        state: "open",
        dismissed_by: "human:patryk",
        proposed_by: "agent:coder",
        version: 3,
      }).state,
    ).toBe("open");
    expect(RestTaskDoneBodySchema.parse({})).toEqual({});
    expect(
      TaskCompleteHumanOutputSchema.parse({
        id: "tasks/t-123456",
        state: "done",
        result: "Done",
        completed_by: "human:patryk",
        version: 2,
      }).completed_by,
    ).toBe("human:patryk");
    expect(
      TaskProposalResponseSchema.parse({
        id: "tasks/t-123456",
        state: "open",
        assignee: "human:patryk",
        proposed_closure: null,
      }).proposed_closure,
    ).toBeNull();
  });

  it("defines valid MCP tool titles and annotations across all 31 standard + sleeper tools (Issue #213)", () => {
    const expectedReadOnly = new Set([
      "orient",
      "search",
      "read",
      "concept_list",
      "project_list",
      "project_roadmap",
      "task_list",
      "agent_coordination",
      "inbox",
      "history",
      "diff",
      "changes",
      "events",
      "actors",
      "export",
    ]);
    const expectedDestructive = new Set([
      "okf_import",
      "revert",
      "scratch",
      "sleep_review",
      "sleep_end",
    ]);
    const expectedNonDestructiveWrite = new Set([
      "write",
      "project_create",
      "task_create",
      "task_claim",
      "task_update",
      "task_handoff",
      "task_propose_done",
      "task_reorder",
      "tag",
      "sleep_begin",
      "sleep_apply",
    ]);

    const allContracts = [
      ...Object.values(TOOL_CONTRACTS),
      ...Object.values(SLEEPER_TOOL_CONTRACTS),
    ];
    const allGenerated = [...generateMcpTools(), ...generateSleeperMcpTools()];
    expect(allContracts).toHaveLength(31);
    expect(allGenerated).toHaveLength(31);

    for (const [idx, contract] of allContracts.entries()) {
      const generated = allGenerated[idx];
      expect(generated?.name).toBe(contract.name);
      expect(contract.name.length).toBeLessThanOrEqual(64);
      expect(typeof contract.title).toBe("string");
      expect(contract.title.trim().length).toBeGreaterThan(0);
      expect(generated?.title).toBe(contract.title);

      for (const ann of [contract.annotations, generated?.annotations]) {
        expect(ann).toBeDefined();
        expect(ann?.title).toBe(contract.title);
        expect(typeof ann?.readOnlyHint).toBe("boolean");
        expect(typeof ann?.destructiveHint).toBe("boolean");
        expect(typeof ann?.idempotentHint).toBe("boolean");
        expect(typeof ann?.openWorldHint).toBe("boolean");
        expect(ann?.openWorldHint).toBe(false);

        if (expectedReadOnly.has(contract.name)) {
          expect(ann?.readOnlyHint).toBe(true);
          expect(ann?.destructiveHint).toBe(false);
          expect(ann?.idempotentHint).toBe(true);
        } else if (expectedDestructive.has(contract.name)) {
          expect(ann?.readOnlyHint).toBe(false);
          expect(ann?.destructiveHint).toBe(true);
          expect(ann?.idempotentHint).toBe(false);
        } else {
          expect(expectedNonDestructiveWrite.has(contract.name)).toBe(true);
          expect(ann?.readOnlyHint).toBe(false);
          expect(ann?.destructiveHint).toBe(false);
          expect(ann?.idempotentHint).toBe(contract.name === "task_reorder");
        }
      }
    }
  });

  it("matches the checked-in MCP tool list and JSON Schema snapshot", () => {
    const generated = generateMcpTools();
    const snapshot = JSON.parse(
      readFileSync(new URL("./mcp-tools.snapshot.json", import.meta.url), "utf8"),
    ) as unknown;
    expect(generated).toEqual(snapshot);
  });

  it("defines sleeper tools separately and matches the sleeper MCP snapshot", () => {
    expect(SLEEPER_TOOL_NAMES).toEqual(["sleep_begin", "sleep_apply", "sleep_end"]);
    expect(Object.keys(SLEEPER_TOOL_CONTRACTS)).toEqual([...SLEEPER_TOOL_NAMES]);
    for (const sleeperTool of SLEEPER_TOOL_NAMES) {
      expect(TOOL_NAMES).not.toContain(sleeperTool);
    }

    const generated = generateSleeperMcpTools();
    const snapshot = JSON.parse(
      readFileSync(new URL("./mcp-sleeper-tools.snapshot.json", import.meta.url), "utf8"),
    ) as unknown;
    expect(generated).toEqual(snapshot);

    expect(SleepBeginInputSchema.parse({})).toEqual({});
    expect(SleepBeginInputSchema.parse({ lease_seconds: 1800, max_candidates: 25 })).toEqual({
      lease_seconds: 1800,
      max_candidates: 25,
    });
    expect(() => SleepBeginInputSchema.parse({ lease_seconds: 59 })).toThrow(z.ZodError);
    expect(() => SleepBeginInputSchema.parse({ lease_seconds: 86401 })).toThrow(z.ZodError);
    expect(() => SleepBeginInputSchema.parse({ max_candidates: 0 })).toThrow(z.ZodError);
    expect(() => SleepBeginInputSchema.parse({ max_candidates: 201 })).toThrow(z.ZodError);

    expect(
      SleepBeginOutputSchema.parse({
        sleep_id: 1,
        since_change: "c-0",
        packet: {
          changed: [
            {
              id: "company/a",
              type: "Note",
              draft: true,
              salience: 0.5,
              reads_since_sleep: 0,
              updated_at: "2026-12-16T09:00:00.000Z",
            },
          ],
          near_duplicates: [
            { a: "company/a", b: "company/b", a_draft: true, b_draft: false, similarity: 0.8 },
          ],
          orphans: [],
          broken_links: [{ src: "company/a", dst: "company/missing", src_draft: true }],
          hot: [],
          stale: [],
          cold: [],
          scratch_candidates: [
            {
              ref: "scr_v1_test",
              actor: "agent:worker",
              scope: "agent",
              key: "retry-notes",
              value: "Always use exponential backoff",
              value_chars: 30,
              updated_at: "2026-12-16T09:00:00.000Z",
            },
          ],
        },
        limits: { max_ops: 200, protect: "human" },
        reads_scratch: true,
      }),
    ).toMatchObject({ sleep_id: 1, since_change: "c-0", reads_scratch: true });
    expect(() =>
      SleepBeginOutputSchema.parse({
        sleep_id: 1,
        since_change: "c-0",
        packet: {
          changed: [],
          near_duplicates: [],
          orphans: [],
          broken_links: [],
          hot: [],
          stale: [],
          cold: [],
        },
        limits: { max_ops: 200, protect: "human" },
      }),
    ).toThrow(z.ZodError);

    expect(
      SleepApplyInputSchema.parse({
        sleep_id: 1,
        ops: [
          { op: "rewrite", id: "company/a", expected_version: 1, body: "New", why: "clarify" },
          { op: "merge", from: "company/a", into: "company/b", body: "Combined", why: "dedup" },
          { op: "link", src: "company/a", dst: "company/b", weight: 0.8, kind: "depends_on" },
          { op: "salience", id: "company/a", value: 0.9 },
          { op: "archive", id: "company/old", why: "obsolete" },
          { op: "retag", id: "company/a", tags: ["core"] },
          { op: "describe_section", path: "company", description: "Company docs" },
          {
            op: "promote",
            scratch_ref: "scr_v1_test",
            id: "notes/retry-policy",
            title: "Retry Policy",
            type: "Guide",
            tags: ["ops"],
            why: "Promote recurring note",
          },
        ],
      }).ops,
    ).toHaveLength(8);
    expect(
      SleepApplyOutputSchema.parse({
        staged: 2,
        rejected: [{ index: 0, code: "DRAFT_PROTECTED", message: "blocked" }],
        ops_left: 198,
        drafted: [1],
      }),
    ).toMatchObject({ staged: 2, ops_left: 198, drafted: [1] });

    expect(SleepEndInputSchema.parse({ sleep_id: 1, commit: true, summary: "Done." })).toEqual({
      sleep_id: 1,
      commit: true,
      summary: "Done.",
    });
    expect(
      SleepEndOutputSchema.parse({
        state: "committed",
        change_id: "c-5",
        report_id: "sleep/2026-12-16",
        applied: 3,
        conflicts: [{ op_index: 1, id: "company/a" }],
      }),
    ).toMatchObject({ state: "committed", applied: 3 });

    expect(RestSleepPatchBodySchema.parse({ ops: [] })).toEqual({ ops: [] });
    expect(RestSleepPatchBodySchema.parse({ end: { commit: false, summary: "abort" } })).toEqual({
      end: { commit: false, summary: "abort" },
    });
    expect(() => RestSleepPatchBodySchema.parse({})).toThrow(z.ZodError);
    expect(() =>
      RestSleepPatchBodySchema.parse({ ops: [], end: { commit: true, summary: "both" } }),
    ).toThrow(z.ZodError);
  });

  it("validates valid inputs and rejects out-of-range inputs", () => {
    expect(OrientInputSchema.parse({})).toEqual({});
    expect(SearchInputSchema.parse({ query: "pricing", limit: 10 })).toEqual({
      query: "pricing",
      limit: 10,
    });
    expect(() => SearchInputSchema.parse({ query: "pricing", limit: 51 })).toThrow(z.ZodError);
    expect(() => SearchInputSchema.parse({ query: "pricing", limit: 0 })).toThrow(z.ZodError);

    expect(ReadInputSchema.parse({ ids: ["a", "b"], with_backlinks: true })).toEqual({
      ids: ["a", "b"],
      with_backlinks: true,
    });
    expect(() =>
      ReadInputSchema.parse({ ids: Array.from({ length: 21 }, (_, i) => `c-${i}`) }),
    ).toThrow(z.ZodError);

    expect(
      WriteInputSchema.parse({
        id: "company/pricing",
        type: "Policy",
        body: "Hello",
        expected_version: 2,
      }),
    ).toMatchObject({ id: "company/pricing", expected_version: 2 });
    expect(() => WriteInputSchema.parse({ id: "a", type: "", body: "x" })).toThrow(z.ZodError);
    expect(() =>
      WriteInputSchema.parse({ id: "a", type: "Concept", body: "x", expected_version: 0 }),
    ).toThrow(z.ZodError);

    expect(
      ProjectCreateInputSchema.parse({
        slug: "acme",
        title: "ACME",
        goal: "Ship it",
        kinds: ["epic", "story", "task"],
      }),
    ).toMatchObject({ slug: "acme" });

    expect(
      TaskCreateInputSchema.parse({ title: "Do it", body: "Details", priority: 1, sort_order: 0 }),
    ).toMatchObject({ priority: 1, sort_order: 0 });
    expect(
      TaskCreateInputSchema.parse({ title: "Do it", body: "Details", sort_order: MIN_SORT_ORDER }),
    ).toMatchObject({ sort_order: MIN_SORT_ORDER });
    expect(
      TaskCreateInputSchema.parse({ title: "Do it", body: "Details", sort_order: MAX_SORT_ORDER }),
    ).toMatchObject({ sort_order: MAX_SORT_ORDER });
    expect(
      TaskCreateInputSchema.parse({ title: "Do it", body: "Details", sort_order: null }),
    ).toMatchObject({ sort_order: null });
    expect(() =>
      TaskCreateInputSchema.parse({ title: "Do it", body: "Details", sort_order: 1.5 }),
    ).toThrow(z.ZodError);
    expect(() =>
      TaskCreateInputSchema.parse({
        title: "Do it",
        body: "Details",
        sort_order: MAX_SORT_ORDER + 1,
      }),
    ).toThrow(z.ZodError);
    expect(() =>
      TaskCreateInputSchema.parse({
        title: "Do it",
        body: "Details",
        sort_order: MIN_SORT_ORDER - 1,
      }),
    ).toThrow(z.ZodError);
    expect(() =>
      TaskCreateInputSchema.parse({ title: "Do it", body: "Details", priority: 4 }),
    ).toThrow(z.ZodError);

    expect(
      TaskReorderInputSchema.parse({ task_ids: ["tasks/t-aaaaaa", "tasks/t-bbbbbb"] }),
    ).toEqual({
      task_ids: ["tasks/t-aaaaaa", "tasks/t-bbbbbb"],
    });
    expect(TaskReorderInputSchema.parse({ task_ids: ["tasks/t-aaaaaa"], start: 10 })).toEqual({
      task_ids: ["tasks/t-aaaaaa"],
      start: 10,
    });
    expect(
      TaskReorderInputSchema.parse({ task_ids: ["tasks/t-aaaaaa"], start: MIN_SORT_ORDER }),
    ).toEqual({
      task_ids: ["tasks/t-aaaaaa"],
      start: MIN_SORT_ORDER,
    });
    expect(
      TaskReorderInputSchema.parse({ task_ids: ["tasks/t-aaaaaa"], start: MAX_SORT_ORDER }),
    ).toEqual({
      task_ids: ["tasks/t-aaaaaa"],
      start: MAX_SORT_ORDER,
    });
    expect(() => TaskReorderInputSchema.parse({ task_ids: [] })).toThrow(z.ZodError);
    expect(() => TaskReorderInputSchema.parse({ task_ids: [""] })).toThrow(z.ZodError);
    expect(() =>
      TaskReorderInputSchema.parse({ task_ids: ["tasks/t-aaaaaa"], start: 1.5 }),
    ).toThrow(z.ZodError);
    expect(() =>
      TaskReorderInputSchema.parse({ task_ids: ["tasks/t-aaaaaa"], start: MAX_SORT_ORDER + 1 }),
    ).toThrow(z.ZodError);
    expect(() =>
      TaskReorderInputSchema.parse({ task_ids: ["tasks/t-aaaaaa"], start: MIN_SORT_ORDER - 1 }),
    ).toThrow(z.ZodError);
    expect(
      TaskReorderOutputSchema.parse({
        reordered: [{ id: "tasks/t-aaaaaa", sort_order: 0, version: 2 }],
      }),
    ).toEqual({
      reordered: [{ id: "tasks/t-aaaaaa", sort_order: 0, version: 2 }],
    });
    expect(() =>
      TaskReorderOutputSchema.parse({
        reordered: [{ id: "tasks/t-aaaaaa", sort_order: MAX_SORT_ORDER + 1, version: 2 }],
      }),
    ).toThrow(z.ZodError);
    expect(() =>
      TaskFieldsSchema.parse({
        kind: "task",
        state: "open",
        created_by: "human:patryk",
        depends_on: [],
        priority: 2,
        sort_order: MIN_SORT_ORDER - 1,
        refs: [],
        ready: true,
      }),
    ).toThrow(z.ZodError);

    expect(
      TaskUpdateInputSchema.parse({ id: "tasks/t-abcdef", sort_order: MIN_SORT_ORDER }),
    ).toEqual({ id: "tasks/t-abcdef", sort_order: MIN_SORT_ORDER });
    expect(
      TaskUpdateInputSchema.parse({ id: "tasks/t-abcdef", sort_order: MAX_SORT_ORDER }),
    ).toEqual({ id: "tasks/t-abcdef", sort_order: MAX_SORT_ORDER });
    expect(() =>
      TaskUpdateInputSchema.parse({ id: "tasks/t-abcdef", sort_order: MAX_SORT_ORDER + 1 }),
    ).toThrow(z.ZodError);
    expect(() =>
      TaskUpdateInputSchema.parse({ id: "tasks/t-abcdef", sort_order: MIN_SORT_ORDER - 1 }),
    ).toThrow(z.ZodError);

    const openApi = generateOpenApiSpec();
    const reorderProps = (
      openApi.components.schemas.TaskReorderInput as {
        properties?: { start?: { minimum?: number; maximum?: number } };
      }
    ).properties;
    expect(reorderProps?.start?.minimum).toBe(MIN_SORT_ORDER);
    expect(reorderProps?.start?.maximum).toBe(MAX_SORT_ORDER);

    expect(TaskClaimInputSchema.parse({ lease_seconds: 900 })).toEqual({ lease_seconds: 900 });
    expect(() => TaskClaimInputSchema.parse({ lease_seconds: 7201 })).toThrow(z.ZodError);

    expect(TaskUpdateInputSchema.parse({ id: "tasks/t-abcdef", parent: null })).toEqual({
      id: "tasks/t-abcdef",
      parent: null,
    });
    expect(
      TaskUpdateInputSchema.parse({
        id: "tasks/t-abcdef",
        state: "done",
        result: "Approved via chat",
        on_behalf_of: "human:patryk",
      }),
    ).toEqual({
      id: "tasks/t-abcdef",
      state: "done",
      result: "Approved via chat",
      on_behalf_of: "human:patryk",
    });
    expect(() => TaskUpdateInputSchema.parse({ id: "tasks/t-abcdef", on_behalf_of: 123 })).toThrow(
      z.ZodError,
    );
    expect(() => TaskUpdateInputSchema.parse({ id: "tasks/t-abcdef", state: "claimed" })).toThrow(
      z.ZodError,
    );

    expect(InboxInputSchema.parse({ since: 0, limit: 200 })).toEqual({ since: 0, limit: 200 });
    expect(() => InboxInputSchema.parse({ since: -1 })).toThrow(z.ZodError);

    expect(ScratchInputSchema.parse({ op: "set", key: "k", value: { a: 1 }, ttl: "12h" })).toEqual({
      op: "set",
      key: "k",
      value: { a: 1 },
      ttl: "12h",
    });
    expect(() => ScratchInputSchema.parse({ op: "clear" })).toThrow(z.ZodError);

    expect(ConceptListInputSchema.parse({ under: "company", status: "draft", limit: 50 })).toEqual({
      under: "company",
      status: "draft",
      limit: 50,
    });
    expect(() => ConceptListInputSchema.parse({ limit: 501 })).toThrow(z.ZodError);

    expect(ProjectListInputSchema.parse({})).toEqual({});

    expect(
      TaskListInputSchema.parse({ project: "projects/acme", state: "open", limit: 100 }),
    ).toEqual({ project: "projects/acme", state: "open", limit: 100 });
    expect(() => TaskListInputSchema.parse({ state: "invalid" })).toThrow(z.ZodError);

    expect(HistoryInputSchema.parse({ id: "company/pricing" })).toEqual({ id: "company/pricing" });
    expect(DiffInputSchema.parse({ id: "company/pricing", from: 1, to: 2 })).toEqual({
      id: "company/pricing",
      from: 1,
      to: 2,
    });
    expect(() => DiffInputSchema.parse({ id: "company/pricing", from: 0, to: 2 })).toThrow(
      z.ZodError,
    );

    expect(ChangesInputSchema.parse({ actor: "human:patryk", kind: "write", limit: 20 })).toEqual({
      actor: "human:patryk",
      kind: "write",
      limit: 20,
    });
    expect(() => ChangesInputSchema.parse({ limit: 201 })).toThrow(z.ZodError);

    expect(RevertToolInputSchema.parse({ target: "c-2", log: "undo" })).toEqual({
      target: "c-2",
      log: "undo",
    });
    expect(TagInputSchema.parse({ name: "before-q1" })).toEqual({ name: "before-q1" });
    expect(EventsInputSchema.parse({ concept_id: "tasks/t-abcdef", limit: 10 })).toEqual({
      concept_id: "tasks/t-abcdef",
      limit: 10,
    });
    expect(() => EventsInputSchema.parse({ limit: 201 })).toThrow(z.ZodError);
    expect(ActorsInputSchema.parse({})).toEqual({});
    expect(
      ActorsOutputSchema.parse({
        actors: [
          {
            id: "agent:bot",
            kind: "agent",
            name: "bot",
            has_token: true,
            created_at: "2026-12-17T09:00:00.000Z",
          },
        ],
        acl: [{ actor: "agent:bot", prefix: "finance/", access: "none" }],
      }),
    ).toMatchObject({ acl: [{ actor: "agent:bot", prefix: "finance/", access: "none" }] });
    expect(AclAccessSchema.parse("read")).toBe("read");
    expect(() => AclAccessSchema.parse("admin")).toThrow(z.ZodError);
    expect(
      AclListOutputSchema.parse({
        rules: [AclRuleSchema.parse({ actor: "agent:bot", prefix: "", access: "none" })],
      }),
    ).toEqual({ rules: [{ actor: "agent:bot", prefix: "", access: "none" }] });
    expect(ExportInputSchema.parse({})).toEqual({});
    expect(ExportInputSchema.parse({ as_of: "before-q1", include_drafts: true })).toEqual({
      as_of: "before-q1",
      include_drafts: true,
    });
    expect(() => ExportInputSchema.parse({ include_drafts: "yes" })).toThrow(z.ZodError);
  });

  it("derives REST body schemas from the tool contracts", () => {
    expect(RestWriteBodySchema.parse({ type: "Concept", body: "Hi" })).toEqual({
      type: "Concept",
      body: "Hi",
    });
    expect(RestTaskUpdateBodySchema.parse({ state: "done", result: "OK" })).toEqual({
      state: "done",
      result: "OK",
    });
    expect(
      RestTaskUpdateBodySchema.parse({
        state: "done",
        result: "Approved",
        on_behalf_of: "human:patryk",
      }),
    ).toEqual({
      state: "done",
      result: "Approved",
      on_behalf_of: "human:patryk",
    });
    expect(RevertInputSchema.parse({ log: "undo" })).toEqual({ log: "undo" });
    expect(() => assertNoDueInTaskUpdate({ state: "open" })).not.toThrow();
    expect(() => assertNoDueInTaskUpdate({ due: "2026-12-20" })).toThrow(LoredeskError);
    expect(() => assertNoDueInTaskUpdate({ due: null })).toThrow(LoredeskError);
  });

  it("stripUndefined removes undefined keys only", () => {
    expect(stripUndefined({ a: 1, b: undefined, c: null, d: "" })).toEqual({
      a: 1,
      c: null,
      d: "",
    });
  });
});

describe("error mapping", () => {
  it("maps every documented domain error code to its documented HTTP error status", () => {
    expect(Object.keys(ERROR_HTTP_STATUS).sort()).toEqual([...ERROR_CODES].sort());
    for (const code of ERROR_CODES) {
      const status = ERROR_HTTP_STATUS[code];
      expect(status).toBeGreaterThanOrEqual(400);
      if (code === "EMBEDDINGS_NOT_CONFIGURED") {
        expect(status).toBe(503);
      } else if (code === "VAULT_ERROR") {
        expect(status).toBe(500);
      } else if (code === "GIT_SYNC_FAILED") {
        expect(status).toBe(502);
      } else {
        expect(status).toBeLessThan(500);
      }
      const mapped = mapError(new LoredeskError(code, `Failed with ${code}`));
      expect(mapped.status).toBe(status);
      expect(ErrorEnvelopeSchema.parse(mapped.body)).toEqual({
        error: { code, message: `Failed with ${code}` },
      });
    }
  });

  it("preserves non-empty details on LoredeskError (e.g. VERSION_CONFLICT current_version)", () => {
    const err = new LoredeskError("VERSION_CONFLICT", "conflict", {
      id: "company/pricing",
      current_version: 3,
    });
    const mapped = mapError(err);
    expect(mapped.status).toBe(409);
    expect(mapped.body).toEqual({
      error: {
        code: "VERSION_CONFLICT",
        message: "conflict",
        details: { id: "company/pricing", current_version: 3 },
      },
    });
  });

  it("maps ZodError and TypeError to 400 INVALID_INPUT", () => {
    const zodResult = SearchInputSchema.safeParse({ limit: 999 });
    expect(zodResult.success).toBe(false);
    if (!zodResult.success) {
      const mapped = mapError(zodResult.error);
      expect(mapped.status).toBe(400);
      expect(mapped.body.error.code).toBe("INVALID_INPUT");
      expect(mapped.body.error.details).toBeDefined();
    }

    const typeMapped = mapError(new TypeError("Invalid scratch ttl: 'bad'"));
    expect(typeMapped.status).toBe(400);
    expect(typeMapped.body).toEqual({
      error: { code: "INVALID_INPUT", message: "Invalid scratch ttl: 'bad'" },
    });
  });

  it("maps unknown errors to 500 INTERNAL_ERROR without leaking details", () => {
    const mapped = mapError(new Error("secret database token leaked"));
    expect(mapped.status).toBe(500);
    expect(mapped.body).toEqual({
      error: { code: "INTERNAL_ERROR", message: "Internal server error" },
    });
    expect(formatErrorEnvelope(new Error("boom"))).toEqual(mapped.body);
  });
});
