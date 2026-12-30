// Run with: node --test tools/rls-proof/redact.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { redact, registerUrl } from "./redact.mjs";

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
