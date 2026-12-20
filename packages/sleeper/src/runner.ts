import { createClient, type LoredeskClient, LoredeskClientError } from "@loredesk/client";
import {
  type Concept,
  type ConceptListItem,
  type Desk,
  isLoredeskError,
  type ListConceptsQuery,
  LoredeskError,
  type SleepApplyInput,
  type SleepApplyResult,
  type SleepBeginInput,
  type SleepBeginResult,
  type SleepConflict,
  type SleepEndInput,
  type SleepEndResult,
  type SleepOp,
  type SleepRejectedOp,
} from "@loredesk/core";
import {
  runSleeperPass,
  SLEEPER_PASSES,
  type SleeperPassName,
  type SleeperPassStats,
} from "./passes.js";
import {
  createLlmProvider,
  type LlmProvider,
  type ResolvedProviderConfig,
  type ResolveProviderOptions,
  resolveProviderConfig,
  SleeperConfigError,
  SleeperProviderError,
} from "./provider.js";
import { collectSleeperSecrets, redactSleeperSecrets, redactSleeperValue } from "./redact.js";

export const DEFAULT_MAX_ITEMS = 25;
export const DEFAULT_MAX_COST_USD = 0.5;
export const DEFAULT_APPLY_BATCH_SIZE = 20;

export interface SleeperDeskAdapter {
  sleepBegin(input?: SleepBeginInput): Promise<SleepBeginResult>;
  sleepApply(input: SleepApplyInput): Promise<SleepApplyResult>;
  sleepEnd(input: SleepEndInput): Promise<SleepEndResult>;
  readConcepts(ids: readonly string[]): Promise<Concept[]>;
  listConcepts(query?: ListConceptsQuery): Promise<ConceptListItem[]>;
  inbox?(input?: {
    since?: number;
    limit?: number;
  }): Promise<{ next_cursor: number; events: { seq: number; kind: string }[] }>;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Wraps `fetch` to enforce `redirect: "error"` on desk HTTP requests so desk
 * bearer tokens are never forwarded across HTTP redirects.
 */
export function createSafeDeskFetch(
  baseFetch: typeof globalThis.fetch = globalThis.fetch,
  secrets: readonly string[] = [],
): typeof globalThis.fetch {
  return async (input, init) => {
    const res = await baseFetch(input, { ...init, redirect: "error" });
    if (REDIRECT_STATUSES.has(res.status)) {
      try {
        await res.body?.cancel();
      } catch {
        // Ignore cancellation error.
      }
      throw new Error(
        redactSleeperSecrets(
          `Refused HTTP ${res.status} redirect from Loredesk server to protect credentials`,
          secrets,
        ),
      );
    }
    return res;
  };
}

/** Creates an adapter backed directly by a local in-process `Desk` instance. */
export function createLocalDeskAdapter(desk: Desk, actor: string): SleeperDeskAdapter {
  return {
    sleepBegin(input) {
      return desk.sleep.begin(actor, input);
    },
    sleepApply(input) {
      return desk.sleep.apply(actor, input);
    },
    sleepEnd(input) {
      return desk.sleep.end(actor, input);
    },
    async readConcepts(ids) {
      const results: Concept[] = [];
      for (let i = 0; i < ids.length; i += 20) {
        const chunk = ids.slice(i, i + 20);
        if (chunk.length === 0) continue;
        const read = await desk.changes.read({ ids: chunk });
        results.push(...read.concepts);
      }
      return results;
    },
    listConcepts(query) {
      return desk.changes.listConcepts(query);
    },
    inbox(input) {
      return desk.inbox.inbox(actor, input);
    },
  };
}

/** Creates an adapter backed by a remote HTTP `LoredeskClient`. */
export function createHttpDeskAdapter(client: LoredeskClient): SleeperDeskAdapter {
  return {
    async sleepBegin(input) {
      return (await client.sleepBegin(input)) as SleepBeginResult;
    },
    async sleepApply(input) {
      return (await client.sleepApply({
        sleep_id: input.sleep_id,
        ops: [...input.ops],
      })) as SleepApplyResult;
    },
    async sleepEnd(input) {
      return (await client.sleepEnd(input)) as SleepEndResult;
    },
    async readConcepts(ids) {
      const results: Concept[] = [];
      for (const id of ids) {
        try {
          const concept = await client.readConcept(id);
          results.push(concept);
        } catch (error) {
          if (error instanceof LoredeskClientError && error.code === "NOT_FOUND") {
            continue;
          }
          throw error;
        }
      }
      return results;
    },
    async listConcepts(query) {
      const list = await client.listConcepts(query);
      return list.concepts;
    },
    async inbox(input) {
      const res = await client.inbox(input);
      return {
        next_cursor: res.next_cursor,
        events: res.events.map((e) => ({ seq: e.seq, kind: e.kind })),
      };
    },
  };
}

/** Helper to construct a redirect-safe `LoredeskClient` for sleeper remote runs. */
export function createSleeperHttpClient(options: {
  baseUrl: string;
  token?: string | undefined;
  actor?: string | undefined;
  fetch?: typeof globalThis.fetch | undefined;
  secrets?: readonly string[] | undefined;
}): LoredeskClient {
  const safeFetch = createSafeDeskFetch(options.fetch ?? globalThis.fetch, options.secrets);
  return createClient({
    baseUrl: options.baseUrl,
    ...(options.token !== undefined ? { token: options.token } : {}),
    ...(options.actor !== undefined ? { actor: options.actor } : {}),
    fetch: safeFetch,
  });
}

const PASS_ALIASES: Record<string, SleeperPassName> = {
  dedupe: "dedupe",
  near_duplicates: "dedupe",
  contradictions: "contradictions",
  contradiction: "contradictions",
  promote: "promote",
  scratch: "promote",
  stale: "stale",
};

export function parseFocusPasses(focus: readonly string[] | string | undefined): SleeperPassName[] {
  if (focus === undefined) return [...SLEEPER_PASSES];
  const rawList =
    typeof focus === "string"
      ? focus
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s !== "")
      : focus.map((s) => s.trim()).filter((s) => s !== "");
  if (rawList.length === 0) return [...SLEEPER_PASSES];
  const out: SleeperPassName[] = [];
  const seen = new Set<SleeperPassName>();
  for (const item of rawList) {
    const mapped = PASS_ALIASES[item.toLowerCase()];
    if (!mapped) {
      throw new SleeperConfigError(
        "INVALID_CONFIG",
        `Unknown focus pass '${item}' (expected comma-separated list of: ${SLEEPER_PASSES.join(", ")})`,
      );
    }
    if (!seen.has(mapped)) {
      seen.add(mapped);
      out.push(mapped);
    }
  }
  return out;
}

