import { createHash } from "node:crypto";
import {
  type Concept,
  type ConceptListItem,
  type DreamPacket,
  isValidConceptId,
  type SleepOp,
  type SleepPromoteOp,
  type SleepProposalKind,
  type SleepProposeOp,
} from "@loredesk/core";
import { type LlmProvider, SleeperProviderError } from "./provider.js";
import { redactSleeperSecrets } from "./redact.js";

export const SLEEPER_PASSES = ["dedupe", "contradictions", "promote", "stale"] as const;
export type SleeperPassName = (typeof SLEEPER_PASSES)[number];

export interface SleeperPassStats {
  pass: SleeperPassName;
  inspected: number;
  proposed: number;
  skipped_existing: number;
  llm_calls: number;
  prompt_tokens: number;
  completion_tokens: number;
  estimated_cost_usd: number;
  duration_ms: number;
  skipped_reason?: string;
}

export interface PassExecutionContext {
  provider: LlmProvider;
  packet: DreamPacket;
  readsScratch: boolean;
  maxItems: number;
  rulesText?: string | undefined;
  signal?: AbortSignal | undefined;
  secrets: readonly string[];
  existingProposalIds: ReadonlySet<string>;
  existingConceptIds: ReadonlySet<string>;
  seenProposalIds: Set<string>;
  seenPromoteIds: Set<string>;
  seenPromoteRefs: Set<string>;
  readConcepts: (ids: readonly string[]) => Promise<Concept[]>;
  listPublishedConcepts: (limit: number) => Promise<ConceptListItem[]>;
  remainingOpsBudget: () => number;
  isTokenOrCostBudgetExceeded: () => boolean;
  recordUsage: (usage: {
    prompt_tokens: number;
    completion_tokens: number;
    estimated_cost_usd: number;
  }) => void;
}

export interface PassExecutionResult {
  stats: SleeperPassStats;
  ops: SleepOp[];
}

const MAX_CONCEPT_BODY_PROMPT_CHARS = 1800;

export function deterministicProposalId(
  kind: SleepProposalKind,
  targets: readonly string[],
): string {
  const normalized = [...new Set(targets)].sort();
  const key = kind === "stale" ? (normalized[0] ?? "") : normalized.join("\0");
  const digest = createHash("sha256").update(key).digest("hex").slice(0, 12);
  return `sleep/proposals/${kind}-${digest}`;
}

/**
 * Parses a JSON object from an LLM completion, stripping an optional single Markdown
 * code fence (` ```json ... ``` `). Throws `PROVIDER_INVALID_RESPONSE` on malformed JSON
 * or non-object payloads so the sleep cycle aborts cleanly.
 */
export function parseStrictJsonObject(
  rawContent: string,
  secrets: readonly string[] = [],
): Record<string, unknown> {
  let text = rawContent.trim();
  const fenceMatch = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i.exec(text);
  if (fenceMatch?.[1] !== undefined) {
    text = fenceMatch[1].trim();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new SleeperProviderError(
      "PROVIDER_INVALID_RESPONSE",
      redactSleeperSecrets("LLM returned malformed JSON output", secrets),
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SleeperProviderError(
      "PROVIDER_INVALID_RESPONSE",
      "LLM JSON output must be a top-level object",
    );
  }
  return parsed as Record<string, unknown>;
}

function isEligibleKnowledgeConcept(id: string, type?: string, status?: string): boolean {
  if (id.startsWith("sleep/")) return false;
  if (id.startsWith("tasks/")) return false;
  if (type === "Task" || type === "SleepReport" || type === "SleepProposal") return false;
  if (status === "draft" || status === "archived") return false;
  return true;
}

function formatConceptForPrompt(concept: Concept): string {
  const body =
    concept.body.length > MAX_CONCEPT_BODY_PROMPT_CHARS
      ? `${concept.body.slice(0, MAX_CONCEPT_BODY_PROMPT_CHARS)}\n...[truncated]`
      : concept.body;
  return JSON.stringify({
    id: concept.id,
    type: concept.type,
    title: concept.title ?? "",
    tags: concept.tags,
    updated_at: concept.updated_at,
    body,
  });
}

function withRules(baseSystem: string, rulesText?: string): string {
  if (!rulesText || rulesText.trim() === "") return baseSystem;
  return `${baseSystem}\n\nHouse rules (follow strictly):\n${rulesText.trim()}`;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item.trim() !== "") {
      out.push(item.trim());
    }
  }
  return out;
}

