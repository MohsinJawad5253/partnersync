import { ERROR_CODES, errorBodySchema, healthResponseSchema } from "@partnersync/contracts";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { makeTestApp } from "./test-support/app.js";

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe("health", () => {
  it("answers 200 with the contract shape, with no session and no database", async () => {
    const { app } = makeTestApp();
    const res = await request(app).get("/v1/health");
    expect(res.status).toBe(200);
    expect(healthResponseSchema.parse(res.body)).toEqual({ status: "ok" });
  });

  it("sets the security headers and hides the framework", async () => {
    const { app } = makeTestApp();
    const res = await request(app).get("/v1/health");
    expect(res.headers["x-powered-by"]).toBeUndefined();
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
    expect(res.headers["etag"]).toBeUndefined();
  });

  it("sets the same headers on errors", async () => {
    const { app } = makeTestApp();
    const res = await request(app).get("/v1/nothing-here");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
  });
});

describe("request id", () => {
  it("generates one and echoes it in the header and in error bodies", async () => {
    const { app } = makeTestApp();
    const ok = await request(app).get("/v1/health");
    expect(ok.headers["x-request-id"]).toMatch(ID);
    const bad = await request(app).get("/v1/nope");
    expect(bad.body.error.requestId).toBe(bad.headers["x-request-id"]);
  });

  it("keeps a safe incoming id", async () => {
    const { app } = makeTestApp();
    const res = await request(app).get("/v1/health").set("X-Request-Id", "client-req_0001");
    expect(res.headers["x-request-id"]).toBe("client-req_0001");
  });

  it.each([
    ["too short", "abc"],
    ["too long", "a".repeat(37)],
    ["header injection characters", "abcdefgh<script>"],
    ["spaces", "abcd efgh ijkl"],
    ["a dot", "abcdefgh.ijkl"],
  ])("replaces an unsafe incoming id (%s)", async (_label, value) => {
    const { app } = makeTestApp();
    const res = await request(app).get("/v1/health").set("X-Request-Id", value);
    expect(res.headers["x-request-id"]).toMatch(ID);
  });
});

describe("errors", () => {
  it("404 for an unknown route uses the contract shape", async () => {
    const { app } = makeTestApp();
    const res = await request(app).get("/v1/unknown");
    expect(res.status).toBe(404);
    expect(errorBodySchema.parse(res.body).error.code).toBe("not_found");
  });

  it("404 for a known path with the wrong method", async () => {
    const { app } = makeTestApp();
    const res = await request(app).post("/v1/health").send({});
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("not_found");
  });

  it("answers a thrown error with 500 and a fixed message, and logs it with the request id", async () => {
    const { app, logs } = makeTestApp();
    const res = await request(app).delete("/v1/test/boom/now");
    expect(res.status).toBe(500);
    expect(errorBodySchema.parse(res.body)).toEqual({
      error: {
        code: "internal",
        message: "Something went wrong",
        requestId: res.headers["x-request-id"],
      },
    });
    const entry = logs.find((l) => l["event"] === "unhandled_error");
    expect(entry).toMatchObject({
      requestId: res.headers["x-request-id"],
      route: "/v1/test/boom/:what",
    });
    expect(JSON.stringify(entry)).toContain("boom now");
  });

  it("answers bad JSON with 400 bad_request and does not echo the body", async () => {
    const { app } = makeTestApp();
    const res = await request(app)
      .post("/v1/test/public-change")
      .set("Content-Type", "application/json")
      .send('{"name": "x", oops');
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({
      code: "bad_request",
      message: "The request body is not valid JSON",
    });
    expect(JSON.stringify(res.body)).not.toContain("oops");
    expect(errorBodySchema.safeParse(res.body).success).toBe(true);
  });

  it("answers a body over the limit with 413 payload_too_large", async () => {
    const { app } = makeTestApp();
    const res = await request(app)
      .post("/v1/test/public-change")
      .set("Content-Type", "application/json")
      .send(JSON.stringify({ name: "x".repeat(200_000) }));
    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe("payload_too_large");
  });

  it("answers an unsupported charset with a 400, not a 500", async () => {
    const { app } = makeTestApp();
    const res = await request(app)
      .post("/v1/test/public-change")
      .set("Content-Type", "application/json; charset=utf-7")
      .send("{}");
    expect(res.status).toBe(400);
    expect(errorBodySchema.safeParse(res.body).success).toBe(true);
  });

  it("answers invalid input with 400 validation_failed and no field text", async () => {
    const { app } = makeTestApp();
    const wrongType = await request(app)
      .post("/v1/test/public-change")
      .send({ name: 5, extra: "yes" });
    expect(wrongType.status).toBe(400);
    expect(wrongType.body.error).toMatchObject({
      code: "validation_failed",
      message: "The request body is not valid",
    });
    expect(JSON.stringify(wrongType.body)).not.toContain("extra");
    const noBody = await request(app).post("/v1/test/public-change");
    expect(noBody.status).toBe(400);
    expect(noBody.body.error.code).toBe("validation_failed");
    const text = await request(app)
      .post("/v1/test/public-change")
      .set("Content-Type", "text/plain")
      .send("name");
    expect(text.status).toBe(400);
  });

  it("validates a valid input and answers the declared success status", async () => {
    const { app } = makeTestApp();
    const res = await request(app).post("/v1/test/public-change").send({ name: "Org" });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ ok: true });
  });

  it("fails closed when a handler returns a field its schema does not list", async () => {
    const { app, logs } = makeTestApp();
    const res = await request(app).get("/v1/test/leaky");
    expect(res.status).toBe(500);
    expect(res.text).not.toContain("do-not-send");
    expect(logs.some((l) => l["event"] === "response_schema_mismatch")).toBe(true);
  });

  it("only uses error codes the contract lists", async () => {
    const { app } = makeTestApp();
    const res = await request(app).get("/v1/unknown");
    expect(ERROR_CODES).toContain(res.body.error.code);
  });
});

