import { ERROR_STATUS, type ErrorCode } from "@partnersync/contracts";

/**
 * An error the API means to send. The message is written by us and must never hold a token, password, cookie or
 * full email. Anything that is not an ApiError is answered as `internal` with a fixed message.
 */
export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  /** Extra fields for the client, only for the codes that say so (`already_member`). Never a token or an email. */
  readonly details: Readonly<Record<string, string>> | undefined;

  constructor(
    code: ErrorCode,
    message: string,
    headers: Record<string, string> = {},
    details?: Record<string, string>,
  ) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = ERROR_STATUS[code];
    this.headers = headers;
    this.details = details;
  }
}

/** The one answer for "no such thing" and "you are not a member": the two must be indistinguishable. */
export const notFound = () => new ApiError("not_found", "Not found");