function createEmptyStats(pass: SleeperPassName): SleeperPassStats {
  return {
    pass,
    inspected: 0,
    proposed: 0,
    skipped_existing: 0,
    llm_calls: 0,
    prompt_tokens: 0,
    completion_tokens: 0,
    estimated_cost_usd: 0,
    duration_ms: 0,
  };
}

function formatDedupeProposalBody(params: {
  mergeFrom: string;
  mergeInto: string;
  rationale: string;
  proposedBody?: string | undefined;
}): string {
  const lines = [
    `# Deduplication Proposal: merge \`${params.mergeFrom}\` into \`${params.mergeInto}\``,
    "",
    "## Summary",
    "",
    params.rationale,
    "",
    "## Proposed merge direction",
    "",
    `- **Merge from (archive after review):** \`${params.mergeFrom}\``,
    `- **Merge into (canonical target):** \`${params.mergeInto}\``,
  ];
  if (params.proposedBody) {
    lines.push("", "## Proposed merged body", "", params.proposedBody);
  }
  lines.push(
    "",
    "_Generated by loredesk-sleeper as a draft proposal. No existing concepts were modified._",
  );
  return lines.join("\n");
}

function formatContradictionProposalBody(params: {
  targets: readonly string[];
  summary: string;
  resolution?: string | undefined;
}): string {
  const lines = [
    "# Contradiction Review Proposal",
    "",
    "## Conflicting concepts",
    "",
    ...params.targets.map((id) => `- \`${id}\``),
    "",
    "## Conflict summary",
    "",
    params.summary,
  ];
  if (params.resolution) {
    lines.push("", "## Suggested resolution", "", params.resolution);
  }
  lines.push(
    "",
    "_Generated by loredesk-sleeper as a draft proposal. No existing concepts were modified._",
  );
  return lines.join("\n");
}

function formatStaleProposalBody(params: {
  target: string;
  rationale: string;
  suggestedAction?: string | undefined;
  proposedTags: readonly string[];
}): string {
  const lines = [
    `# Stale Concept Review: \`${params.target}\``,
    "",
    "## Why this concept looks stale",
    "",
    params.rationale,
  ];
  if (params.suggestedAction) {
    lines.push("", "## Suggested action", "", params.suggestedAction);
  }
  lines.push(
    "",
    "## Suggested tags",
    "",
    params.proposedTags.map((t) => `\`${t}\``).join(", "),
    "",
    "_Generated by loredesk-sleeper as a draft proposal. No existing concepts were modified._",
  );
  return lines.join("\n");
}

