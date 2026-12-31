/** Error codes from docs/spec.md. Adding a code means updating docs/spec.md. */
export const ERROR_CODES = [
  "NOT_FOUND",
  "ALREADY_EXISTS",
  "VERSION_CONFLICT",
  "CONFLICT",
  "LAST_ADMIN",
  "EMBEDDINGS_NOT_CONFIGURED",
  "LEASE_HELD",
  "HANDOFF_CONFLICT",
  "INVALID_TRANSITION",
  "RESERVED_ID",
  "INVALID_ID",
  "INVALID_ARGUMENT",
  "INVALID_INPUT",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "PUBLIC_READ_ONLY",
  "RATE_LIMITED",
  "NOT_ASSIGNED_TO_YOU",
  "NOTHING_TO_CLAIM",
  "SLEEP_RUNNING",
  "SLEEP_IN_PROGRESS",
  "SLEEP_NOT_RUNNING",
  "SLEEPER_NOT_CONFIGURED",
  "NOT_SLEEPER",
  "NOTHING_TO_DO",
  "SCRATCH_QUOTA",
  "SCRATCH_NOT_ENABLED",
  "PAYLOAD_TOO_LARGE",
  "INVALID_KIND",
  "INVALID_SCHEDULE",
  "CYCLE_DETECTED",
  "NOT_READY",
  "VAULT_ERROR",
  "GIT_SYNC_FAILED",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];
export type LoredeskErrorCode = ErrorCode;

export class LoredeskError extends Error {
  readonly code: ErrorCode;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "LoredeskError";
    this.code = code;
    this.details = details;
  }
}

export function isLoredeskError(error: unknown): error is LoredeskError {
  return error instanceof LoredeskError;
}
