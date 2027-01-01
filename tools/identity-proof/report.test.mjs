// Run with: node --test tools/identity-proof/
// Values are built at run time. The test feeds the reporter lines that contain every kind of secret the proof handles and
// checks that none of them reaches the output.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { redact, registerUrl, registerValues } from "../rls-proof/redact.mjs";
import { createReporter, describeError } from "./report.mjs";

function capture() {
  const lines = [];
  return { lines, report: createReporter({ write: (l) => lines.push(l), redact }) };
}

test("checks print PASS or FAIL, count, and end with a summary line", () => {
  const { lines, report } = capture();
  report.heading("one");
  report.check("first", true);
  report.check("second", false, "42501");
  report.info("a note");
  const summary = report.summary("local");
  assert.deepEqual(lines, [
    "\n== one ==",
    "PASS  first",
    "FAIL  second - 42501",
    "INFO  a note",
    "\n1 FAILED (2 checks, target=local)",
  ]);
  assert.equal(summary.failed, 1);
  assert.equal(summary.total, 2);
});

test("all green ends with ALL PASSED and a count", () => {
  const { lines, report } = capture();
  report.check("a", true);
  report.check("b", true);
  report.summary("supabase");
  assert.equal(lines.at(-1), "\nALL PASSED (2 checks, target=supabase)");
});

test("an error that stopped the run is never reported as ALL PASSED", () => {
  const { lines, report } = capture();
  report.check("a", true);
  report.summary("local", { stopped: true });
  assert.match(lines.at(-1), /RUN STOPPED BY AN ERROR \(1 checks/);
  assert.ok(!lines.at(-1).includes("ALL PASSED"));
});

test("a URL, password, host, token, cookie, bearer value and email in any line or detail never reach the output", () => {
  const password = randomBytes(18).toString("hex");
  const ref = "proj" + randomBytes(5).toString("hex");
  const host = `pool-${randomBytes(3).toString("hex")}.example.test`;
  const url = `postgresql://postgres.${ref}:${password}@${host}:5432/postgres`;
  const bearer = randomBytes(24).toString("base64url");
  const cookieValue = randomBytes(24).toString("base64url");
  const email = `${randomBytes(4).toString("hex")}-session-a@example.test`;
  const invitation = randomBytes(32).toString("base64url");
  registerUrl(url);
  registerValues(bearer, cookieValue, invitation, email);

  const { lines, report } = capture();
  report.heading(`mode ${url}`);
  report.info(`connect to ${url} failed`);
  report.info(`host ${host} user postgres.${ref}`);
  report.check(`name with ${email}`, true, `detail ${password}`);
  report.check("sign-in", false, `header Authorization: Bearer ${bearer}`);
  report.check("cookie", false, `set-cookie: better-auth.session_token=${cookieValue}; Path=/`);
  report.check("invitation", false, `token ${invitation}`);
  report.info(
    describeError(
      Object.assign(new Error(`password authentication failed for ${url}`), { code: "28P01" }),
    ),
  );
  const out = lines.join("\n");
  for (const secret of [password, ref, host, bearer, cookieValue, invitation, email, url]) {
    assert.ok(!out.includes(secret), `leaked: ${secret.slice(0, 6)}...`);
  }
  assert.match(out, /28P01/, "the error code stays readable");
});

test("an unregistered email, bearer value, cookie and connection string are removed too", () => {
  const { lines, report } = capture();
  const bearer = randomBytes(24).toString("base64url");
  const cookieValue = randomBytes(24).toString("base64url");
  report.info(`x ${randomBytes(3).toString("hex")}@${"example"}.test y`);
  report.info(`Bearer ${bearer}`);
  report.info(`__Secure-better-auth.session_token=${cookieValue}`);
  report.info("postgres://user:pw@host/db");
  const out = lines.join("\n");
  assert.ok(!out.includes(bearer));
  assert.ok(!out.includes(cookieValue));
  assert.ok(!out.includes("@example"));
  assert.ok(!out.includes("postgres://"));
});

test("describeError gives the code and message of an Error, and a string otherwise", () => {
  assert.equal(describeError(Object.assign(new Error("boom"), { code: "XX000" })), "XX000: boom");
  assert.equal(describeError(new Error("plain")), "plain");
  assert.equal(describeError("text"), "text");
});