export interface RunSleepCycleOptions {
  adapter: SleeperDeskAdapter;
  provider?: LlmProvider | undefined;
  providerOptions?: ResolveProviderOptions | undefined;
  env?: Record<string, string | undefined> | undefined;
  fetch?: typeof globalThis.fetch | undefined;
  focus?: readonly string[] | string | undefined;
  maxItems?: number | undefined;
  maxCostUsd?: number | undefined;
  maxTokens?: number | undefined;
  maxOps?: number | undefined;
  leaseSeconds?: number | undefined;
  dryRun?: boolean | undefined;
  rulesText?: string | undefined;
  signal?: AbortSignal | undefined;
  extraSecrets?: readonly string[] | undefined;
}

export interface SleeperTotals {
  inspected: number;
  proposed: number;
  skipped_existing: number;
  staged: number;
  rejected: number;
  applied: number;
  llm_calls: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  estimated_cost_usd: number;
  duration_ms: number;
  budget_reached: boolean;
}

export interface SleeperRunResult {
  status: "committed" | "dry_run" | "nothing_to_do";
  provider: string;
  model: string;
  sleep_id?: number;
  since_change?: string;
  change_id?: string;
  report_id?: string;
  reads_scratch?: boolean;
  passes: SleeperPassStats[];
  totals: SleeperTotals;
  proposals: SleepOp[];
  rejected_ops: SleepRejectedOp[];
  conflicts: SleepConflict[];
}

