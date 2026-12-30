import { ERROR_STATUS, type ErrorCode } from "@partnersync/contracts";

/**
 * An error the API means to send. The message is written by us and must never hold a token, password, cookie or
 * full email. Anything that is not an ApiError is answered as `internal` with a fixed message.
 */
export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;

  constructor(code: ErrorCode, message: string, headers: Record<string, string> = {}) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = ERROR_STATUS[code];
    this.headers = headers;
  }
}

/** The one answer for "no such thing" and "you are not a member": the two must be indistinguishable. */
export const notFound = () => new ApiError("not_found", "Not found");
