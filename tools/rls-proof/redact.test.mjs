// Run with: node --test tools/rls-proof/redact.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { redact, registerUrl, registerValues } from "./redact.mjs";

test("passwords, hosts, users and project refs never survive redaction", () => {
  const url =
    "postgresql://postgres.abcdefghijklmnop:s3cr3t%21pw@aws-0-eu-west-1.pooler.supabase.com:5432/postgres";
  registerUrl(url);
  const text = `connect failed for ${url}; host aws-0-eu-west-1.pooler.supabase.com user postgres.abcdefghijklmnop pw s3cr3t!pw ref abcdefghijklmnop`;
  const out = redact(text);
  for (const leak of ["s3cr3t", "aws-0-eu-west-1", "abcdefghijklmnop", "pooler.supabase.com"]) {
    assert.ok(!out.includes(leak), `leaked ${leak}: ${out}`);
  }
});

test("unregistered connection strings and tokens are still removed", () => {
  // Built from pieces so no token-shaped literal exists in the repository (the secret scanner would flag it).
  const token = ["eyJ" + "hbGciOiJIUzI1NiJ9", "eyJ" + "yb2xlIjoiYW5vbiJ9", "abcdefghij"].join(".");
  const out = redact(`x postgres://u:p@h/db y ${token} z`);
  assert.ok(!out.includes("postgres://"));
  assert.ok(!out.includes("eyJ"));
});

test("ordinary text is unchanged", () => {
  assert.equal(redact("PASS  org A sees only its 2 rows"), "PASS  org A sees only its 2 rows");
});

// P1-13: the identity proof prints no email, bearer value, cookie or run-time secret. All values are built here at run
// time, so no secret-shaped literal sits in the repository.
test("registered run-time values (passwords, tokens, cookie values) are removed", () => {
  const password = "pw-" + randomBytes(12).toString("hex");
  const token = "tk-" + randomBytes(16).toString("base64url");
  registerValues(password, token, undefined, "ab");
  const out = redact(`failed with ${password} and ${token}; short ab stays`);
  assert.ok(!out.includes(password));
  assert.ok(!out.includes(token));
  assert.ok(out.includes("short ab stays"), "values under 4 characters are not registered");
});

test("an email address is removed even when it was never registered", () => {
  const out = redact("user " + "someone" + "@" + "example.test" + " was refused");
  assert.ok(!out.includes("someone"));
  assert.ok(out.includes("<redacted-email>"));
});

test("a Bearer value is removed even when it was never registered", () => {
  const value = randomBytes(24).toString("base64url");
  const out = redact(`header Authorization: Bearer ${value} sent`);
  assert.ok(!out.includes(value));
  assert.match(out, /Bearer <redacted>/);
});

test("a cookie that carries a session or a token is removed even when it was never registered", () => {
  const value = randomBytes(24).toString("base64url");
  for (const name of [
    "better-auth.session_token",
    "__Secure-better-auth.session_token",
    "csrf_token",
  ]) {
    const out = redact(`set-cookie: ${name}=${value}; Path=/; HttpOnly`);
    assert.ok(!out.includes(value), `leaked in ${name}`);
    assert.ok(out.includes("HttpOnly"), "attributes after the value stay readable");
  }
});

test("lines of the identity proof are not changed by the new rules", () => {
  for (const line of [
    "PASS  the app role logs in through the session pooler",
    "INFO  migrations: applied 7, skipped 0",
    "ALL PASSED (88 checks, target=supabase)",
    "REFUSED: 2 organisation(s) and 1 user(s) were not created by this proof",
  ]) {
    assert.equal(redact(line), line);
  }
});
