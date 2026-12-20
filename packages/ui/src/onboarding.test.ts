import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiClient } from "./lib/api.js";
import {
  copyTextToClipboard,
  IMPORT_COMMAND_VARIANTS,
  ONBOARDING_DISMISSED_KEY,
  readOnboardingDismissed,
  resolveOnboardingViewState,
  writeOnboardingDismissed,
} from "./lib/onboarding.js";
import type { OrientGettingStarted, OrientOutput } from "./lib/types.js";

const stylesPath = join(dirname(fileURLToPath(import.meta.url)), "styles.css");

function makeOrient(gettingStarted?: OrientGettingStarted): OrientOutput {
  const base: OrientOutput = {
    actor: "human:local",
    sections: [],
    my_open_tasks: [],
    waiting_on: [],
    inbox_cursor: 0,
    recent_changes: [],
  };
  if (gettingStarted !== undefined) {
    base.getting_started = gettingStarted;
  }
  return base;
}

function makeGettingStarted(overrides: Partial<OrientGettingStarted> = {}): OrientGettingStarted {
  const connectedAgents = overrides.connected_agents ?? 0;
  const totalConcepts = overrides.total_concepts ?? 0;
  return {
    connected_agents: connectedAgents,
    connected_agent_ids: overrides.connected_agent_ids ?? [],
    imported_docs: overrides.imported_docs ?? 0,
    total_concepts: totalConcepts,
    open_blockers: overrides.open_blockers ?? 0,
    steps: overrides.steps ?? {
      connect_agent: connectedAgents > 0,
      import_docs: totalConcepts > 0,
    },
    next_step: overrides.next_step ?? {
      id: connectedAgents === 0 ? "connect_agent" : "import_docs",
      label:
        connectedAgents === 0 ? "Connect local AI agents" : "Import existing docs or repo rules",
      command:
        connectedAgents === 0
          ? "npx loredesk connect"
          : "npx loredesk import --from markdown ./docs",
      hint: "Hint",
    },
  };
}

