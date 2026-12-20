import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  createApiClient,
  filterBriefProposals,
  isEditableTarget,
  nextFocusedProposalIndex,
  parseRoute,
  parseUnifiedDiffLines,
  proposalKindLabel,
  resolveBriefViewState,
  sleepHref,
} from "./index.js";
import type { SleepBriefOutput, SleepReviewProposal } from "./lib/types.js";

function makeProposal(overrides: Partial<SleepReviewProposal> = {}): SleepReviewProposal {
  return {
    id: "sp-101",
    sleep_id: 1,
    kind: "merge",
    status: "pending",
    title: "Merge billing/plans-old into company/pricing",
    why: "Both pages define seat tiers.",
    safe: false,
    human_protected: true,
    targets: ["billing/plans-old", "company/pricing"],
    evidence: [{ label: "Target", value: "company/pricing (v7)" }],
    created_at: "2026-12-20T03:14:00.000Z",
    ...overrides,
  };
}

function makeBrief(overrides: Partial<SleepBriefOutput> = {}): SleepBriefOutput {
  return {
    sleeper_configured: true,
    last_run: null,
    counts: {
      pending: 0,
      safe_pending: 0,
      approved: 0,
      rejected: 0,
      reverted: 0,
      by_kind: {
        merge: 0,
        conflict: 0,
        promote: 0,
        stale: 0,
        link: 0,
        rewrite: 0,
        archive: 0,
      },
    },
    proposals: [],
    recent_decisions: [],
    ...overrides,
  };
}

