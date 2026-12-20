import type { WebhookChannel, WebhookFilterMode } from "../contracts/webhooks.js";

export interface WebhookEventBodyInput {
  seq: number;
  at: string;
  kind: string;
  actor: string | null;
  concept_id: string | null;
  payload: Record<string, unknown>;
}

export interface WebhookTaskContext {
  id: string;
  title: string;
  assignee: string | null;
  blocks: string | null;
  blocked_title?: string;
  created_by: string | null;
  project_id: string | null;
  body_excerpt?: string;
  state: string;
}

export interface FormatWebhookDeliveryOptions {
  filterMode?: WebhookFilterMode;
  task?: WebhookTaskContext | null;
}

const MAX_EXCERPT_CHARS = 400;
const DISCORD_BLOCKING_COLOR = 0xe67e22;
const DISCORD_DEFAULT_COLOR = 0x3498db;
const DISCORD_TEST_COLOR = 0x2ecc71;

function truncate(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(1, maxChars - 3))}...`;
}

/** Escapes Slack mrkdwn special control characters to prevent mention/link injection. */
function escapeSlackMrkdwn(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function formatSlackPayload(
  event: WebhookEventBodyInput,
  task: WebhookTaskContext | null,
): Record<string, unknown> {
  if (task !== null) {
    const safeTitle = escapeSlackMrkdwn(truncate(task.title, 200));
    const safeId = escapeSlackMrkdwn(task.id);
    const safeAssignee = escapeSlackMrkdwn(task.assignee ?? "unassigned");
    const safeRequester = escapeSlackMrkdwn(task.created_by ?? event.actor ?? "unknown");
    const blockedLabel =
      task.blocks !== null
        ? task.blocked_title
          ? `${escapeSlackMrkdwn(task.blocked_title)} (\`${escapeSlackMrkdwn(task.blocks)}\`)`
          : `\`${escapeSlackMrkdwn(task.blocks)}\``
        : "none";

    const fallbackText =
      task.blocks !== null
        ? `Action needed: ${safeTitle} (${safeId}) — blocking ${escapeSlackMrkdwn(task.blocks)}`
        : `Loredesk task: ${safeTitle} (${safeId})`;

    const fields: { type: "mrkdwn"; text: string }[] = [
      { type: "mrkdwn", text: `*Task:*\n\`${safeId}\`` },
      { type: "mrkdwn", text: `*Assignee:*\n${safeAssignee}` },
      { type: "mrkdwn", text: `*Requested by:*\n${safeRequester}` },
      { type: "mrkdwn", text: `*Blocks:*\n${blockedLabel}` },
    ];
    if (task.project_id !== null) {
      fields.push({
        type: "mrkdwn",
        text: `*Project:*\n\`${escapeSlackMrkdwn(task.project_id)}\``,
      });
    }

    const blocks: Record<string, unknown>[] = [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `*${safeTitle}*`,
        },
      },
      {
        type: "section",
        fields,
      },
    ];

    if (task.body_excerpt !== undefined && task.body_excerpt.trim() !== "") {
      blocks.push({
        type: "section",
        text: {
          type: "mrkdwn",
          text: escapeSlackMrkdwn(truncate(task.body_excerpt, MAX_EXCERPT_CHARS)),
        },
      });
    }

    blocks.push({
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: `Reply with \`${safeId} <answer>\` or complete the task in Loredesk to unblock.`,
        },
      ],
    });

    return { text: fallbackText, blocks };
  }

  const safeKind = escapeSlackMrkdwn(event.kind);
  const safeConcept = event.concept_id ? escapeSlackMrkdwn(event.concept_id) : "n/a";
  const safeActor = event.actor ? escapeSlackMrkdwn(event.actor) : "system";
  const fallbackText = `Loredesk event: ${safeKind} (${safeConcept}) by ${safeActor}`;
  return {
    text: fallbackText,
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `*Loredesk event:* \`${safeKind}\``,
        },
        fields: [
          { type: "mrkdwn", text: `*Concept:*\n\`${safeConcept}\`` },
          { type: "mrkdwn", text: `*Actor:*\n${safeActor}` },
        ],
      },
    ],
  };
}