function validateOptionalPositiveNumber(
  value: number | undefined,
  label: string,
  allowZero = false,
): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    (allowZero ? value < 0 : value <= 0)
  ) {
    throw new SleeperConfigError(
      "INVALID_CONFIG",
      `Invalid ${label}: expected a ${allowZero ? "non-negative" : "positive"} number (got ${String(value)})`,
    );
  }
  return value;
}

function getErrorCode(error: unknown): string | undefined {
  if (isLoredeskError(error)) return error.code;
  if (error instanceof LoredeskClientError) return error.code;
  if (error instanceof SleeperProviderError || error instanceof SleeperConfigError) {
    return error.code;
  }
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

function scrubError(error: unknown, secrets: readonly string[]): Error {
  if (error instanceof SleeperProviderError) {
    return new SleeperProviderError(
      error.code,
      redactSleeperSecrets(error.message, secrets),
      error.status,
    );
  }
  if (error instanceof SleeperConfigError) {
    return new SleeperConfigError(error.code, redactSleeperSecrets(error.message, secrets));
  }
  if (isLoredeskError(error)) {
    return new LoredeskError(error.code, redactSleeperSecrets(error.message, secrets));
  }
  if (error instanceof LoredeskClientError) {
    return new LoredeskClientError(
      error.status,
      error.code,
      redactSleeperSecrets(error.message, secrets),
    );
  }
  if (error instanceof Error) {
    const scrubbed = new Error(redactSleeperSecrets(error.message, secrets));
    scrubbed.name = error.name;
    return scrubbed;
  }
  return new Error(redactSleeperSecrets(String(error), secrets));
}

function buildDreamJournalSummary(params: {
  provider: string;
  model: string;
  passes: readonly SleeperPassStats[];
  proposals: readonly SleepOp[];
  totals: SleeperTotals;
  secrets: readonly string[];
}): string {
  const lines: string[] = [
    `loredesk-sleeper consolidated desk using ${params.provider}/${params.model}.`,
    "",
    "### Pass summary",
    "",
    "| Pass | Inspected | Proposed | Skipped (existing) | LLM calls | Tokens |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const p of params.passes) {
    const tokens = p.prompt_tokens + p.completion_tokens;
    const note = p.skipped_reason ? ` (${p.skipped_reason})` : "";
    lines.push(
      `| ${p.pass}${note} | ${p.inspected} | ${p.proposed} | ${p.skipped_existing} | ${p.llm_calls} | ${tokens} |`,
    );
  }
  lines.push(
    "",
    `Totals: ${params.totals.proposed} proposed, ${params.totals.total_tokens} tokens, est. $${params.totals.estimated_cost_usd.toFixed(4)} USD.`,
  );
  if (params.totals.budget_reached) {
    lines.push("", "_Note: budget limit reached; remaining passes were skipped._");
  }
  const top = params.proposals.slice(0, 5);
  if (top.length > 0) {
    lines.push("", "### Top proposals", "");
    for (const op of top) {
      if (op.op === "propose") {
        lines.push(`- [${op.proposal_kind}] \`${op.id}\` — ${op.why}`);
      } else if (op.op === "promote") {
        lines.push(`- [promote] \`${op.id}\` — ${op.why}`);
      }
    }
  }
  return redactSleeperSecrets(lines.join("\n"), params.secrets);
}

/**
 * Executes one complete, atomic sleep cycle against a local or remote Loredesk desk.
 * - Validates provider config BEFORE opening a sleep cycle.
 * - Never modifies existing published/verified concepts (only emits draft proposals & promotions).
 * - Aborts cleanly (`commit: false`) on dry-run or on any mid-run error so the lease is released
 *   and the desk remains 100% unchanged.
 */
export async function runSleepCycle(options: RunSleepCycleOptions): Promise<SleeperRunResult> {
  const startedAt = Date.now();
  const env = options.env ?? process.env;
  const secrets = [
    ...collectSleeperSecrets(
      {
        apiKey: options.providerOptions?.apiKey,
        baseUrl: options.providerOptions?.baseUrl,
      },
      env,
    ),
    ...(options.extraSecrets ?? []),
  ];

  // 1. Validate provider config & options BEFORE touching the desk.
  let provider: LlmProvider;
  let resolvedConfig: ResolvedProviderConfig;
  if (options.provider !== undefined) {
    provider = options.provider;
    resolvedConfig = options.provider.config;
  } else {
    resolvedConfig = resolveProviderConfig(options.providerOptions ?? {}, env);
    provider = createLlmProvider(resolvedConfig, {
      ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
      secrets,
    });
  }
  if (resolvedConfig.apiKey) {
    secrets.push(resolvedConfig.apiKey);
  }

  const passesToRun = parseFocusPasses(options.focus);
  const maxItemsRaw = validateOptionalPositiveNumber(options.maxItems, "maxItems");
  const maxItems =
    maxItemsRaw !== undefined
      ? Math.min(Math.max(Math.trunc(maxItemsRaw), 1), 200)
      : DEFAULT_MAX_ITEMS;
  const maxCostUsd =
    validateOptionalPositiveNumber(options.maxCostUsd, "maxCostUsd", true) ?? DEFAULT_MAX_COST_USD;
  const maxTokens = validateOptionalPositiveNumber(options.maxTokens, "maxTokens");
  const maxOpsOverride = validateOptionalPositiveNumber(options.maxOps, "maxOps");
  const leaseSeconds = validateOptionalPositiveNumber(options.leaseSeconds, "leaseSeconds");

  // 2. Open sleep cycle.
  let begun: SleepBeginResult;
  try {
    begun = await options.adapter.sleepBegin({
      max_candidates: maxItems,
      ...(leaseSeconds !== undefined ? { lease_seconds: Math.trunc(leaseSeconds) } : {}),
    });
  } catch (error) {
    if (getErrorCode(error) === "NOTHING_TO_DO") {
      return {
        status: "nothing_to_do",
        provider: resolvedConfig.provider,
        model: resolvedConfig.model,
        passes: [],
        totals: {
          inspected: 0,
          proposed: 0,
          skipped_existing: 0,
          staged: 0,
          rejected: 0,
          applied: 0,
          llm_calls: 0,
          prompt_tokens: 0,
          completion_tokens: 0,
          total_tokens: 0,
          estimated_cost_usd: 0,
          duration_ms: Date.now() - startedAt,
          budget_reached: false,
        },
        proposals: [],
        rejected_ops: [],
        conflicts: [],
      };
    }
    throw scrubError(error, secrets);
  }

  // 3. Run passes inside try/catch so any failure aborts the sleep and releases the lease.
  try {
    const [existingProposals, existingConcepts] = await Promise.all([
      options.adapter.listConcepts({ under: "sleep/proposals", status: "draft", limit: 500 }),
      options.adapter.listConcepts({ limit: 500 }),
    ]);

    const existingProposalIds = new Set<string>(existingProposals.map((c) => c.id));
    for (const c of existingConcepts) {
      if (c.id.startsWith("sleep/proposals/")) {
        existingProposalIds.add(c.id);
      }
    }
    const existingConceptIds = new Set<string>(existingConcepts.map((c) => c.id));

    const opsCap =
      maxOpsOverride !== undefined
        ? Math.min(Math.trunc(maxOpsOverride), begun.limits.max_ops)
        : begun.limits.max_ops;

    let cumulativeTokens = 0;
    let cumulativeCostUsd = 0;
    let budgetReached = false;

    const plannedOps: SleepOp[] = [];
    const passStats: SleeperPassStats[] = [];
    const seenProposalIds = new Set<string>();
    const seenPromoteIds = new Set<string>();
    const seenPromoteRefs = new Set<string>();

    const isTokenOrCostBudgetExceeded = (): boolean => {
      if (maxTokens !== undefined && cumulativeTokens >= maxTokens) {
        budgetReached = true;
        return true;
      }
      if (cumulativeCostUsd >= maxCostUsd) {
        budgetReached = true;
        return true;
      }
      return false;
    };

    const remainingOpsBudget = (): number => {
      const rem = Math.max(0, opsCap - plannedOps.length);
      if (rem === 0) budgetReached = true;
      return rem;
    };

    for (const pass of passesToRun) {
      const result = await runSleeperPass(pass, {
        provider,
        packet: begun.packet,
        readsScratch: begun.reads_scratch,
        maxItems,
        rulesText: options.rulesText,
        signal: options.signal,
        secrets,
        existingProposalIds,
        existingConceptIds,
        seenProposalIds,
        seenPromoteIds,
        seenPromoteRefs,
        readConcepts: (ids) => options.adapter.readConcepts(ids),
        listPublishedConcepts: (limit) =>
          options.adapter.listConcepts({ status: "published", limit: Math.min(limit, 500) }),
        remainingOpsBudget,
        isTokenOrCostBudgetExceeded,
        recordUsage: (usage) => {
          cumulativeTokens += usage.prompt_tokens + usage.completion_tokens;
          cumulativeCostUsd =
            Math.round((cumulativeCostUsd + usage.estimated_cost_usd) * 1_000_000) / 1_000_000;
          if (
            (maxTokens !== undefined && cumulativeTokens >= maxTokens) ||
            cumulativeCostUsd >= maxCostUsd
          ) {
            budgetReached = true;
          }
        },
      });
      passStats.push(result.stats);
      plannedOps.push(...result.ops);
    }

    const totals: SleeperTotals = {
      inspected: passStats.reduce((sum, s) => sum + s.inspected, 0),
      proposed: plannedOps.length,
      skipped_existing: passStats.reduce((sum, s) => sum + s.skipped_existing, 0),
      staged: 0,
      rejected: 0,
      applied: 0,
      llm_calls: passStats.reduce((sum, s) => sum + s.llm_calls, 0),
      prompt_tokens: passStats.reduce((sum, s) => sum + s.prompt_tokens, 0),
      completion_tokens: passStats.reduce((sum, s) => sum + s.completion_tokens, 0),
      total_tokens: cumulativeTokens,
      estimated_cost_usd: cumulativeCostUsd,
      duration_ms: Date.now() - startedAt,
      budget_reached: budgetReached,
    };

    if (options.dryRun) {
      await options.adapter.sleepEnd({
        sleep_id: begun.sleep_id,
        commit: false,
        summary: "Dry run — no changes committed.",
      });
      totals.duration_ms = Date.now() - startedAt;
      return redactSleeperValue(
        {
          status: "dry_run",
          provider: resolvedConfig.provider,
          model: resolvedConfig.model,
          sleep_id: begun.sleep_id,
          since_change: begun.since_change,
          reads_scratch: begun.reads_scratch,
          passes: passStats,
          totals,
          proposals: plannedOps,
          rejected_ops: [],
          conflicts: [],
        },
        secrets,
      );
    }

    const rejectedOps: SleepRejectedOp[] = [];
    for (let i = 0; i < plannedOps.length; i += DEFAULT_APPLY_BATCH_SIZE) {
      const batch = plannedOps.slice(i, i + DEFAULT_APPLY_BATCH_SIZE);
      if (batch.length === 0) continue;
      const appliedBatch = await options.adapter.sleepApply({
        sleep_id: begun.sleep_id,
        ops: batch,
      });
      totals.staged += appliedBatch.staged;
      totals.rejected += appliedBatch.rejected.length;
      for (const rej of appliedBatch.rejected) {
        rejectedOps.push({
          ...rej,
          index: i + rej.index,
        });
      }
    }

    const summary = buildDreamJournalSummary({
      provider: resolvedConfig.provider,
      model: resolvedConfig.model,
      passes: passStats,
      proposals: plannedOps,
      totals,
      secrets,
    });

    const ended = await options.adapter.sleepEnd({
      sleep_id: begun.sleep_id,
      commit: true,
      summary,
    });

    totals.applied = ended.applied;
    totals.duration_ms = Date.now() - startedAt;

    return redactSleeperValue(
      {
        status: "committed",
        provider: resolvedConfig.provider,
        model: resolvedConfig.model,
        sleep_id: begun.sleep_id,
        since_change: begun.since_change,
        ...(ended.change_id !== undefined ? { change_id: ended.change_id } : {}),
        ...(ended.report_id !== undefined ? { report_id: ended.report_id } : {}),
        reads_scratch: begun.reads_scratch,
        passes: passStats,
        totals,
        proposals: plannedOps,
        rejected_ops: rejectedOps,
        conflicts: ended.conflicts,
      },
      secrets,
    );
  } catch (error) {
    const scrubbed = scrubError(error, secrets);
    try {
      await options.adapter.sleepEnd({
        sleep_id: begun.sleep_id,
        commit: false,
        summary: redactSleeperSecrets(`Aborted due to sleeper error: ${scrubbed.message}`, secrets),
      });
    } catch {
      // Swallow secondary abort errors so the original root cause is surfaced cleanly.
    }
    throw scrubbed;
  }
}

export interface SleeperLoopOptions extends RunSleepCycleOptions {
  /** Run periodically on a fixed interval in milliseconds (e.g. 60_000). */
  intervalMs?: number | undefined;
  /** Poll inbox for `sleep.due` events (uses `pollMs`, default 5_000). */
  watch?: boolean | undefined;
  /** Poll interval in milliseconds for `--watch` mode (default 5_000). */
  pollMs?: number | undefined;
  /** Run one cycle immediately on start when using interval mode (default true). */
  runImmediately?: boolean | undefined;
  onResult?: ((result: SleeperRunResult) => void) | undefined;
  onError?: ((error: Error) => void) | undefined;
}

export interface SleeperLoopHandle {
  stop(): Promise<void>;
  readonly done: Promise<void>;
}

/**
 * Scheduled local runner supporting interval-based or inbox `sleep.due` polling
 * with non-overlapping execution and clean `AbortSignal` / `stop()` shutdown.
 */
export function startSleeperLoop(options: SleeperLoopOptions): SleeperLoopHandle {
  const controller = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;

  const useWatch = options.watch === true || options.intervalMs === undefined;
  const pollMs = Math.max(250, Math.trunc(options.pollMs ?? 5_000));
  const intervalMs =
    options.intervalMs !== undefined ? Math.max(250, Math.trunc(options.intervalMs)) : pollMs;

  let running = false;
  let inboxCursor = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const executeOnce = async (): Promise<void> => {
    if (running || signal.aborted) return;
    running = true;
    try {
      const result = await runSleepCycle({ ...options, signal });
      options.onResult?.(result);
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      options.onError?.(err);
    } finally {
      running = false;
    }
  };

  const tick = async (): Promise<void> => {
    if (signal.aborted) {
      resolveDone();
      return;
    }
    if (!running) {
      if (useWatch && options.adapter.inbox) {
        try {
          const inbox = await options.adapter.inbox({ since: inboxCursor, limit: 50 });
          inboxCursor = inbox.next_cursor;
          const hasSleepDue = inbox.events.some((e) => e.kind === "sleep.due");
          if (hasSleepDue) {
            await executeOnce();
          }
        } catch (error) {
          const err = error instanceof Error ? error : new Error(String(error));
          options.onError?.(err);
        }
      } else {
        await executeOnce();
      }
    }
    if (signal.aborted) {
      resolveDone();
      return;
    }
    timer = setTimeout(
      () => {
        void tick();
      },
      useWatch ? pollMs : intervalMs,
    );
  };

  const onAbort = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    resolveDone();
  };
  signal.addEventListener("abort", onAbort, { once: true });

  if (!useWatch && options.runImmediately !== false) {
    void tick();
  } else if (useWatch) {
    void tick();
  } else {
    timer = setTimeout(() => {
      void tick();
    }, intervalMs);
  }

  return {
    async stop() {
      controller.abort();
      await done;
    },
    done,
  };
}
