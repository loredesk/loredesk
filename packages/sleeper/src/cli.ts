#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { LoredeskClientError } from "@loredesk/client";
import { isLoredeskError, openDesk, parseSleepDuration } from "@loredesk/core";
import { SLEEPER_PASSES } from "./passes.js";
import { resolveProviderConfig, SleeperConfigError, SleeperProviderError } from "./provider.js";
import { collectSleeperSecrets, redactSleeperSecrets } from "./redact.js";
import {
  createHttpDeskAdapter,
  createLocalDeskAdapter,
  createSleeperHttpClient,
  DEFAULT_MAX_COST_USD,
  DEFAULT_MAX_ITEMS,
  runSleepCycle,
  type SleeperRunResult,
  startSleeperLoop,
} from "./runner.js";

export interface SleeperCliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env?: Record<string, string | undefined>;
  fetch?: typeof globalThis.fetch;
  signal?: AbortSignal;
}

export function formatSleeperRunReport(result: SleeperRunResult): string {
  const lines: string[] = [];

  if (result.status === "nothing_to_do") {
    lines.push(
      `Sleep skipped: nothing to do (provider=${result.provider}, model=${result.model}).`,
    );
    return `${lines.join("\n")}\n`;
  }

  const modeLabel = result.status === "dry_run" ? "DRY RUN (no changes committed)" : "COMMITTED";
  lines.push(`Loredesk Sleeper — ${modeLabel} (${result.provider}/${result.model})`);
  const metaParts: string[] = [];
  if (result.sleep_id !== undefined) metaParts.push(`sleep=#${result.sleep_id}`);
  if (result.since_change !== undefined) metaParts.push(`since=${result.since_change}`);
  if (result.change_id !== undefined) metaParts.push(`change=${result.change_id}`);
  if (result.report_id !== undefined) metaParts.push(`journal=${result.report_id}`);
  if (metaParts.length > 0) {
    lines.push(metaParts.join("  "));
  }

  if (result.passes.length > 0) {
    lines.push("");
    lines.push("Passes:");
    lines.push("  pass            inspected  proposed  skipped  calls  tokens    duration");
    for (const p of result.passes) {
      const tokens = p.prompt_tokens + p.completion_tokens;
      const name = p.pass.padEnd(15);
      const inspected = String(p.inspected).padStart(9);
      const proposed = String(p.proposed).padStart(9);
      const skipped = String(p.skipped_existing).padStart(8);
      const calls = String(p.llm_calls).padStart(6);
      const tokStr = String(tokens).padStart(7);
      const durStr = `${p.duration_ms}ms`.padStart(10);
      const note = p.skipped_reason ? ` [${p.skipped_reason}]` : "";
      lines.push(
        `  ${name} ${inspected} ${proposed} ${skipped} ${calls} ${tokStr} ${durStr}${note}`,
      );
    }
  }

  if (result.proposals.length > 0) {
    lines.push("");
    lines.push(
      result.status === "dry_run"
        ? `Planned proposals (${result.proposals.length}):`
        : `Proposals (${result.proposals.length}):`,
    );
    for (const op of result.proposals) {
      if (op.op === "propose") {
        const dir = op.merge_from && op.merge_into ? ` (${op.merge_from} -> ${op.merge_into})` : "";
        lines.push(
          `  - [${op.proposal_kind}] ${op.id}${dir} targets=[${op.targets.join(", ")}] — ${op.why}`,
        );
      } else if (op.op === "promote") {
        lines.push(`  - [promote] ${op.id} (draft from scratch) — ${op.why}`);
      }
    }
  } else {
    lines.push("");
    lines.push("Proposals: none");
  }

  if (result.rejected_ops.length > 0) {
    lines.push("");
    lines.push(`Rejected ops (${result.rejected_ops.length}):`);
    for (const rej of result.rejected_ops) {
      lines.push(`  - #${rej.index} [${rej.code}]: ${rej.message}`);
    }
  }

  if (result.conflicts.length > 0) {
    lines.push("");
    lines.push(`Conflicts skipped (${result.conflicts.length}):`);
    for (const c of result.conflicts) {
      lines.push(`  - #${c.op_index} (${c.id})`);
    }
  }

  lines.push("");
  lines.push(
    `Totals: inspected=${result.totals.inspected} proposed=${result.totals.proposed} applied=${result.totals.applied} tokens=${result.totals.total_tokens} est_cost=$${result.totals.estimated_cost_usd.toFixed(4)} duration=${result.totals.duration_ms}ms${result.totals.budget_reached ? " [budget reached]" : ""}`,
  );
  return `${lines.join("\n")}\n`;
}

