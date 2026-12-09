/** D8 error codes and their D16 CLI exit codes. */
export const EXIT_CODES = {
  not_configured: 10,
  disabled: 11,
  quiet_hours: 12,
  call_in_progress: 13,
  rate_limited: 14,
  daily_cap: 15,
  request_conflict: 16,
  daemon_unreachable: 20,
  unknown_call: 21,
  question_closed: 22,
  invalid_request: 64,
  internal: 70,
} as const;

export type ErrorCode = keyof typeof EXIT_CODES;

export interface ApiErrorBody {
  error: ErrorCode;
  message: string;
  retry_after?: number;
}

export class ApiError extends Error {
  constructor(public readonly code: ErrorCode, message: string, public readonly retryAfter?: number) {
    super(message);
    this.name = 'ApiError';
  }
  toJSON(): ApiErrorBody {
    return this.retryAfter === undefined
      ? { error: this.code, message: this.message }
      : { error: this.code, message: this.message, retry_after: this.retryAfter };
  }
}
