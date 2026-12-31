/**
 * Pure, zero-dependency inbound reply parsing and email quoting helpers for
 * Telegram, ntfy, and email reply-to-answer flows.
 */

export interface ParsedRfc5322Email {
  from?: string;
  to?: string;
  subject?: string;
  messageId?: string;
  inReplyTo?: string;
  references?: string[];
  text: string;
}

const TASK_ID_IN_TEXT_RE = /(?:^|[^a-z0-9_-])(tasks\/t-[a-z0-9]+)(?=$|[^a-z0-9_-])/i;
const PLUS_ADDRESS_TASK_RE = /\+(?:tasks[-/])?(t-[a-z0-9]+)@[^\s<>(),;:"\\[\]]+/i;
const ON_WROTE_SINGLE_RE = /^On\s+.+\bwrote:\s*$/i;
const ON_WROTE_START_RE = /^On\s+.+/i;
const ON_WROTE_END_RE = /\bwrote:\s*$/i;
const ORIGINAL_MESSAGE_RE =
  /^(?:-{2,}\s*Original Message\s*-{2,}|_{10,}|-{2,}\s*Forwarded message\s*-{2,})\s*$/i;
const OUTLOOK_FROM_RE = /^From:\s+\S/i;
const OUTLOOK_SENT_OR_DATE_RE = /^(?:Sent|Date):\s+\S/i;
const MSG_ID_TOKEN_RE = /<[^<>\s]+>|\S+/g;

/**
 * Extracts the first Loredesk task ID (`tasks/t-<slug>`) from free-form text,
 * normalized to lowercase. Returns `null` if none is present.
 */
export function extractTaskIdFromText(text: string): string | null {
  if (typeof text !== "string" || text === "") return null;
  const match = TASK_ID_IN_TEXT_RE.exec(text);
  if (!match?.[1]) return null;
  return match[1].toLowerCase();
}

/**
 * Extracts a Loredesk task ID from a plus-addressed email recipient such as
 * `reply+t-abc123@example.com` or `reply+tasks-t-abc123@example.com`
 * (including display-name or comma-separated `To` headers).
 */
export function extractTaskIdFromPlusAddress(address: string): string | null {
  if (typeof address !== "string" || address === "") return null;
  const match = PLUS_ADDRESS_TASK_RE.exec(address);
  if (!match?.[1]) return null;
  return `tasks/${match[1].toLowerCase()}`;
}

/**
 * Strips quoted email reply blocks ("On ... wrote:", `>` quoted lines,
 * `-----Original Message-----`, Outlook `From: / Sent:` headers, and `-- `
 * signatures) and returns clean trimmed reply text.
 */
export function stripQuotedEmailReply(text: string): string {
  if (typeof text !== "string") return "";
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  const kept: string[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    // Standard RFC-3676 signature delimiter "-- " (or bare "--" after non-empty content)
    if (line === "-- " || (trimmed === "--" && kept.some((k) => k.trim() !== ""))) {
      break;
    }

    // Outlook / Apple / Gmail original-message dividers
    if (ORIGINAL_MESSAGE_RE.test(trimmed)) {
      break;
    }

    // Single-line "On <date>, <sender> wrote:"
    if (ON_WROTE_SINGLE_RE.test(trimmed)) {
      break;
    }

    // Two-line wrapped "On <date>...\n<sender> wrote:"
    if (ON_WROTE_START_RE.test(trimmed) && i + 1 < lines.length) {
      const nextTrimmed = (lines[i + 1] ?? "").trim();
      if (ON_WROTE_END_RE.test(nextTrimmed)) {
        break;
      }
    }

    // Outlook inline header block ("From: ...\nSent: ..." or "From: ...\nDate: ...")
    if (OUTLOOK_FROM_RE.test(trimmed)) {
      let hasSentOrDate = false;
      for (let look = i + 1; look < Math.min(lines.length, i + 5); look += 1) {
        const probe = (lines[look] ?? "").trim();
        if (probe === "") break;
        if (OUTLOOK_SENT_OR_DATE_RE.test(probe)) {
          hasSentOrDate = true;
          break;
        }
      }
      if (hasSentOrDate) {
        break;
      }
    }

    // Quoted lines starting with ">"
    if (trimmed.startsWith(">")) {
      continue;
    }

    kept.push(line);
  }

  return kept.join("\n").trim();
}

function decodeQuotedPrintable(input: string): string {
  const unfolded = input.replace(/=\n/g, "");
  const bytes: number[] = [];
  for (let i = 0; i < unfolded.length; i += 1) {
    const ch = unfolded[i];
    if (ch === "=" && i + 2 < unfolded.length) {
      const hex = unfolded.slice(i + 1, i + 3);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        bytes.push(Number.parseInt(hex, 16));
        i += 2;
        continue;
      }
    }
    const encoded = Buffer.from(ch ?? "", "utf8");
    for (const b of encoded) bytes.push(b);
  }
  return Buffer.from(bytes).toString("utf8");
}

