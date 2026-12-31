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

export interface FormattedNtfyDelivery {
  body: string;
  headers: Record<string, string>;
}

export interface FormattedEmailDelivery {
  subject: string;
  text: string;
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

/** Strips CR/LF/control characters so text is safe for single-line headers/subjects. */
function sanitizeSingleLineHeader(text: string, maxChars = 200): string {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    out += code <= 0x1f || code === 0x7f ? " " : text[i];
  }
  const cleaned = out.replace(/\s+/g, " ").trim();
  return truncate(cleaned, maxChars);
}

/** Converts a header value to HTTP-header-safe ASCII (prevents Node ERR_INVALID_CHAR on Unicode). */
function sanitizeHttpHeaderAscii(text: string, maxChars = 200): string {
  const singleLine = sanitizeSingleLineHeader(text, maxChars);
  let out = "";
  for (let i = 0; i < singleLine.length; i += 1) {
    const code = singleLine.charCodeAt(i);
    out += code >= 0x20 && code <= 0x7e ? singleLine[i] : "-";
  }
  return out;
}

/** Escapes Telegram HTML special characters (`&`, `<`, `>`). */
export function escapeTelegramHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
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

/** Formats an outbound Telegram HTML message (`parse_mode: "HTML"`). */
export function formatTelegramHtml(
  event: WebhookEventBodyInput,
  task: WebhookTaskContext | null,
): string {
  if (task !== null) {
    const safeTitle = escapeTelegramHtml(truncate(task.title, 200));
    const safeId = escapeTelegramHtml(task.id);
    const safeAssignee = escapeTelegramHtml(task.assignee ?? "unassigned");
    const safeRequester = escapeTelegramHtml(task.created_by ?? event.actor ?? "unknown");
    const blockedLabel =
      task.blocks !== null
        ? task.blocked_title
          ? `${escapeTelegramHtml(task.blocked_title)} (<code>${escapeTelegramHtml(task.blocks)}</code>)`
          : `<code>${escapeTelegramHtml(task.blocks)}</code>`
        : "none";

    const lines: string[] = [
      `<b>${safeTitle}</b>`,
      `<b>Task:</b> <code>${safeId}</code>`,
      `<b>Assignee:</b> ${safeAssignee}`,
      `<b>Requested by:</b> ${safeRequester}`,
      `<b>Blocks:</b> ${blockedLabel}`,
    ];
    if (task.project_id !== null) {
      lines.push(`<b>Project:</b> <code>${escapeTelegramHtml(task.project_id)}</code>`);
    }
    if (task.body_excerpt !== undefined && task.body_excerpt.trim() !== "") {
      lines.push("", escapeTelegramHtml(truncate(task.body_excerpt, MAX_EXCERPT_CHARS)));
    }
    lines.push(
      "",
      `<i>Reply directly to this message or send <code>${safeId} &lt;answer&gt;</code></i>`,
    );
    return lines.join("\n");
  }

  const safeKind = escapeTelegramHtml(event.kind);
  const safeConcept = escapeTelegramHtml(event.concept_id ?? "n/a");
  const safeActor = escapeTelegramHtml(event.actor ?? "system");
  return [
    `<b>Loredesk event:</b> <code>${safeKind}</code>`,
    `<b>Concept:</b> <code>${safeConcept}</code>`,
    `<b>Actor:</b> ${safeActor}`,
  ].join("\n");
}

/** Formats a Telegram HTML test delivery message. */
export function formatTelegramTestHtml(webhookId: string, now: string): string {
  return [
    "<b>Loredesk webhook test</b>",
    `Webhook <code>${escapeTelegramHtml(webhookId)}</code> is connected and receiving deliveries.`,
    `<i>Sent at ${escapeTelegramHtml(now)}</i>`,
  ].join("\n");
}

/** Formats an outbound ntfy plain-text body and ntfy-specific HTTP headers. */
export function formatNtfyDelivery(
  event: WebhookEventBodyInput,
  options: FormatWebhookDeliveryOptions = {},
): FormattedNtfyDelivery {
  const filterMode = options.filterMode ?? "all";
  const task = options.task ?? null;
  const isBlocking = filterMode === "blocking_human" || task?.blocks !== null;

  if (task !== null) {
    const titlePrefix = task.blocks !== null ? "Action needed: " : "Loredesk task: ";
    const headerTitle = sanitizeHttpHeaderAscii(`${titlePrefix}${task.title}`, 200);
    const lines: string[] = [
      `Task: ${task.id}`,
      `Assignee: ${task.assignee ?? "unassigned"}`,
      `Requested by: ${task.created_by ?? event.actor ?? "unknown"}`,
      `Blocks: ${
        task.blocks !== null
          ? task.blocked_title
            ? `${task.blocked_title} (${task.blocks})`
            : task.blocks
          : "none"
      }`,
    ];
    if (task.project_id !== null) {
      lines.push(`Project: ${task.project_id}`);
    }
    if (task.body_excerpt !== undefined && task.body_excerpt.trim() !== "") {
      lines.push("", truncate(task.body_excerpt, MAX_EXCERPT_CHARS));
    }
    lines.push("", `Reply with "${task.id} <answer>" or complete this task in Loredesk.`);

    return {
      body: lines.join("\n"),
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        Title: headerTitle,
        Priority: isBlocking ? "high" : "default",
        Tags: isBlocking ? "loredesk,warning" : "loredesk",
        "X-Loredesk-Task-Id": sanitizeHttpHeaderAscii(task.id, 200),
      },
    };
  }

  const conceptLabel = event.concept_id ?? "n/a";
  const actorLabel = event.actor ?? "system";
  return {
    body: `Event #${event.seq}: ${event.kind}\nConcept: ${conceptLabel}\nActor: ${actorLabel}`,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      Title: sanitizeHttpHeaderAscii(`Loredesk: ${event.kind}`, 200),
      Priority: filterMode === "blocking_human" ? "high" : "default",
      Tags: "loredesk",
      ...(event.concept_id?.startsWith("tasks/")
        ? { "X-Loredesk-Task-Id": sanitizeHttpHeaderAscii(event.concept_id, 200) }
        : {}),
    },
  };
}

