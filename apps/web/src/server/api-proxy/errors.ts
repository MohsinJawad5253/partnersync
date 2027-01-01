// Errors the proxy itself makes, in the API's contract shape (`{ error: { code, message, requestId } }`).
// Messages are fixed strings: no value from the request or the upstream is ever put in one.
import type { ErrorBody, ErrorCode } from "@partnersync/contracts";
import { apiSecurityHeaders } from "../security-headers";

export function errorResponse(
  status: number,
  code: ErrorCode,
  message: string,
  requestId: string,
  extraHeaders: Record<string, string> = {},
): Response {
  const body: ErrorBody = { error: { code, message, requestId } };
  const headers = new Headers({
    ...apiSecurityHeaders(),
    "Content-Type": "application/json",
    "X-Request-Id": requestId,
    ...extraHeaders,
  });
  return new Response(JSON.stringify(body), { status, headers });
}

export const notFound = (requestId: string) =>
  errorResponse(404, "not_found", "Not found", requestId);

export const originRefused = (requestId: string) =>
  errorResponse(403, "origin_not_allowed", "This request did not come from this site", requestId);

export const badRequest = (requestId: string, message = "The request could not be read") =>
  errorResponse(400, "bad_request", message, requestId);

export const tooLarge = (requestId: string) =>
  errorResponse(413, "payload_too_large", "The request body is too large", requestId);

export const upstreamFailed = (requestId: string, timedOut: boolean) =>
  errorResponse(
    timedOut ? 504 : 502,
    "internal",
    timedOut ? "The server took too long to answer" : "The server is not reachable",
    requestId,
  );

export const upstreamUnexpected = (requestId: string) =>
  errorResponse(502, "internal", "The server sent an answer that could not be used", requestId);
