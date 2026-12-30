import { describe, expect, it } from "vitest";
import { REDACTED, createLogger, sanitize, scrubString } from "./logger.js";

function capture(level: "debug" | "info" | "warn" | "error" | "silent" = "debug") {
  const lines: string[] = [];
  const logger = createLogger({
    level,
    sink: (line) => lines.push(line),
    now: () => new Date("2026-12-30T10:00:00.000Z"),
  });
  return {
    logger,
    lines,
    parsed: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>),
  };
}

const TOKEN = "kT9xQ2mZ7vB4nL8pR1sW5yH3cJ6dF0gA";

describe("logger", () => {
  it("writes one JSON object per line with time, level and event", () => {
    const { logger, parsed } = capture();
    logger.info("hello", { requestId: "req-12345678", status: 200 });
    expect(parsed()).toEqual([
      {
        requestId: "req-12345678",
        status: 200,
        time: "2026-12-30T10:00:00.000Z",
        level: "info",
        event: "hello",
      },
    ]);
  });

  it("filters by level and goes quiet at silent", () => {
    const warn = capture("warn");
    warn.logger.debug("a");
    warn.logger.info("b");
    warn.logger.warn("c");
    warn.logger.error("d");
    expect(warn.parsed().map((l) => l["event"])).toEqual(["c", "d"]);
    const silent = capture("silent");
    silent.logger.error("x");
    expect(silent.lines).toEqual([]);
  });

  it("a field cannot overwrite time, level or event", () => {
    const { logger, parsed } = capture();
    logger.info("real", { level: "debug", event: "fake", time: "yesterday" });
    expect(parsed()[0]).toMatchObject({
      level: "info",
      event: "real",
      time: "2026-12-30T10:00:00.000Z",
    });
  });

  it.each([
    "authorization",
    "Authorization",
    "cookie",
    "Set-Cookie",
    "token",
    "x-invitation-token",
    "resetToken",
    "password",
    "newPassword",
    "secret",
    "BETTER_AUTH_SECRET",
    "email",
    "invitedEmail",
    "apiKey",
    "databaseUrl",
    "sessionId",
  ])("redacts the value of a field named %s whatever it holds", (key) => {
    const { logger, parsed } = capture();
    logger.info("x", { [key]: "plain value", nested: { [key]: { deep: 1 } } });
    const line = parsed()[0] as Record<string, unknown>;
    expect(line[key]).toBe(REDACTED);
    expect((line["nested"] as Record<string, unknown>)[key]).toBe(REDACTED);
  });

  it("scrubs email addresses, bearer values, URL credentials and token-like strings inside strings", () => {
    expect(scrubString("sign-in failed for person.name+tag@example.test today")).toBe(
      `sign-in failed for ${REDACTED} today`,
    );
    expect(scrubString("header was Bearer abc.def")).toBe(`header was Bearer ${REDACTED}`);
    expect(scrubString("connect postgres://app:hunter2@db.example.test:5432/x failed")).toBe(
      `connect postgres://${REDACTED}@db.example.test:5432/x failed`,
    );
    expect(scrubString(`token ${TOKEN} used`)).toBe(`token ${REDACTED} used`);
    const hex = "a".repeat(10) + "0123456789abcdef".repeat(4);
    expect(scrubString(hex)).toBe(REDACTED);
  });

  it("keeps UUIDs and ordinary words", () => {
    const id = "11111111-1111-4111-8111-111111111111";
    expect(scrubString(`organization ${id} not found`)).toBe(`organization ${id} not found`);
    expect(scrubString("GET /v1/invitations/:token")).toBe("GET /v1/invitations/:token");
  });

  it("scrubs errors (message and stack) and nested values, and truncates deep objects", () => {
    const error = new Error(`failed for a@example.test with ${TOKEN}`);
    const out = sanitize({
      error,
      list: [`x ${TOKEN}`],
      n: 1n,
      d: new Date(0),
      buf: Buffer.from("secret bytes"),
    }) as Record<string, unknown>;
    const text = JSON.stringify(out);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain("a@example.test");
    expect(out["n"]).toBe("1");
    expect(out["d"]).toBe("1970-01-01T00:00:00.000Z");
    expect(out["buf"]).toBe("[binary]");

    let deep: Record<string, unknown> = { leaf: TOKEN };
    for (let i = 0; i < 10; i += 1) deep = { next: deep };
    expect(JSON.stringify(sanitize(deep))).toContain("[truncated]");
    expect(JSON.stringify(sanitize(deep))).not.toContain(TOKEN);
  });

  it("copes with circular objects", () => {
    const a: Record<string, unknown> = { name: "a" };
    a["self"] = a;
    expect(() => sanitize(a)).not.toThrow();
  });
});