/** Formats an ntfy test delivery payload and headers. */
export function formatNtfyTestDelivery(webhookId: string, now: string): FormattedNtfyDelivery {
  return {
    body: `Webhook ${webhookId} is connected and receiving deliveries.\nSent at ${now}`,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      Title: "Loredesk webhook test",
      Priority: "default",
      Tags: "loredesk,white_check_mark",
    },
  };
}

/** Formats an outbound email notification `{ subject, text }`. */
export function formatEmailDelivery(
  event: WebhookEventBodyInput,
  options: FormatWebhookDeliveryOptions = {},
): FormattedEmailDelivery {
  const task = options.task ?? null;
  if (task !== null) {
    const cleanTitle = sanitizeSingleLineHeader(task.title, 140);
    const subject = sanitizeSingleLineHeader(`[Loredesk] [${task.id}] ${cleanTitle}`, 200);
    const lines: string[] = [
      `Task: ${task.id}`,
      `Title: ${truncate(task.title, 200)}`,
      `Assignee: ${task.assignee ?? "unassigned"}`,
      `Requested by: ${task.created_by ?? event.actor ?? "unknown"}`,
      `Blocks: ${
        task.blocks !== null
          ? task.blocked_title
            ? `${task.blocked_title} (${task.blocks})`
            : task.blocks
          : "none"
      }`,
    ];
    if (task.project_id !== null) {
      lines.push(`Project: ${task.project_id}`);
    }
    if (task.body_excerpt !== undefined && task.body_excerpt.trim() !== "") {
      lines.push("", truncate(task.body_excerpt, MAX_EXCERPT_CHARS));
    }
    lines.push(
      "",
      "---",
      `Reply directly to this email to answer and complete ${task.id} (or include "${task.id}" in the subject).`,
    );
    return { subject, text: lines.join("\n") };
  }

  const conceptLabel = event.concept_id ?? "n/a";
  const actorLabel = event.actor ?? "system";
  const subject = sanitizeSingleLineHeader(`[Loredesk] ${event.kind} (${conceptLabel})`, 200);
  const text = [
    `Event: ${event.kind} (#${event.seq})`,
    `Concept: ${conceptLabel}`,
    `Actor: ${actorLabel}`,
    `At: ${event.at}`,
  ].join("\n");
  return { subject, text };
}

/** Formats a test email notification `{ subject, text }`. */
export function formatEmailTestDelivery(webhookId: string, now: string): FormattedEmailDelivery {
  return {
    subject: sanitizeSingleLineHeader(`[Loredesk] Webhook test (${webhookId})`, 200),
    text: [
      "Loredesk webhook test",
      "",
      `Webhook ${webhookId} is connected and receiving email deliveries.`,
      `Sent at: ${now}`,
    ].join("\n"),
  };
}

/**
 * Formats the request body for an outbound webhook delivery according to its channel
 * (`generic`, `slack`, `discord`, `telegram`, `ntfy`, `email`) and filter mode.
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
  if (channel === "telegram") {
    return JSON.stringify({
      text: formatTelegramHtml(event, task),
      parse_mode: "HTML",
    });
  }
  if (channel === "ntfy") {
    return formatNtfyDelivery(event, options).body;
  }
  if (channel === "email") {
    return JSON.stringify(formatEmailDelivery(event, options));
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

  if (channel === "telegram") {
    return JSON.stringify({
      text: formatTelegramTestHtml(webhookId, now),
      parse_mode: "HTML",
    });
  }

  if (channel === "ntfy") {
    return formatNtfyTestDelivery(webhookId, now).body;
  }

  if (channel === "email") {
    return JSON.stringify(formatEmailTestDelivery(webhookId, now));
  }

  return JSON.stringify({
    type: "webhook.test",
    webhook_id: webhookId,
    at: now,
    message: "Loredesk webhook test delivery",
  });
}
