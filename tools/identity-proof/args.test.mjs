// Run with: node --test tools/identity-proof/
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseArgs } from "./args.mjs";

test("the target is required and must be local or supabase", () => {
  assert.match(parseArgs([]).error, /local.*supabase/);
  assert.match(parseArgs(["hosted"]).error, /local.*supabase/);
  assert.equal(parseArgs(["--help"]).help, true);
});

test("local takes the cleanup options, the rehearsal helpers and nothing else", () => {
  assert.equal(parseArgs(["local"]).cleanup, false);
  assert.equal(parseArgs(["local", "--cleanup"]).cleanup, true);
  assert.equal(parseArgs(["local", "--cleanup-only"]).cleanupOnly, true);
  assert.equal(parseArgs(["local", "--reset"]).reset, true);
  assert.equal(parseArgs(["local", "--plant-stranger"]).plantStranger, true);
  assert.equal(parseArgs(["local", "--remove-stranger"]).removeStranger, true);
  assert.match(parseArgs(["local", "--check-file"]).error, /only for `supabase`/);
  assert.match(parseArgs(["local", "--secrets-file", "x"]).error, /only for `supabase`/);
  assert.match(parseArgs(["local", "--nope"]).error, /unknown option/);
});

test("supabase needs a secrets file, from the option or the environment", () => {
  assert.match(parseArgs(["supabase"], {}).error, /secrets file/);
  assert.equal(parseArgs(["supabase", "--secrets-file", "f"]).secretsFile, "f");
  assert.equal(parseArgs(["supabase"], { PARTNERSYNC_SECRETS_FILE: "g" }).secretsFile, "g");
  assert.equal(
    parseArgs(["supabase", "--secrets-file", "f"], { PARTNERSYNC_SECRETS_FILE: "g" }).secretsFile,
    "f",
  );
  assert.match(parseArgs(["supabase", "--secrets-file"]).error, /needs a file name/);
  assert.match(parseArgs(["supabase", "--secrets-file", "--cleanup"]).error, /needs a file name/);
});

test("the rehearsal helpers do not exist for supabase", () => {
  for (const flag of ["--reset", "--plant-stranger", "--remove-stranger"]) {
    assert.match(parseArgs(["supabase", "--secrets-file", "f", flag]).error, /only for `local`/);
  }
});

test("options that contradict each other are refused", () => {
  assert.match(parseArgs(["local", "--cleanup", "--cleanup-only"]).error, /either/);
  assert.match(parseArgs(["local", "--reset", "--plant-stranger"]).error, /only one/);
  assert.match(parseArgs(["local", "--reset", "--cleanup"]).error, /no cleanup option/);
  assert.match(
    parseArgs(["supabase", "--secrets-file", "f", "--check-file", "--cleanup"]).error,
    /no cleanup option/,
  );
});

test("a value is never echoed back in an error", () => {
  const long = "x".repeat(200);
  const message = parseArgs(["local", `--${long}`]).error;
  assert.ok(message.length < 100);
});