function extractMediaBlock(css: string, mediaQuery: string): string {
  const marker = `@media ${mediaQuery}`;
  const startIdx = css.indexOf(marker);
  if (startIdx === -1) return "";
  const openBrace = css.indexOf("{", startIdx);
  if (openBrace === -1) return "";

  let depth = 0;
  for (let i = openBrace; i < css.length; i++) {
    const ch = css[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return css.slice(openBrace + 1, i);
      }
    }
  }
  return "";
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("first-run onboarding view state resolution", () => {
  it("resolves empty, partial_no_docs, partial_no_agents, and ready states accurately", () => {
    expect(
      resolveOnboardingViewState(
        makeOrient(makeGettingStarted({ connected_agents: 0, total_concepts: 0 })),
        { readOnly: false, dismissed: false },
      ),
    ).toBe("empty");

    expect(
      resolveOnboardingViewState(
        makeOrient(
          makeGettingStarted({
            connected_agents: 2,
            connected_agent_ids: ["agent:claude-code", "agent:cursor"],
            total_concepts: 0,
          }),
        ),
        { readOnly: false, dismissed: false },
      ),
    ).toBe("partial_no_docs");

    expect(
      resolveOnboardingViewState(
        makeOrient(makeGettingStarted({ connected_agents: 0, total_concepts: 5 })),
        { readOnly: false, dismissed: false },
      ),
    ).toBe("partial_no_agents");

    expect(
      resolveOnboardingViewState(
        makeOrient(makeGettingStarted({ connected_agents: 1, total_concepts: 3 })),
        { readOnly: false, dismissed: false },
      ),
    ).toBe("ready");

    // Mature desk (getting_started omitted)
    expect(resolveOnboardingViewState(makeOrient(), { readOnly: false, dismissed: false })).toBe(
      "ready",
    );

    // Loading / error (orient null)
    expect(resolveOnboardingViewState(null, { readOnly: false, dismissed: false })).toBe("ready");
  });

  it("forces ready state when dismissed or in public readOnly mode", () => {
    const emptyOrient = makeOrient(makeGettingStarted({ connected_agents: 0, total_concepts: 0 }));
    expect(resolveOnboardingViewState(emptyOrient, { readOnly: true, dismissed: false })).toBe(
      "ready",
    );
    expect(resolveOnboardingViewState(emptyOrient, { readOnly: false, dismissed: true })).toBe(
      "ready",
    );
    expect(resolveOnboardingViewState(emptyOrient, { readOnly: true, dismissed: true })).toBe(
      "ready",
    );
  });

  it("reads and writes dismissed state safely with localStorage key", () => {
    expect(ONBOARDING_DISMISSED_KEY).toBe("loredesk.onboarding.dismissed");
    const store = new Map<string, string>();
    const fakeStorage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
    };

    expect(readOnboardingDismissed(fakeStorage)).toBe(false);
    writeOnboardingDismissed(true, fakeStorage);
    expect(store.get(ONBOARDING_DISMISSED_KEY)).toBe("1");
    expect(readOnboardingDismissed(fakeStorage)).toBe(true);
    writeOnboardingDismissed(false, fakeStorage);
    expect(store.has(ONBOARDING_DISMISSED_KEY)).toBe(false);
    expect(readOnboardingDismissed(fakeStorage)).toBe(false);

    // Handles storage throwing errors gracefully
    const brokenStorage = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
      removeItem: () => {
        throw new Error("denied");
      },
    };
    expect(readOnboardingDismissed(brokenStorage)).toBe(false);
    expect(() => writeOnboardingDismissed(true, brokenStorage)).not.toThrow();
  });

  it("exposes the three import command variants matching the design spec", () => {
    expect(IMPORT_COMMAND_VARIANTS).toEqual([
      {
        key: "markdown",
        label: "Markdown",
        command: "npx loredesk import --from markdown ./docs",
      },
      {
        key: "agents",
        label: "CLAUDE.md",
        command: "npx loredesk import --from agents-md",
      },
      {
        key: "github",
        label: "GitHub issues",
        command: "npx loredesk import --from github owner/repo",
      },
    ]);
  });

  it("copies text via navigator.clipboard.writeText when available", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    try {
      const ok = await copyTextToClipboard("npx loredesk connect");
      expect(ok).toBe(true);
      expect(writeText).toHaveBeenCalledWith("npx loredesk connect");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("api.subscribeEvents SSE client", () => {
  it("sends auth headers, triggers onEvent on SSE data frames, ignores comments, and aborts cleanly on unsubscribe", async () => {
    const originalFetch = globalThis.fetch;
    const encoder = new TextEncoder();
    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    let capturedSignal: AbortSignal | undefined;
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    let cancelled = false;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      capturedHeaders = (init?.headers as Record<string, string>) ?? {};
      capturedSignal = init?.signal ?? undefined;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as typeof globalThis.fetch;

    try {
      const api = createApiClient({
        token: "ld_test_token",
        baseUrl: "http://127.0.0.1:4747",
      });
      const onEvent = vi.fn();
      const onError = vi.fn();
      const unsubscribe = api.subscribeEvents({
        types: ["concept.written", "task.*"],
        onEvent,
        onError,
      });

      // Wait a tick for fetch to start
      await new Promise((r) => setTimeout(r, 15));
      expect(capturedUrl).toBe(
        "http://127.0.0.1:4747/api/v1/events/stream?types=concept.written%2Ctask.*",
      );
      expect(capturedHeaders.authorization).toBe("Bearer ld_test_token");
      expect(capturedHeaders["x-loredesk-actor"]).toBeUndefined();
      expect(capturedHeaders.accept).toBe("text/event-stream");
      expect(capturedSignal?.aborted).toBe(false);

      // Keepalive comment does not trigger onEvent
      streamController?.enqueue(encoder.encode(": keepalive\n\n"));
      await new Promise((r) => setTimeout(r, 15));
      expect(onEvent).toHaveBeenCalledTimes(0);

      // SSE data frame triggers onEvent
      streamController?.enqueue(
        encoder.encode('id: 1\nevent: concept.written\ndata: {"seq":1}\n\n'),
      );
      await new Promise((r) => setTimeout(r, 15));
      expect(onEvent).toHaveBeenCalledTimes(1);

      // Unsubscribe aborts signal and cancels stream reader cleanly without triggering onError
      unsubscribe();
      await new Promise((r) => setTimeout(r, 15));
      expect(capturedSignal?.aborted).toBe(true);
      expect(cancelled).toBe(true);
      expect(onError).not.toHaveBeenCalled();

      // Local actor header mode sends x-loredesk-actor
      const localApi = createApiClient({
        actor: "human:local",
        baseUrl: "http://127.0.0.1:4747",
      });
      const unsubLocal = localApi.subscribeEvents({ onEvent: () => {} });
      await new Promise((r) => setTimeout(r, 15));
      expect(capturedHeaders["x-loredesk-actor"]).toBe("human:local");
      expect(capturedHeaders.authorization).toBeUndefined();
      unsubLocal();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("first-run onboarding CSS hygiene contract", () => {
  const css = readFileSync(stylesPath, "utf8");
  const sectionStart = css.indexOf("First-Run Onboarding (#153)");
  const mediaStart = css.indexOf("@media (max-width: 1080px)", sectionStart);
  const onboardingDesktopCss =
    sectionStart !== -1 && mediaStart !== -1 ? css.slice(sectionStart, mediaStart) : "";
  const mobileBlock = extractMediaBlock(css, "(max-width: 860px)");

  it("defines all onboarding desktop classes with zero box-shadow and zero gradients", () => {
    expect(onboardingDesktopCss.length).toBeGreaterThan(0);
    for (const cls of [
      ".onboarding-card",
      ".onboarding-header",
      ".onboarding-status-strip",
      ".onboarding-steps",
      ".onboarding-step",
      ".onboarding-step--active",
      ".onboarding-step--done",
      ".cmd-variants",
      ".cmd-variant-btn",
      ".cmd-box",
      ".cmd-code",
      ".cmd-copy-btn",
      ".onboarding-footer",
      ".onboarding-banner",
    ]) {
      expect(onboardingDesktopCss).toContain(cls);
    }

    expect(onboardingDesktopCss).not.toMatch(/box-shadow\s*:/i);
    expect(onboardingDesktopCss).not.toMatch(/gradient\s*\(/i);
    expect(onboardingDesktopCss).toContain('[data-theme="dark"]');
  });

  it("includes mobile @media (max-width: 860px) responsive rules for onboarding without shadows or gradients", () => {
    expect(mobileBlock).toContain(".onboarding-card");
    expect(mobileBlock).toContain(".cmd-box");
    expect(mobileBlock).toContain(".cmd-copy-btn");
    expect(mobileBlock).toContain(".onboarding-banner");
    expect(mobileBlock).toContain(".onboarding-banner-dismiss");
    expect(mobileBlock).not.toMatch(/box-shadow\s*:/i);
    expect(mobileBlock).not.toMatch(/gradient\s*\(/i);
  });
});
