// Log scan (P1-05 acceptance): token-like strings sent in the path, query, headers and body, and put inside thrown
// error messages, appear nowhere in the captured log output, and not in error responses either.
import request from "supertest";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineRoute } from "./routes/declare.js";
import { makeTestApp, testRoutes } from "./test-support/app.js";

const TOKEN = "Zm9vYmFyLXRva2VuLTEyMzQ1Njc4OTBhYmNkZWY";
const RESET_TOKEN = "d3b07384d113edec49eaa6238ad5ff00d3b07384d113edec49eaa6238ad5ff00";
const EMAIL = "person.name@example.test";
const PASSWORD_TEXT = "correct-horse-battery-staple-9";
const FORBIDDEN = [TOKEN, RESET_TOKEN, EMAIL, PASSWORD_TEXT, "hunter2pass", "person.name"];

const throwing = [
  defineRoute({
    method: "get",
    path: "/v1/test/throws-secrets",
    summary: "Throws an error that quotes secrets",
    auth: "public",
    handler: () => {
      throw new Error(
        `sign-in failed for ${EMAIL}: token ${TOKEN}, Bearer ${TOKEN}, password=${PASSWORD_TEXT}, ` +
          "connect postgres://app:hunter2pass@db.example.test:5432/x",
      );
    },
  }),
  defineRoute({
    method: "post",
    path: "/v1/test/rejects",
    summary: "Rejects with an error that quotes the body",
    auth: "public",
    body: z.strictObject({ note: z.string() }),
    handler: async (ctx) => {
      await Promise.resolve();
      throw new Error(`could not store ${ctx.body.note}`);
    },
  }),
];

function assertClean(label: string, text: string) {
  for (const secret of FORBIDDEN)
    expect(text, `${label} contains ${secret.slice(0, 8)}...`).not.toContain(secret);
}

describe("secrets never reach the log or an error response", () => {
  it("survives requests that carry tokens everywhere and errors that quote them", async () => {
    const { app, rawLog } = makeTestApp({ extraRoutes: [...testRoutes, ...throwing] });
    const responses: { status: number; text: string; headers: string }[] = [];
    const record = (res: request.Response) =>
      void responses.push({
        status: res.status,
        text: res.text,
        headers: JSON.stringify(res.headers),
      });

    // path
    record(await request(app).get(`/v1/invitations/${TOKEN}`));
    record(await request(app).get(`/v1/auth/reset-password/${RESET_TOKEN}?token=${RESET_TOKEN}`));
    record(await request(app).delete(`/v1/test/boom/${TOKEN}`));
    // query
    record(
      await request(app).get(
        `/v1/test/public?token=${TOKEN}&email=${EMAIL}&password=${PASSWORD_TEXT}`,
      ),
    );
    record(await request(app).get(`/v1/test/members?token=${TOKEN}`).set("x-test-user", "ann"));
    // headers
    record(
      await request(app)
        .get("/v1/test/session")
        .set("Authorization", `Bearer ${TOKEN}`)
        .set("Cookie", `better-auth.session_token=${TOKEN}; other=${RESET_TOKEN}`)
        .set("x-invitation-token", TOKEN)
        .set("X-Organization-Id", `${TOKEN}`),
    );
    record(
      await request(app)
        .get("/v1/test/public")
        .set("Origin", `https://${EMAIL}`)
        .set("Referer", `https://x.example.test/?t=${TOKEN}`),
    );
    // body: valid, invalid, malformed, oversized
    record(await request(app).post("/v1/test/public-change").send({ name: TOKEN }));
    record(
      await request(app)
        .post("/v1/test/public-change")
        .send({ name: "x", password: PASSWORD_TEXT, email: EMAIL, token: TOKEN }),
    );
    record(
      await request(app)
        .post("/v1/test/public-change")
        .set("Content-Type", "application/json")
        .send(`{"name": "${TOKEN}", "email": "${EMAIL}", oops`),
    );
    record(
      await request(app)
        .post("/v1/test/public-change")
        .send({ name: `${TOKEN}${"x".repeat(200_000)}` }),
    );
    // thrown and rejected errors that quote secrets
    record(await request(app).get("/v1/test/throws-secrets"));
    record(
      await request(app)
        .post("/v1/test/rejects")
        .send({ note: `${TOKEN} ${EMAIL} ${PASSWORD_TEXT}` }),
    );
    // a signed-in organisation request that fails authorisation
    record(
      await request(app)
        .get("/v1/test/members")
        .set("x-test-user", EMAIL)
        .set("X-Organization-Id", "11111111-1111-4111-8111-111111111111"),
    );

    expect(responses.map((r) => r.status)).toEqual([
      404, 404, 500, 200, 400, 401, 200, 201, 400, 400, 413, 500, 500, 404,
    ]);

    const log = rawLog();
    expect(log.length).toBeGreaterThan(0);
    assertClean("log", log);
    for (const [i, r] of responses.entries()) {
      assertClean(`response ${i} body`, r.text);
      assertClean(`response ${i} headers`, r.headers);
    }

    // The log did record the failures (so the scan is not passing on an empty log) and they are scrubbed, not dropped.
    expect(log).toContain("unhandled_error");
    expect(log).toContain("[redacted]");
    expect(log.split("\n").filter((l) => l.includes('"event":"http_request"'))).toHaveLength(
      responses.length,
    );
  });

  it("logs a client-chosen request id that looks like a token in scrubbed form", async () => {
    const { app, rawLog } = makeTestApp();
    await request(app).get("/v1/test/public").set("X-Request-Id", TOKEN);
    expect(rawLog()).not.toContain(TOKEN);
  });
});
