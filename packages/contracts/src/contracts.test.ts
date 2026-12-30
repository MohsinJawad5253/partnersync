import { describe, expect, it } from "vitest";
import {
  ERROR_CODES,
  ERROR_STATUS,
  ORGANIZATION_HEADER,
  errorBodySchema,
  healthResponseSchema,
} from "./index.js";

describe("contracts", () => {
  it("names the organisation header", () => {
    expect(ORGANIZATION_HEADER).toBe("X-Organization-Id");
  });

  it("gives every error code an HTTP status and nothing else", () => {
    expect(Object.keys(ERROR_STATUS).sort()).toEqual([...ERROR_CODES].sort());
    for (const status of Object.values(ERROR_STATUS)) {
      expect(status).toBeGreaterThanOrEqual(400);
      expect(status).toBeLessThan(600);
    }
  });

  it("accepts the documented error body and rejects extra or unknown fields", () => {
    const ok = { error: { code: "not_found", message: "Not found", requestId: "abc12345" } };
    expect(errorBodySchema.safeParse(ok).success).toBe(true);
    expect(errorBodySchema.safeParse({ error: { ...ok.error, code: "made_up" } }).success).toBe(
      false,
    );
    expect(errorBodySchema.safeParse({ error: { ...ok.error, stack: "x" } }).success).toBe(false);
    expect(errorBodySchema.safeParse({ ...ok, extra: 1 }).success).toBe(false);
  });

  it("accepts only status ok for health", () => {
    expect(healthResponseSchema.safeParse({ status: "ok" }).success).toBe(true);
    expect(healthResponseSchema.safeParse({ status: "down" }).success).toBe(false);
  });
});