function decodeTransferEncoding(body: string, encodingHeader: string | undefined): string {
  const enc = encodingHeader?.trim().toLowerCase() ?? "";
  if (enc === "base64") {
    try {
      return Buffer.from(body.replace(/\s+/g, ""), "base64").toString("utf8");
    } catch {
      return body;
    }
  }
  if (enc === "quoted-printable") {
    return decodeQuotedPrintable(body);
  }
  return body;
}

function parseHeadersBlock(block: string): Map<string, string> {
  const headers = new Map<string, string>();
  const unfolded = block.replace(/\n[ \t]+/g, " ");
  for (const line of unfolded.split("\n")) {
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) continue;
    const name = line.slice(0, colonIdx).trim().toLowerCase();
    const value = line.slice(colonIdx + 1).trim();
    if (name !== "" && !headers.has(name)) {
      headers.set(name, value);
    }
  }
  return headers;
}

function extractBoundary(contentType: string): string | null {
  const match = /boundary\s*=\s*(?:"([^"]+)"|([^\s;]+))/i.exec(contentType);
  return match?.[1] ?? match?.[2] ?? null;
}

function extractTextFromMimeEntity(
  headers: Map<string, string>,
  rawBody: string,
  depth = 0,
): string {
  if (depth > 4) return rawBody;
  const contentType = headers.get("content-type") ?? "text/plain";
  const lowerType = contentType.toLowerCase();

  if (lowerType.startsWith("multipart/")) {
    const boundary = extractBoundary(contentType);
    if (boundary !== null) {
      const delimiter = `--${boundary}`;
      const segments = rawBody.split(delimiter);
      for (let i = 1; i < segments.length; i += 1) {
        const segment = segments[i] ?? "";
        if (segment.startsWith("--")) break;
        const cleaned = segment.startsWith("\n") ? segment.slice(1) : segment;
        const splitIdx = cleaned.indexOf("\n\n");
        if (splitIdx === -1) continue;
        const partHeaderBlock = cleaned.slice(0, splitIdx);
        const partBody = cleaned.slice(splitIdx + 2).replace(/\n$/, "");
        const partHeaders = parseHeadersBlock(partHeaderBlock);
        const partType = (partHeaders.get("content-type") ?? "text/plain").toLowerCase();
        if (partType.startsWith("text/plain")) {
          return decodeTransferEncoding(partBody, partHeaders.get("content-transfer-encoding"));
        }
        if (partType.startsWith("multipart/")) {
          const nested = extractTextFromMimeEntity(partHeaders, partBody, depth + 1);
          if (nested.trim() !== "") return nested;
        }
      }
    }
  }

  return decodeTransferEncoding(rawBody, headers.get("content-transfer-encoding"));
}

/**
 * Parses a raw RFC-5322 email message into structured headers and extracted
 * `text/plain` body (supporting folded headers, CRLF/LF line endings, and
 * `multipart/alternative` / `multipart/mixed` bodies).
 */
export function parseRawRfc5322Email(raw: string): ParsedRfc5322Email {
  const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const separatorIdx = normalized.indexOf("\n\n");

  let headerBlock = "";
  let rawBody = normalized;
  if (separatorIdx !== -1) {
    headerBlock = normalized.slice(0, separatorIdx);
    rawBody = normalized.slice(separatorIdx + 2);
  } else if (/^[A-Za-z0-9-]+:\s*/.test(normalized)) {
    headerBlock = normalized;
    rawBody = "";
  }

  const headers = headerBlock !== "" ? parseHeadersBlock(headerBlock) : new Map<string, string>();
  const from = headers.get("from");
  const to = headers.get("to");
  const subject = headers.get("subject");
  const messageId = headers.get("message-id");
  const inReplyTo = headers.get("in-reply-to");
  const rawReferences = headers.get("references");
  const references =
    rawReferences !== undefined && rawReferences !== ""
      ? (rawReferences.match(MSG_ID_TOKEN_RE) ?? [])
      : undefined;

  const text = extractTextFromMimeEntity(headers, rawBody).trim();

  return {
    ...(from !== undefined ? { from } : {}),
    ...(to !== undefined ? { to } : {}),
    ...(subject !== undefined ? { subject } : {}),
    ...(messageId !== undefined ? { messageId } : {}),
    ...(inReplyTo !== undefined ? { inReplyTo } : {}),
    ...(references !== undefined && references.length > 0 ? { references } : {}),
    text,
  };
}
