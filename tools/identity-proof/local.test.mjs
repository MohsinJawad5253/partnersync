// Run with: node --test tools/identity-proof/
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_SUPERUSER_URL,
  assertLocalUrl,
  chooseSessionPort,
  localNames,
  localUrls,
  transactionPort,
} from "./local.mjs";
import { makeInject, STEPS, InjectedFailure } from "./inject.mjs";

test("local names are derived from a short lowercase prefix", () => {
  const n = localNames("abc");
  assert.equal(n.database, "abc_proof");
  assert.equal(n.admin, "abc_admin");
  assert.deepEqual(n.roles, { app: "abc_app", auth: "abc_auth", definer: "abc_definer" });
  assert.deepEqual(n.dataApiRoles, ["abc_anon", "abc_authenticated"]);
  assert.equal(localNames().prefix, "idrh");
  for (const bad of ["", "A", "1abc", "a-b", "a".repeat(11), "a b", "x;drop"]) {
    assert.throws(() => localNames(bad), /IDENTITY_PROOF_LOCAL_PREFIX/, bad);
  }
});

test("the rehearsal never names a hosted role: its roles are prefixed, not partnersync_*", () => {
  const n = localNames();
  for (const role of [n.admin, ...Object.values(n.roles), ...n.dataApiRoles]) {
    assert.ok(!/^(partnersync_|postgres$|anon$|authenticated$|supabase_)/.test(role), role);
  }
});

test("only a Postgres on this machine is accepted", () => {
  assert.doesNotThrow(() => assertLocalUrl(DEFAULT_SUPERUSER_URL));
  assert.doesNotThrow(() => assertLocalUrl("postgres://u:p@localhost:5432/d"));
  assert.throws(() => assertLocalUrl("postgres://u:p@db.example.test:5432/d"), /on this machine/);
  assert.throws(() => assertLocalUrl("postgres://u:p@10.0.0.5:5432/d"), /on this machine/);
});

test("with a session pooler running, session URLs use its port and transaction URLs the other", () => {
  const n = localNames();
  const u = localUrls(n, DEFAULT_SUPERUSER_URL, { transactionPort: 6432, sessionPort: 6433 });
  assert.equal(u.sessionIsDirect, false);
  assert.equal(new URL(u.appSession).port, "6433");
  assert.equal(new URL(u.authSession).port, "6433");
  assert.equal(new URL(u.appTransaction).port, "6432");
  assert.equal(new URL(u.authTransaction).port, "6432");
  assert.equal(new URL(u.admin).port, "54322", "the admin always connects directly");
  assert.equal(decodeURIComponent(new URL(u.appSession).username), n.roles.app);
  assert.equal(decodeURIComponent(new URL(u.admin).username), n.admin);
  assert.equal(new URL(u.admin).pathname, `/${n.database}`);
});

test("without a session pooler the direct connection stands in, and says so", () => {
  const u = localUrls(localNames(), DEFAULT_SUPERUSER_URL, {
    transactionPort: 6432,
    sessionPort: null,
  });
  assert.equal(u.sessionIsDirect, true);
  assert.equal(new URL(u.appSession).port, "54322");
});

test("the session port: default 6433 falls back when nothing listens, an explicit one must be reachable", async () => {
  const listening = async () => true;
  const silent = async () => false;
  assert.equal(await chooseSessionPort({}, listening), 6433);
  assert.equal(await chooseSessionPort({}, silent), null);
  assert.equal(await chooseSessionPort({ LOCAL_SESSION_POOLER_PORT: "7000" }, listening), 7000);
  await assert.rejects(
    chooseSessionPort({ LOCAL_SESSION_POOLER_PORT: "7000" }, silent),
    /nothing is listening/,
  );
  await assert.rejects(
    chooseSessionPort({ LOCAL_SESSION_POOLER_PORT: "abc" }, listening),
    /port number/,
  );
  await assert.rejects(
    chooseSessionPort({ LOCAL_SESSION_POOLER_PORT: "70000" }, listening),
    /port number/,
  );
});

test("the transaction port comes from LOCAL_POOLER_PORT (default 6432)", () => {
  assert.equal(transactionPort({}), 6432);
  assert.equal(transactionPort({ LOCAL_POOLER_PORT: "6500" }), 6500);
  assert.throws(() => transactionPort({ LOCAL_POOLER_PORT: "x" }), /port number/);
});

test("failure injection is honoured only by the local target, only for known steps", () => {
  assert.equal(makeInject({ target: "local", env: {} }).ignored, false);
  const local = makeInject({ target: "local", env: { IDENTITY_PROOF_FAIL_AT: "after-invite" } });
  assert.doesNotThrow(() => local.inject("after-bootstrap"));
  assert.throws(() => local.inject("after-invite"), InjectedFailure);
  const hosted = makeInject({
    target: "supabase",
    env: { IDENTITY_PROOF_FAIL_AT: "after-invite" },
  });
  assert.equal(hosted.ignored, true);
  assert.doesNotThrow(() => hosted.inject("after-invite"));
  assert.throws(
    () => makeInject({ target: "local", env: { IDENTITY_PROOF_FAIL_AT: "typo" } }),
    /must be one of/,
  );
  assert.ok(STEPS.includes("after-removal"));
});