async function runDedupePass(ctx: PassExecutionContext): Promise<PassExecutionResult> {
  const startedAt = Date.now();
  const stats = createEmptyStats("dedupe");
  const ops: SleepOp[] = [];

  if (ctx.remainingOpsBudget() <= 0 || ctx.isTokenOrCostBudgetExceeded()) {
    stats.skipped_reason = "budget_reached";
    stats.duration_ms = Date.now() - startedAt;
    return { stats, ops };
  }

  const candidateIds: string[] = [];
  const seenIds = new Set<string>();
  const addId = (id: string) => {
    if (seenIds.has(id) || candidateIds.length >= ctx.maxItems) return;
    if (!isEligibleKnowledgeConcept(id)) return;
    seenIds.add(id);
    candidateIds.push(id);
  };

  const nearDupHints: { a: string; b: string; similarity: number }[] = [];
  for (const pair of ctx.packet.near_duplicates) {
    if (pair.a_draft || pair.b_draft) continue;
    if (!isEligibleKnowledgeConcept(pair.a) || !isEligibleKnowledgeConcept(pair.b)) continue;
    nearDupHints.push({ a: pair.a, b: pair.b, similarity: pair.similarity });
    addId(pair.a);
    addId(pair.b);
  }

  // Also include changed and published concepts (bounded by maxItems) so semantic duplicates
  // are caught even when trigram overlap < 0.5.
  for (const item of ctx.packet.changed) {
    if (item.draft || !isEligibleKnowledgeConcept(item.id, item.type)) continue;
    addId(item.id);
  }
  if (candidateIds.length < ctx.maxItems) {
    const published = await ctx.listPublishedConcepts(ctx.maxItems * 2);
    for (const item of published) {
      if (!isEligibleKnowledgeConcept(item.id, item.type, item.status)) continue;
      addId(item.id);
    }
  }

  if (candidateIds.length < 2) {
    stats.duration_ms = Date.now() - startedAt;
    return { stats, ops };
  }

  const concepts = (await ctx.readConcepts(candidateIds)).filter((c) =>
    isEligibleKnowledgeConcept(c.id, c.type, c.status),
  );
  if (concepts.length < 2) {
    stats.duration_ms = Date.now() - startedAt;
    return { stats, ops };
  }

  stats.inspected = concepts.length;
  const conceptById = new Map(concepts.map((c) => [c.id, c]));

  const system = withRules(
    [
      "You are a knowledge-base consolidation analyst identifying duplicate or near-duplicate concepts.",
      "Only report pairs that genuinely describe the same topic/policy/procedure and should be merged.",
      "Never fabricate concept ids. Return ONLY a JSON object with shape:",
      '{"duplicates":[{"merge_from":"<id>","merge_into":"<id>","title":"<short title>","rationale":"<markdown explanation>","proposed_body":"<optional merged markdown body>","why":"<one-line summary>"}]}',
      'If there are no duplicates, return {"duplicates":[]}.',
    ].join("\n"),
    ctx.rulesText,
  );

  const user = [
    nearDupHints.length > 0
      ? `Lexical near-duplicate hints:\n${JSON.stringify(nearDupHints)}`
      : "No pre-flagged lexical near-duplicates; inspect for semantic duplicates.",
    "",
    "Concepts:",
    ...concepts.map(formatConceptForPrompt),
  ].join("\n");

  const completion = await ctx.provider.completeJson({
    system,
    user,
    signal: ctx.signal,
  });
  stats.llm_calls += 1;
  stats.prompt_tokens += completion.usage.prompt_tokens;
  stats.completion_tokens += completion.usage.completion_tokens;
  stats.estimated_cost_usd += completion.usage.estimated_cost_usd;
  ctx.recordUsage(completion.usage);

  const parsed = parseStrictJsonObject(completion.content, ctx.secrets);
  if (!Array.isArray(parsed.duplicates)) {
    throw new SleeperProviderError(
      "PROVIDER_INVALID_RESPONSE",
      "Dedupe pass response must include a 'duplicates' array",
    );
  }

  for (const raw of parsed.duplicates) {
    if (ctx.remainingOpsBudget() - ops.length <= 0) break;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    const mergeFrom = nonEmptyString(item.merge_from);
    const mergeInto = nonEmptyString(item.merge_into);
    if (!mergeFrom || !mergeInto || mergeFrom === mergeInto) continue;
    if (!conceptById.has(mergeFrom) || !conceptById.has(mergeInto)) continue;

    const proposalId = deterministicProposalId("dedupe", [mergeFrom, mergeInto]);
    if (ctx.existingProposalIds.has(proposalId) || ctx.seenProposalIds.has(proposalId)) {
      stats.skipped_existing += 1;
      continue;
    }

    const title = redactSleeperSecrets(
      nonEmptyString(item.title) ?? `Merge ${mergeFrom} into ${mergeInto}`,
      ctx.secrets,
    );
    const rationale = redactSleeperSecrets(
      nonEmptyString(item.rationale) ??
        nonEmptyString(item.why) ??
        `Concepts '${mergeFrom}' and '${mergeInto}' overlap and should be consolidated.`,
      ctx.secrets,
    );
    const why = redactSleeperSecrets(
      nonEmptyString(item.why) ?? `Propose merging duplicate '${mergeFrom}' into '${mergeInto}'`,
      ctx.secrets,
    );
    const proposedBodyRaw = nonEmptyString(item.proposed_body);
    const proposedBody =
      proposedBodyRaw !== undefined
        ? redactSleeperSecrets(proposedBodyRaw, ctx.secrets)
        : undefined;

    const op: SleepProposeOp = {
      op: "propose",
      id: proposalId,
      proposal_kind: "dedupe",
      targets: [mergeFrom, mergeInto].sort(),
      title,
      body: formatDedupeProposalBody({
        mergeFrom,
        mergeInto,
        rationale,
        proposedBody,
      }),
      merge_from: mergeFrom,
      merge_into: mergeInto,
      ...(proposedBody !== undefined ? { proposed_body: proposedBody } : {}),
      why,
    };
    ctx.seenProposalIds.add(proposalId);
    ops.push(op);
    stats.proposed += 1;
  }

  stats.duration_ms = Date.now() - startedAt;
  return { stats, ops };
}