export function sleeperHelpText(): string {
  return [
    "loredesk-sleeper — Reference sleeper agent for Loredesk",
    "",
    "Usage:",
    "  loredesk-sleeper [options]",
    "",
    "Options:",
    "  --desk, --url <url>           Loredesk server URL (default: LOREDESK_URL or http://127.0.0.1:4747 when --db not set)",
    "  --db <path>                   Run locally against a SQLite database file instead of HTTP",
    "  --as <actor>                  Actor id (default: LOREDESK_ACTOR / LOREDESK_AS / agent:loredesk-sleeper)",
    "  --token <token>               Bearer token (default: LOREDESK_TOKEN)",
    "  --provider <name>             openai | anthropic | openai-compatible | ollama (auto-detected from env)",
    "  --model <id>                  LLM model id (default: provider-specific or LOREDESK_LLM_MODEL)",
    "  --base-url <url>              Custom provider base URL (LOREDESK_LLM_BASE_URL)",
    "  --api-key <key>               LLM API key (prefer env vars: OPENAI_API_KEY, ANTHROPIC_API_KEY, LOREDESK_LLM_API_KEY)",
    `  --focus <passes>              Comma-separated passes (${SLEEPER_PASSES.join(",")})`,
    `  --max-items <n>               Max candidates inspected per pass (default: ${DEFAULT_MAX_ITEMS})`,
    `  --max-cost <usd>              USD ceiling per sleep cycle (default: ${DEFAULT_MAX_COST_USD})`,
    "  --max-tokens <n>              Hard token ceiling per sleep cycle",
    "  --timeout-ms <ms>             Per-request LLM HTTP timeout in ms (1000..300000, default: 30000)",
    "  --max-response-bytes <n>      Max LLM HTTP response size in bytes (default: 524288)",
    "  --rules <path>                House rules Markdown file (e.g. SLEEPER.md)",
    "  --sleep-reads-scratch         Enable opt-in scratchpad promotion when running locally with --db",
    "  --dry-run                     Run all passes and print proposals without committing",
    "  --once                        Run one sleep cycle and exit (default unless --watch or --interval is set)",
    "  --watch                       Poll inbox for sleep.due events continuously",
    "  --interval <duration>         Run on a fixed schedule (e.g. 30m, 6h, 24h)",
    "  --json                        Emit machine-readable JSON output",
    "  -h, --help                    Show this help message",
    "",
  ].join("\n");
}

function parseOptionalNumberFlag(name: string, raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  const value = Number(trimmed);
  if (trimmed === "" || !Number.isFinite(value)) {
    throw new SleeperConfigError("INVALID_CONFIG", `Invalid ${name} value '${raw}'`);
  }
  return value;
}

function parseOptionalIntFlag(name: string, raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new SleeperConfigError(
      "INVALID_CONFIG",
      `Invalid ${name} value '${raw}' (expected positive integer)`,
    );
  }
  return Number.parseInt(trimmed, 10);
}

/**
 * Standalone CLI runner for `loredesk-sleeper`.
 * Never prints unredacted API keys or tokens to stdout or stderr.
 */
