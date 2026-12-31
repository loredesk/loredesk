import { z } from "zod";
import { type ErrorCode, isLoredeskError } from "../errors.js";

/**
 * Exhaustive mapping from Loredesk domain error codes (docs/spec.md) to HTTP status codes.
 */
export const ERROR_HTTP_STATUS: Record<ErrorCode, number> = {
  NOT_FOUND: 404,
  ALREADY_EXISTS: 409,
  VERSION_CONFLICT: 409,
  CONFLICT: 409,
  LAST_ADMIN: 409,
  EMBEDDINGS_NOT_CONFIGURED: 503,
  LEASE_HELD: 409,
  HANDOFF_CONFLICT: 409,
  INVALID_TRANSITION: 409,
  RESERVED_ID: 400,
  INVALID_ID: 400,
  INVALID_ARGUMENT: 400,
  INVALID_INPUT: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  PUBLIC_READ_ONLY: 403,
  RATE_LIMITED: 429,
  NOT_ASSIGNED_TO_YOU: 403,
  NOTHING_TO_CLAIM: 404,
  SLEEP_RUNNING: 409,
  SLEEP_IN_PROGRESS: 409,
  SLEEP_NOT_RUNNING: 409,
  SLEEPER_NOT_CONFIGURED: 422,
  NOT_SLEEPER: 403,
  NOTHING_TO_DO: 409,
  SCRATCH_QUOTA: 413,
  SCRATCH_NOT_ENABLED: 403,
  PAYLOAD_TOO_LARGE: 413,
  INVALID_KIND: 400,
  INVALID_SCHEDULE: 400,
  CYCLE_DETECTED: 409,
  NOT_READY: 409,
  VAULT_ERROR: 500,
  GIT_SYNC_FAILED: 502,
};

/** Wire error format used by both MCP tool errors and REST error responses. */
export const ErrorEnvelopeSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
});

export type ErrorEnvelope = z.infer<typeof ErrorEnvelopeSchema>;

export interface MappedError {
  status: number;
  body: ErrorEnvelope;
}

/**
 * Maps any thrown error to an HTTP status and a safe JSON error envelope.
 * Never exposes stack traces, concept bodies or credentials.
 */
export function mapError(error: unknown): MappedError {
  if (isLoredeskError(error)) {
    const payload: ErrorEnvelope["error"] = {
      code: error.code,
      message: error.message,
    };
    if (error.details !== undefined && Object.keys(error.details).length > 0) {
      payload.details = error.details;
    }
    return {
      status: ERROR_HTTP_STATUS[error.code],
      body: { error: payload },
    };
  }

  if (error instanceof z.ZodError) {
    const issues = error.issues.map((issue) => ({
      path: issue.path.join("."),
      message: issue.message,
    }));
    const first = issues[0];
    const message = first
      ? first.path
        ? `Invalid input at '${first.path}': ${first.message}`
        : `Invalid input: ${first.message}`
      : "Invalid input";
    return {
      status: 400,
      body: {
        error: {
          code: "INVALID_INPUT",
          message,
          details: { issues },
        },
      },
    };
  }

  if (error instanceof TypeError) {
    return {
      status: 400,
      body: {
        error: {
          code: "INVALID_INPUT",
          message: error.message,
        },
      },
    };
  }

  return {
    status: 500,
    body: {
      error: {
        code: "INTERNAL_ERROR",
        message: "Internal server error",
      },
    },
  };
}

/** Convenience helper for adapters that only need the JSON error envelope (e.g. MCP). */
export function formatErrorEnvelope(error: unknown): ErrorEnvelope {
  return mapError(error).body;
}