async function runContradictionsPass(ctx: PassExecutionContext): Promise<PassExecutionResult> {
  const startedAt = Date.now();
  const stats = createEmptyStats("contradictions");
  const ops: SleepOp[] = [];

  if (ctx.remainingOpsBudget() <= 0 || ctx.isTokenOrCostBudgetExceeded()) {
    stats.skipped_reason = "budget_reached";
    stats.duration_ms = Date.now() - startedAt;
    return { stats, ops };
  }

  const candidateIds: string[] = [];
  const seenIds = new Set<string>();
  const addId = (id: string) => {
    if (seenIds.has(id) || candidateIds.length >= ctx.maxItems) return;
    if (!isEligibleKnowledgeConcept(id)) return;
    seenIds.add(id);
    candidateIds.push(id);
  };

  // Prioritize Decision concepts, then changed/hot concepts, then other published concepts.
  const published = await ctx.listPublishedConcepts(ctx.maxItems * 3);
  for (const item of published) {
    if (item.type === "Decision" && isEligibleKnowledgeConcept(item.id, item.type, item.status)) {
      addId(item.id);
    }
  }
  for (const item of ctx.packet.changed) {
    if (!item.draft && isEligibleKnowledgeConcept(item.id, item.type)) {
      addId(item.id);
    }
  }
  for (const item of ctx.packet.hot) {
    if (!item.draft && isEligibleKnowledgeConcept(item.id, item.type)) {
      addId(item.id);
    }
  }
  for (const item of published) {
    if (isEligibleKnowledgeConcept(item.id, item.type, item.status)) {
      addId(item.id);
    }
  }

  if (candidateIds.length < 2) {
    stats.duration_ms = Date.now() - startedAt;
    return { stats, ops };
  }

  const concepts = (await ctx.readConcepts(candidateIds)).filter((c) =>
    isEligibleKnowledgeConcept(c.id, c.type, c.status),
  );
  if (concepts.length < 2) {
    stats.duration_ms = Date.now() - startedAt;
    return { stats, ops };
  }

  stats.inspected = concepts.length;
  const conceptById = new Map(concepts.map((c) => [c.id, c]));

  const system = withRules(
    [
      "You are a knowledge-base auditor detecting direct contradictions or conflicting policies/decisions between concepts.",
      "Only report genuine factual or policy contradictions. Do not report mere overlap or complementary details.",
      "Never fabricate concept ids. Return ONLY a JSON object with shape:",
      '{"contradictions":[{"targets":["<id1>","<id2>"],"title":"<short title>","summary":"<markdown conflict summary>","resolution":"<suggested resolution>","why":"<one-line summary>"}]}',
      'If there are no contradictions, return {"contradictions":[]}.',
    ].join("\n"),
    ctx.rulesText,
  );

  const user = ["Concepts:", ...concepts.map(formatConceptForPrompt)].join("\n");

  const completion = await ctx.provider.completeJson({
    system,
    user,
    signal: ctx.signal,
  });
  stats.llm_calls += 1;
  stats.prompt_tokens += completion.usage.prompt_tokens;
  stats.completion_tokens += completion.usage.completion_tokens;
  stats.estimated_cost_usd += completion.usage.estimated_cost_usd;
  ctx.recordUsage(completion.usage);

  const parsed = parseStrictJsonObject(completion.content, ctx.secrets);
  if (!Array.isArray(parsed.contradictions)) {
    throw new SleeperProviderError(
      "PROVIDER_INVALID_RESPONSE",
      "Contradictions pass response must include a 'contradictions' array",
    );
  }

  for (const raw of parsed.contradictions) {
    if (ctx.remainingOpsBudget() - ops.length <= 0) break;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    const rawTargets = stringArray(item.targets);
    if (!rawTargets) continue;
    const validTargets = [...new Set(rawTargets)].filter((id) => conceptById.has(id)).sort();
    if (validTargets.length < 2) continue;

    const proposalId = deterministicProposalId("contradiction", validTargets);
    if (ctx.existingProposalIds.has(proposalId) || ctx.seenProposalIds.has(proposalId)) {
      stats.skipped_existing += 1;
      continue;
    }

    const title = redactSleeperSecrets(
      nonEmptyString(item.title) ?? `Contradiction between ${validTargets.join(" and ")}`,
      ctx.secrets,
    );
    const summary = redactSleeperSecrets(
      nonEmptyString(item.summary) ??
        nonEmptyString(item.why) ??
        `Conflicting statements detected across ${validTargets.join(", ")}.`,
      ctx.secrets,
    );
    const resolutionRaw = nonEmptyString(item.resolution);
    const resolution =
      resolutionRaw !== undefined ? redactSleeperSecrets(resolutionRaw, ctx.secrets) : undefined;
    const why = redactSleeperSecrets(
      nonEmptyString(item.why) ??
        `Flag contradiction between ${validTargets.join(" and ")} for human review`,
      ctx.secrets,
    );

    const op: SleepProposeOp = {
      op: "propose",
      id: proposalId,
      proposal_kind: "contradiction",
      targets: validTargets,
      title,
      body: formatContradictionProposalBody({
        targets: validTargets,
        summary,
        resolution,
      }),
      why,
    };
    ctx.seenProposalIds.add(proposalId);
    ops.push(op);
    stats.proposed += 1;
  }

  stats.duration_ms = Date.now() - startedAt;
  return { stats, ops };
}