export async function runSleeperCli(
  argv: readonly string[],
  io: SleeperCliIo = {
    stdout: (t) => process.stdout.write(t),
    stderr: (t) => process.stderr.write(t),
  },
): Promise<number> {
  const env = io.env ?? process.env;
  let secrets = collectSleeperSecrets({}, env);

  try {
    const { values } = parseArgs({
      args: [...argv],
      allowPositionals: true,
      strict: true,
      options: {
        help: { type: "boolean", short: "h", default: false },
        desk: { type: "string" },
        url: { type: "string" },
        db: { type: "string" },
        as: { type: "string" },
        token: { type: "string" },
        provider: { type: "string" },
        model: { type: "string" },
        "base-url": { type: "string" },
        "api-key": { type: "string" },
        focus: { type: "string" },
        "max-items": { type: "string" },
        "max-cost": { type: "string" },
        "max-tokens": { type: "string" },
        "timeout-ms": { type: "string" },
        "max-response-bytes": { type: "string" },
        rules: { type: "string" },
        "sleep-reads-scratch": { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
        once: { type: "boolean", default: false },
        watch: { type: "boolean", default: false },
        interval: { type: "string" },
        json: { type: "boolean", default: false },
      },
    });

    if (values.help) {
      io.stdout(sleeperHelpText());
      return 0;
    }

    const deskUrl = values.desk ?? values.url ?? env.LOREDESK_URL;
    const token = values.token ?? env.LOREDESK_TOKEN;
    const actor = values.as ?? env.LOREDESK_ACTOR ?? env.LOREDESK_AS ?? "agent:loredesk-sleeper";
    secrets = collectSleeperSecrets(
      {
        apiKey: values["api-key"],
        token,
        baseUrl: values["base-url"],
        deskUrl,
      },
      env,
    );

    const providerOptions = {
      provider: values.provider,
      model: values.model,
      baseUrl: values["base-url"],
      apiKey: values["api-key"],
      timeoutMs: parseOptionalIntFlag("--timeout-ms", values["timeout-ms"]),
      maxResponseBytes: parseOptionalIntFlag("--max-response-bytes", values["max-response-bytes"]),
    };

    // Validate provider config up front before opening DB or network connection.
    resolveProviderConfig(providerOptions, env);

    const maxItems = parseOptionalIntFlag("--max-items", values["max-items"]);
    const maxCostUsd = parseOptionalNumberFlag("--max-cost", values["max-cost"]);
    const maxTokens = parseOptionalIntFlag("--max-tokens", values["max-tokens"]);
    const intervalMs =
      values.interval !== undefined ? parseSleepDuration(values.interval) : undefined;

    let rulesText: string | undefined;
    if (values.rules !== undefined) {
      rulesText = await readFile(values.rules, "utf8");
    }

    const localDbPath = deskUrl === undefined ? values.db : undefined;
    const desk =
      localDbPath !== undefined
        ? await openDesk({
            path: localDbPath,
            sleep: { readsScratch: values["sleep-reads-scratch"] },
          })
        : undefined;

    try {
      const adapter = desk
        ? createLocalDeskAdapter(desk, actor)
        : createHttpDeskAdapter(
            createSleeperHttpClient({
              baseUrl: deskUrl ?? "http://127.0.0.1:4747",
              token,
              actor: token === undefined ? actor : undefined,
              fetch: io.fetch,
              secrets,
            }),
          );

      const cycleOptions = {
        adapter,
        providerOptions,
        env,
        fetch: io.fetch,
        focus: values.focus,
        maxItems,
        maxCostUsd,
        maxTokens,
        dryRun: values["dry-run"],
        rulesText,
        signal: io.signal,
        extraSecrets: secrets,
      };

      const isLoopMode = !values.once && (values.watch || intervalMs !== undefined);
      if (isLoopMode) {
        const handle = startSleeperLoop({
          ...cycleOptions,
          watch: values.watch,
          intervalMs,
          onResult: (result) => {
            if (values.json) {
              io.stdout(`${JSON.stringify(result)}\n`);
            } else {
              io.stdout(formatSleeperRunReport(result));
            }
          },
          onError: (err) => {
            io.stderr(`error: ${redactSleeperSecrets(err.message, secrets)}\n`);
          },
        });
        await handle.done;
        return 0;
      }

      const result = await runSleepCycle(cycleOptions);
      if (values.json) {
        io.stdout(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        io.stdout(formatSleeperRunReport(result));
      }
      return 0;
    } finally {
      await desk?.close();
    }
  } catch (error) {
    const safeMsg = (msg: string) => redactSleeperSecrets(msg, secrets);
    if (
      error instanceof SleeperConfigError ||
      error instanceof SleeperProviderError ||
      isLoredeskError(error) ||
      error instanceof LoredeskClientError
    ) {
      io.stderr(`error [${error.code}]: ${safeMsg(error.message)}\n`);
    } else if (error instanceof Error) {
      io.stderr(`error: ${safeMsg(error.message)}\n`);
    } else {
      io.stderr(`error: ${safeMsg(String(error))}\n`);
    }
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runSleeperCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
