import { LoredeskError } from "@loredesk/core";

/**
 * Maximum JSON request body accepted by REST `parseJsonBody` readers (10 MiB, the same cap as
 * the admin archive import). Enforced on `Content-Length` and while streaming, so chunked bodies
 * without `Content-Length` are rejected with `413 PAYLOAD_TOO_LARGE` before full buffering.
 */
export const MAX_JSON_BODY_BYTES = 10 * 1024 * 1024;

export async function readBoundedBodyBytes(
  request: Request,
  maxBytes: number,
  label: string,
): Promise<Uint8Array> {
  const rawContentLength = request.headers.get("content-length");
  if (rawContentLength !== null && /^\d+$/.test(rawContentLength.trim())) {
    const declaredBytes = Number(rawContentLength.trim());
    if (declaredBytes > maxBytes) {
      throw new LoredeskError(
        "PAYLOAD_TOO_LARGE",
        `${label} exceeds maximum size of ${maxBytes} bytes`,
        { max_bytes: maxBytes, content_length: declaredBytes },
      );
    }
  }

  const body = request.body;
  if (body === null) {
    return new Uint8Array(0);
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // Ignore stream cancellation errors after enforcing the size limit.
        }
        throw new LoredeskError(
          "PAYLOAD_TOO_LARGE",
          `${label} exceeds maximum size of ${maxBytes} bytes`,
          { max_bytes: maxBytes },
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1 && chunks[0] !== undefined) return chunks[0];
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