async function runPromotePass(ctx: PassExecutionContext): Promise<PassExecutionResult> {
  const startedAt = Date.now();
  const stats = createEmptyStats("promote");
  const ops: SleepOp[] = [];

  if (!ctx.readsScratch) {
    stats.skipped_reason = "scratch_disabled";
    stats.duration_ms = Date.now() - startedAt;
    return { stats, ops };
  }
  if (ctx.remainingOpsBudget() <= 0 || ctx.isTokenOrCostBudgetExceeded()) {
    stats.skipped_reason = "budget_reached";
    stats.duration_ms = Date.now() - startedAt;
    return { stats, ops };
  }

  const candidates = (ctx.packet.scratch_candidates ?? []).slice(0, ctx.maxItems);
  if (candidates.length === 0) {
    stats.duration_ms = Date.now() - startedAt;
    return { stats, ops };
  }

  stats.inspected = candidates.length;
  const candidateByRef = new Map(candidates.map((c) => [c.ref, c]));

  const system = withRules(
    [
      "You are a knowledge curator reviewing agent scratchpad notes for durable knowledge worth promoting into draft concepts.",
      "Only promote reusable facts, patterns, decisions, or runbooks — ignore ephemeral task notes or noise.",
      "Each promoted id must be a lowercase slug path matching ^[a-z0-9][a-z0-9-_]*(/[a-z0-9][a-z0-9-_]*)*$ and must not start with 'sleep/' or 'tasks/'.",
      "Return ONLY a JSON object with shape:",
      '{"promotions":[{"scratch_ref":"<exact ref>","id":"<new concept id>","title":"<title>","type":"<OKF type e.g. Concept|Guide|Decision>","tags":["..."],"body":"<cleaned markdown body>","why":"<one-line summary>"}]}',
      'If nothing is worth promoting, return {"promotions":[]}.',
    ].join("\n"),
    ctx.rulesText,
  );

  const user = [
    "Scratchpad candidates:",
    ...candidates.map((c) =>
      JSON.stringify({
        ref: c.ref,
        actor: c.actor,
        scope: c.scope,
        ...(c.task_id ? { task_id: c.task_id } : {}),
        key: c.key,
        updated_at: c.updated_at,
        value: c.value,
      }),
    ),
  ].join("\n");

  const completion = await ctx.provider.completeJson({
    system,
    user,
    signal: ctx.signal,
  });
  stats.llm_calls += 1;
  stats.prompt_tokens += completion.usage.prompt_tokens;
  stats.completion_tokens += completion.usage.completion_tokens;
  stats.estimated_cost_usd += completion.usage.estimated_cost_usd;
  ctx.recordUsage(completion.usage);

  const parsed = parseStrictJsonObject(completion.content, ctx.secrets);
  if (!Array.isArray(parsed.promotions)) {
    throw new SleeperProviderError(
      "PROVIDER_INVALID_RESPONSE",
      "Promote pass response must include a 'promotions' array",
    );
  }

  for (const raw of parsed.promotions) {
    if (ctx.remainingOpsBudget() - ops.length <= 0) break;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    const scratchRef = nonEmptyString(item.scratch_ref);
    const id = nonEmptyString(item.id);
    if (!scratchRef || !id) continue;
    if (!candidateByRef.has(scratchRef)) continue;
    if (!isValidConceptId(id) || id.startsWith("sleep/") || id.startsWith("tasks/")) continue;
    if (ctx.seenPromoteRefs.has(scratchRef)) continue;
    if (ctx.existingConceptIds.has(id) || ctx.seenPromoteIds.has(id)) {
      stats.skipped_existing += 1;
      continue;
    }

    const title = nonEmptyString(item.title);
    const type = nonEmptyString(item.type);
    const body = nonEmptyString(item.body);
    const tags = stringArray(item.tags);
    const why = redactSleeperSecrets(
      nonEmptyString(item.why) ?? `Promote durable scratch note into draft concept '${id}'`,
      ctx.secrets,
    );

    const op: SleepPromoteOp = {
      op: "promote",
      scratch_ref: scratchRef,
      id,
      ...(title !== undefined ? { title: redactSleeperSecrets(title, ctx.secrets) } : {}),
      ...(type !== undefined ? { type: redactSleeperSecrets(type, ctx.secrets) } : {}),
      ...(tags !== undefined
        ? { tags: tags.map((t) => redactSleeperSecrets(t, ctx.secrets)) }
        : {}),
      ...(body !== undefined ? { body: redactSleeperSecrets(body, ctx.secrets) } : {}),
      why,
    };
    ctx.seenPromoteRefs.add(scratchRef);
    ctx.seenPromoteIds.add(id);
    ops.push(op);
    stats.proposed += 1;
  }

  stats.duration_ms = Date.now() - startedAt;
  return { stats, ops };
}