describe("Morning brief UI (/sleep)", () => {
  it("parses and builds the /sleep route", () => {
    expect(sleepHref()).toBe("/sleep");
    expect(parseRoute("/sleep", "")).toEqual({ page: "sleep" });
    expect(parseRoute("/sleep/", "")).toEqual({ page: "sleep" });
  });

  it("resolves all 3 Morning brief view states accurately", () => {
    expect(
      resolveBriefViewState(
        makeBrief({
          sleeper_configured: false,
          counts: { ...makeBrief().counts, pending: 2 },
        }),
      ),
    ).toBe("pending");
    expect(resolveBriefViewState(makeBrief({ sleeper_configured: true }))).toBe("clean");
    expect(resolveBriefViewState(makeBrief({ sleeper_configured: false }))).toBe("unconfigured");
  });

  it("filters proposals by kind and maps every kind label", () => {
    const list = [
      makeProposal({ id: "sp-1", kind: "merge" }),
      makeProposal({ id: "sp-2", kind: "conflict" }),
      makeProposal({ id: "sp-3", kind: "promote", safe: true, human_protected: false }),
      makeProposal({ id: "sp-4", kind: "stale", safe: true, human_protected: false }),
    ];
    expect(filterBriefProposals(list, "all")).toHaveLength(4);
    expect(filterBriefProposals(list, "merge").map((p) => p.id)).toEqual(["sp-1"]);
    expect(filterBriefProposals(list, "stale").map((p) => p.id)).toEqual(["sp-4"]);

    expect(proposalKindLabel("merge")).toBe("Merge duplicate");
    expect(proposalKindLabel("conflict")).toBe("Conflict");
    expect(proposalKindLabel("promote")).toBe("Promote scratchpad");
    expect(proposalKindLabel("stale")).toBe("Mark stale");
    expect(proposalKindLabel("link")).toBe("Link concepts");
    expect(proposalKindLabel("rewrite")).toBe("Update concept");
    expect(proposalKindLabel("archive")).toBe("Archive");
  });

  it("parses unified diffs into clean add/del/ctx rows", () => {
    const patch = [
      "--- a/company/pricing",
      "+++ b/company/pricing",
      "@@ -1,3 +1,3 @@",
      " # Pricing",
      "-Starter: 3 seats",
      "+Starter: 1 seat",
      "",
    ].join("\n");
    expect(parseUnifiedDiffLines(patch)).toEqual([
      { type: "ctx", text: " # Pricing" },
      { type: "del", text: "-Starter: 3 seats" },
      { type: "add", text: "+Starter: 1 seat" },
    ]);
    expect(parseUnifiedDiffLines(undefined)).toEqual([]);
  });

  it("guards keyboard shortcuts when focus is in editable elements and clamps j/k navigation", () => {
    expect(isEditableTarget({ tagName: "INPUT" } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({ tagName: "TEXTAREA" } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({ tagName: "SELECT" } as unknown as EventTarget)).toBe(true);
    expect(
      isEditableTarget({ tagName: "DIV", isContentEditable: true } as unknown as EventTarget),
    ).toBe(true);
    expect(isEditableTarget({ tagName: "BUTTON" } as unknown as EventTarget)).toBe(false);
    expect(isEditableTarget(null)).toBe(false);

    expect(nextFocusedProposalIndex(0, 3, "next")).toBe(1);
    expect(nextFocusedProposalIndex(2, 3, "next")).toBe(2);
    expect(nextFocusedProposalIndex(2, 3, "prev")).toBe(1);
    expect(nextFocusedProposalIndex(0, 3, "prev")).toBe(0);
    expect(nextFocusedProposalIndex(0, 0, "next")).toBe(0);
  });

  it("enforces design system CSS invariants for Morning brief (zero box-shadow, zero gradients, 44px mobile touch targets)", () => {
    const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
    const marker = ".brief-home-banner {";
    const startIdx = css.indexOf(marker);
    expect(startIdx).toBeGreaterThan(-1);
    const briefCss = css.slice(startIdx).replace(/\/\*[\s\S]*?\*\//g, "");

    expect(briefCss).not.toMatch(/box-shadow/i);
    expect(briefCss).not.toMatch(/gradient\s*\(/i);
    expect(briefCss).not.toContain("--text-faint");
    expect(briefCss).toContain("@media (max-width: 860px)");
    expect(briefCss).toContain("min-height: 44px");
  });

  it("wires ApiClient sleep review methods to the documented /api/v1/sleep/* routes", async () => {
    const calls: { url: string; method: string; body?: string }[] = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        ...(typeof init?.body === "string" ? { body: init.body } : {}),
      });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const origFetch = globalThis.fetch;
    globalThis.fetch = mockFetch as typeof fetch;
    try {
      const api = createApiClient({ actor: "human:patryk", baseUrl: "http://localhost:4747" });
      await api.sleepBrief({ status: "pending", kind: "merge", limit: 25 });
      await api.approveSleepProposal("sleep/proposals/1", { edited_body: "Updated" });
      await api.rejectSleepProposal("sleep/proposals/1", { reason: "No" });
      await api.revertSleepProposal("sleep/proposals/1");
      await api.bulkApproveSleepProposals({ only_safe: true });
      await api.runSleep({ dry_run: true });
    } finally {
      globalThis.fetch = origFetch;
    }

    expect(calls).toEqual([
      {
        url: "http://localhost:4747/api/v1/sleep/brief?status=pending&kind=merge&limit=25",
        method: "GET",
      },
      {
        url: "http://localhost:4747/api/v1/sleep/proposals/sleep%2Fproposals%2F1/approve",
        method: "POST",
        body: JSON.stringify({ edited_body: "Updated" }),
      },
      {
        url: "http://localhost:4747/api/v1/sleep/proposals/sleep%2Fproposals%2F1/reject",
        method: "POST",
        body: JSON.stringify({ reason: "No" }),
      },
      {
        url: "http://localhost:4747/api/v1/sleep/proposals/sleep%2Fproposals%2F1/revert",
        method: "POST",
        body: JSON.stringify({}),
      },
      {
        url: "http://localhost:4747/api/v1/sleep/proposals/bulk-approve",
        method: "POST",
        body: JSON.stringify({ only_safe: true }),
      },
      {
        url: "http://localhost:4747/api/v1/sleep/run",
        method: "POST",
        body: JSON.stringify({ dry_run: true }),
      },
    ]);
  });
});