function formatDiscordPayload(
  event: WebhookEventBodyInput,
  task: WebhookTaskContext | null,
): Record<string, unknown> {
  if (task !== null) {
    const title = truncate(task.title, 256);
    const blockedValue =
      task.blocks !== null
        ? task.blocked_title
          ? `${task.blocked_title} (\`${task.blocks}\`)`
          : `\`${task.blocks}\``
        : "None";

    const fields: { name: string; value: string; inline: boolean }[] = [
      { name: "Task", value: `\`${task.id}\``, inline: true },
      { name: "Assignee", value: task.assignee ?? "unassigned", inline: true },
      { name: "Requested by", value: task.created_by ?? event.actor ?? "unknown", inline: true },
      { name: "Blocks", value: blockedValue, inline: false },
    ];
    if (task.project_id !== null) {
      fields.push({ name: "Project", value: `\`${task.project_id}\``, inline: true });
    }

    const excerpt =
      task.body_excerpt !== undefined && task.body_excerpt.trim() !== ""
        ? truncate(task.body_excerpt, MAX_EXCERPT_CHARS)
        : "";
    const replyHint = `Reply with \`${task.id} <answer>\` or complete this task in Loredesk to unblock.`;
    const description = excerpt !== "" ? `${excerpt}\n\n${replyHint}` : replyHint;

    const content =
      task.blocks !== null
        ? `Action needed: **${title}** (\`${task.id}\`) — blocking \`${task.blocks}\``
        : `Loredesk task: **${title}** (\`${task.id}\`)`;

    return {
      content,
      embeds: [
        {
          title,
          description,
          color: task.blocks !== null ? DISCORD_BLOCKING_COLOR : DISCORD_DEFAULT_COLOR,
          fields,
          timestamp: event.at,
        },
      ],
    };
  }

  const conceptLabel = event.concept_id ?? "n/a";
  const actorLabel = event.actor ?? "system";
  return {
    content: `Loredesk event: \`${event.kind}\` (${conceptLabel})`,
    embeds: [
      {
        title: `Loredesk: ${event.kind}`,
        description: `Event #${event.seq} recorded by ${actorLabel}.`,
        color: DISCORD_DEFAULT_COLOR,
        fields: [
          { name: "Event", value: `\`${event.kind}\``, inline: true },
          { name: "Concept", value: `\`${conceptLabel}\``, inline: true },
          { name: "Actor", value: actorLabel, inline: true },
        ],
        timestamp: event.at,
      },
    ],
  };
}

/**
 * Formats the JSON request body for an outbound webhook delivery according to its channel
 * (`generic`, `slack`, `discord`) and filter mode.
 *
 * For `generic` with `filterMode === "all"` (or omitted), outputs the exact legacy
 * `{ seq, at, kind, actor, concept_id, payload }` JSON structure for 100% backwards compatibility.
 */
export function formatWebhookDeliveryBody(
  channel: WebhookChannel,
  event: WebhookEventBodyInput,
  options: FormatWebhookDeliveryOptions = {},
): string {
  const filterMode = options.filterMode ?? "all";
  const task = options.task ?? null;

  if (channel === "slack") {
    return JSON.stringify(formatSlackPayload(event, task));
  }
  if (channel === "discord") {
    return JSON.stringify(formatDiscordPayload(event, task));
  }

  const base: Record<string, unknown> = {
    seq: event.seq,
    at: event.at,
    kind: event.kind,
    actor: event.actor,
    concept_id: event.concept_id,
    payload: event.payload,
  };
  if (filterMode === "blocking_human" && task !== null) {
    base.task = task;
  }
  return JSON.stringify(base);
}

/** Formats a test delivery payload for `POST /api/v1/webhooks/:id/test`. */
export function formatWebhookTestBody(
  channel: WebhookChannel,
  webhookId: string,
  now: string,
): string {
  if (channel === "slack") {
    const safeId = escapeSlackMrkdwn(webhookId);
    return JSON.stringify({
      text: `Loredesk webhook test (${safeId})`,
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: `*Loredesk webhook test*\nWebhook \`${safeId}\` is connected and receiving deliveries.`,
          },
        },
        {
          type: "context",
          elements: [{ type: "mrkdwn", text: `Sent at ${escapeSlackMrkdwn(now)}` }],
        },
      ],
    });
  }

  if (channel === "discord") {
    return JSON.stringify({
      content: `Loredesk webhook test (\`${webhookId}\`)`,
      embeds: [
        {
          title: "Loredesk webhook test",
          description: `Webhook \`${webhookId}\` is connected and receiving deliveries.`,
          color: DISCORD_TEST_COLOR,
          fields: [{ name: "Webhook ID", value: `\`${webhookId}\``, inline: true }],
          timestamp: now,
        },
      ],
    });
  }

  return JSON.stringify({
    type: "webhook.test",
    webhook_id: webhookId,
    at: now,
    message: "Loredesk webhook test delivery",
  });
}
