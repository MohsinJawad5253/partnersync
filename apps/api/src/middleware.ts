// Cross-cutting middleware (P1-05): request id, response headers, request log, 404 and the one error handler.
import { randomUUID } from "node:crypto";
import { REQUEST_ID_HEADER, type ErrorBody, type ErrorCode } from "@partnersync/contracts";
import type { ErrorRequestHandler, Request, RequestHandler, Response } from "express";
import { ApiError, notFound } from "./errors.js";
import type { Logger } from "./logger.js";

/**
 * Accepted from the client only when it is short (a UUID fits) and made of safe characters; otherwise we make our own.
 * The id is echoed in a header and in error bodies, so it must not be able to carry markup or a header break.
 */
const SAFE_REQUEST_ID = /^[A-Za-z0-9_-]{8,36}$/;

export function getRequestId(res: Response): string {
  const id: unknown = res.locals["requestId"];
  return typeof id === "string" ? id : "unknown";
}

export const requestId: RequestHandler = (req, res, next) => {
  const incoming = req.get(REQUEST_ID_HEADER);
  const id = incoming !== undefined && SAFE_REQUEST_ID.test(incoming) ? incoming : randomUUID();
  res.locals["requestId"] = id;
  res.setHeader(REQUEST_ID_HEADER, id);
  next();
};

/**
 * Every response is private JSON: never cached, no referrer, no sniffing. Doing it for all routes (not only the ones
 * that carry a token) means a new route cannot forget it (ADR 0025).
 */
export const responseHeaders: RequestHandler = (_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  next();
};

/** The route pattern that matched, such as `/v1/invitations/:token`. Never the raw path, which may carry a token. */
export function matchedRoute(req: Request): string {
  const pattern: unknown = req.route?.path;
  return typeof pattern === "string" ? `${req.baseUrl}${pattern}` : "unmatched";
}

export function requestLogger(logger: Logger): RequestHandler {
  return (req, res, next) => {
    const started = process.hrtime.bigint();
    res.on("finish", () => {
      logger.info("http_request", {
        requestId: getRequestId(res),
        method: req.method,
        route: matchedRoute(req),
        status: res.statusCode,
        durationMs: Number((process.hrtime.bigint() - started) / 1_000n) / 1000,
      });
    });
    next();
  };
}

export function errorBody(
  code: ErrorCode,
  message: string,
  requestId: string,
  details?: Readonly<Record<string, string>>,
): ErrorBody {
  return {
    error: {
      code,
      message,
      requestId,
      ...(details !== undefined ? { details: { ...details } } : {}),
    },
  };
}

export const notFoundHandler: RequestHandler = (_req, _res, next) => next(notFound());

interface HttpLikeError {
  status?: unknown;
  type?: unknown;
}

/** Errors thrown by body-parser (bad JSON, too large, unsupported encoding). They carry a 4xx `status` and a `type`. */
function fromBodyParser(error: unknown): ApiError | null {
  if (typeof error !== "object" || error === null) return null;
  const { status, type } = error as HttpLikeError;
  if (typeof type !== "string" || typeof status !== "number" || status < 400 || status >= 500)
    return null;
  if (type === "entity.too.large")
    return new ApiError("payload_too_large", "The request body is too large");
  if (type === "entity.parse.failed")
    return new ApiError("bad_request", "The request body is not valid JSON");
  return new ApiError("bad_request", "The request could not be read");
}

export function errorHandler(logger: Logger): ErrorRequestHandler {
  return (error: unknown, req, res, next) => {
    const id = getRequestId(res);
    if (res.headersSent) {
      logger.error("response_aborted", { requestId: id, route: matchedRoute(req) });
      next(error);
      return;
    }
    const known = error instanceof ApiError ? error : fromBodyParser(error);
    if (known === null) {
      // Unknown failure: the message and stack go to the log (scrubbed), never to the client.
      logger.error("unhandled_error", { requestId: id, route: matchedRoute(req), error });
    }
    const api = known ?? new ApiError("internal", "Something went wrong");
    for (const [name, value] of Object.entries(api.headers)) res.setHeader(name, value);
    res.status(api.status).json(errorBody(api.code, api.message, id, api.details));
  };
}