describe("request log", () => {
  it("records method, route pattern, status, duration and request id, never the path or query", async () => {
    const { app, logs } = makeTestApp();
    await request(app).delete("/v1/test/boom/secretword?x=1");
    const entry = logs.find((l) => l["event"] === "http_request");
    expect(entry).toMatchObject({ method: "DELETE", route: "/v1/test/boom/:what", status: 500 });
    expect(typeof entry?.["durationMs"]).toBe("number");
    expect(typeof entry?.["requestId"]).toBe("string");
    expect(JSON.stringify(logs.filter((l) => l["event"] === "http_request"))).not.toContain(
      "secretword",
    );
  });

  it("logs unmatched requests as `unmatched`", async () => {
    const { app, logs } = makeTestApp();
    await request(app).get("/v1/some/path/with/a/token-like-segment");
    expect(logs.find((l) => l["event"] === "http_request")).toMatchObject({
      route: "unmatched",
      status: 404,
    });
  });
});

describe("blocked routes", () => {
  it("answers GET /v1/auth/reset-password/:token with the generic 404 and nothing else", async () => {
    const { app } = makeTestApp();
    const res = await request(app).get("/v1/auth/reset-password/some-valid-looking-token");
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("not_found");
    expect(res.headers["location"]).toBeUndefined();
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
  });
});

describe("the extension point for routers mounted before body parsing", () => {
  it("runs after the request id and the blocked routes, and before express.json", async () => {
    let seenBody: unknown = "not set";
    let seenId: unknown;
    const { app } = makeTestApp({
      mountBeforeBody: (a) => {
        a.get(
          "/v1/auth/reset-password/:token",
          (_req, res) => void res.send("better-auth would answer this"),
        );
        a.post("/v1/pre/raw", (req, res) => {
          seenBody = req.body;
          seenId = res.locals["requestId"];
          res.json({ ok: true });
        });
      },
    });
    const blocked = await request(app).get("/v1/auth/reset-password/abc");
    expect(blocked.status).toBe(404); // the block wins even when something mounted later has the same path
    const raw = await request(app).post("/v1/pre/raw").send({ a: 1 });
    expect(raw.status).toBe(200);
    expect(seenBody).toBeUndefined(); // not parsed yet: the handler can read the raw stream
    expect(typeof seenId).toBe("string");
  });
});