async function runStalePass(ctx: PassExecutionContext): Promise<PassExecutionResult> {
  const startedAt = Date.now();
  const stats = createEmptyStats("stale");
  const ops: SleepOp[] = [];

  if (ctx.remainingOpsBudget() <= 0 || ctx.isTokenOrCostBudgetExceeded()) {
    stats.skipped_reason = "budget_reached";
    stats.duration_ms = Date.now() - startedAt;
    return { stats, ops };
  }

  // Strictly inspect genuine stale candidates from packet.stale (never fabricate stale items).
  const staleCandidates = ctx.packet.stale
    .filter((item) => !item.draft && isEligibleKnowledgeConcept(item.id, item.type))
    .slice(0, ctx.maxItems);

  if (staleCandidates.length === 0) {
    stats.duration_ms = Date.now() - startedAt;
    return { stats, ops };
  }

  const concepts = (await ctx.readConcepts(staleCandidates.map((c) => c.id))).filter((c) =>
    isEligibleKnowledgeConcept(c.id, c.type, c.status),
  );
  if (concepts.length === 0) {
    stats.duration_ms = Date.now() - startedAt;
    return { stats, ops };
  }

  stats.inspected = concepts.length;
  const conceptById = new Map(concepts.map((c) => [c.id, c]));
  const metaById = new Map(staleCandidates.map((c) => [c.id, c]));

  const system = withRules(
    [
      "You are a knowledge-base reviewer evaluating frequently-read concepts that have not been updated recently.",
      "Flag concepts that genuinely need a human freshness review (outdated versions, time-sensitive policies, stale procedures).",
      "Never fabricate concept ids. Return ONLY a JSON object with shape:",
      '{"stale":[{"id":"<id>","title":"<short review title>","rationale":"<why it needs review>","suggested_action":"<concrete review step>","proposed_tags":["stale","needs-review"],"why":"<one-line summary>"}]}',
      'If none need flagging, return {"stale":[]}.',
    ].join("\n"),
    ctx.rulesText,
  );

  const user = [
    "Stale candidates (high reads, not recently updated):",
    ...concepts.map((c) => {
      const meta = metaById.get(c.id);
      return JSON.stringify({
        id: c.id,
        type: c.type,
        title: c.title ?? "",
        tags: c.tags,
        updated_at: c.updated_at,
        reads_since_sleep: meta?.reads_since_sleep ?? 0,
        body:
          c.body.length > MAX_CONCEPT_BODY_PROMPT_CHARS
            ? `${c.body.slice(0, MAX_CONCEPT_BODY_PROMPT_CHARS)}\n...[truncated]`
            : c.body,
      });
    }),
  ].join("\n");

  const completion = await ctx.provider.completeJson({
    system,
    user,
    signal: ctx.signal,
  });
  stats.llm_calls += 1;
  stats.prompt_tokens += completion.usage.prompt_tokens;
  stats.completion_tokens += completion.usage.completion_tokens;
  stats.estimated_cost_usd += completion.usage.estimated_cost_usd;
  ctx.recordUsage(completion.usage);

  const parsed = parseStrictJsonObject(completion.content, ctx.secrets);
  if (!Array.isArray(parsed.stale)) {
    throw new SleeperProviderError(
      "PROVIDER_INVALID_RESPONSE",
      "Stale pass response must include a 'stale' array",
    );
  }

  for (const raw of parsed.stale) {
    if (ctx.remainingOpsBudget() - ops.length <= 0) break;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    const id = nonEmptyString(item.id);
    if (!id) continue;
    const concept = conceptById.get(id);
    if (!concept) continue;

    const proposalId = deterministicProposalId("stale", [id]);
    if (ctx.existingProposalIds.has(proposalId) || ctx.seenProposalIds.has(proposalId)) {
      stats.skipped_existing += 1;
      continue;
    }

    const llmTags = stringArray(item.proposed_tags) ?? [];
    const mergedTags = [
      ...new Set([
        ...concept.tags,
        "stale",
        "needs-review",
        ...llmTags.map((t) => redactSleeperSecrets(t, ctx.secrets)),
      ]),
    ];

    const title = redactSleeperSecrets(
      nonEmptyString(item.title) ?? `Review stale concept: ${concept.title ?? id}`,
      ctx.secrets,
    );
    const rationale = redactSleeperSecrets(
      nonEmptyString(item.rationale) ??
        nonEmptyString(item.why) ??
        `Concept '${id}' is frequently read and has not been updated recently.`,
      ctx.secrets,
    );
    const suggestedActionRaw = nonEmptyString(item.suggested_action);
    const suggestedAction =
      suggestedActionRaw !== undefined
        ? redactSleeperSecrets(suggestedActionRaw, ctx.secrets)
        : undefined;
    const why = redactSleeperSecrets(
      nonEmptyString(item.why) ?? `Flag frequently-read stale concept '${id}' for review`,
      ctx.secrets,
    );

    const op: SleepProposeOp = {
      op: "propose",
      id: proposalId,
      proposal_kind: "stale",
      targets: [id],
      title,
      body: formatStaleProposalBody({
        target: id,
        rationale,
        suggestedAction,
        proposedTags: mergedTags,
      }),
      proposed_tags: mergedTags,
      why,
    };
    ctx.seenProposalIds.add(proposalId);
    ops.push(op);
    stats.proposed += 1;
  }

  stats.duration_ms = Date.now() - startedAt;
  return { stats, ops };
}

export async function runSleeperPass(
  pass: SleeperPassName,
  ctx: PassExecutionContext,
): Promise<PassExecutionResult> {
  switch (pass) {
    case "dedupe":
      return runDedupePass(ctx);
    case "contradictions":
      return runContradictionsPass(ctx);
    case "promote":
      return runPromotePass(ctx);
    case "stale":
      return runStalePass(ctx);
  }
}
