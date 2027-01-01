// Run with: node --test tools/identity-proof/
import { test } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import {
  KNOWN_TABLES,
  assessData,
  emailPatternFor,
  isRunId,
  newRunId,
  orgName,
  orgNamePatternFor,
  runOfEmail,
  runOfOrgName,
  unknownTables,
  userEmail,
} from "./markers.mjs";

const RUN = "0a1b2c3d";
const OTHER = "ffffffff";
const facts = (over = {}) => ({
  tables: [...KNOWN_TABLES],
  orgNames: [],
  userEmails: [],
  verificationRows: 0,
  ...over,
});

test("run ids are 8 hex characters and come from the random source they are given", () => {
  const id = newRunId(randomBytes);
  assert.ok(isRunId(id));
  assert.equal(
    newRunId(() => Buffer.from([0, 1, 2, 255])),
    "000102ff",
  );
  assert.equal(isRunId("xyz"), false);
  assert.equal(isRunId("0A1B2C3D"), false);
});

test("names and emails round-trip to their run id, and nothing else matches", () => {
  for (const mode of ["session", "transaction"]) {
    for (const which of ["a", "b"]) assert.equal(runOfOrgName(orgName(RUN, mode, which)), RUN);
    for (const who of ["a", "b", "invitee"])
      assert.equal(runOfEmail(userEmail(RUN, mode, who)), RUN);
  }
  for (const name of [
    "Org A",
    `identity-proof-${RUN}-session-c`,
    `identity-proof-${RUN}-other-a`,
    ` identity-proof-${RUN}-session-a`,
    `identity-proof-${RUN}-session-a `,
    `identity-proof-${RUN}-session-a-extra`,
    `x-identity-proof-${RUN}-session-a`,
  ]) {
    assert.equal(runOfOrgName(name), null, name);
  }
  for (const email of [
    "someone@example.test",
    `${RUN}-session-a@example.com`,
    `${RUN}-session-x@example.test`,
    `${RUN}-session-a@example.test.evil.test`,
    `x${RUN}-session-a@example.test`,
  ]) {
    assert.equal(runOfEmail(email), null, email);
  }
});

test("the SQL patterns match exactly the names of one run", () => {
  const org = new RegExp(orgNamePatternFor(RUN));
  assert.ok(org.test(orgName(RUN, "session", "a")));
  assert.ok(!org.test(orgName(OTHER, "session", "a")));
  const mail = new RegExp(emailPatternFor(RUN));
  assert.ok(mail.test(userEmail(RUN, "transaction", "invitee")));
  assert.ok(!mail.test(userEmail(OTHER, "transaction", "invitee")));
  assert.ok(!mail.test(`${RUN}-session-a@exampleXtest`));
});

test("a project that holds only this proof's data is accepted", () => {
  const known = new Set([RUN]);
  const verdict = assessData(
    facts({
      orgNames: [orgName(RUN, "session", "a"), orgName(RUN, "transaction", "b")],
      userEmails: [userEmail(RUN, "session", "a"), userEmail(RUN, "session", "invitee")],
    }),
    known,
  );
  assert.deepEqual(verdict, { ok: true, reasons: [] });
  assert.equal(assessData(facts(), new Set()).ok, true, "a new, empty project is fine");
});

test("data that carries the shape but a run id nobody recorded is refused", () => {
  const verdict = assessData(
    facts({
      orgNames: [orgName(OTHER, "session", "a")],
      userEmails: [userEmail(OTHER, "session", "a")],
    }),
    new Set([RUN]),
  );
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reasons.length, 2);
});

test("an unmarked organisation, an unmarked person, a verification row or an unknown table is refused", () => {
  const known = new Set([RUN]);
  assert.equal(assessData(facts({ orgNames: ["Some Organisation"] }), known).ok, false);
  assert.equal(assessData(facts({ userEmails: ["person@example.test"] }), known).ok, false);
  assert.equal(assessData(facts({ verificationRows: 1 }), known).ok, false);
  const withTable = assessData(facts({ tables: [...KNOWN_TABLES, "ps_app.mous"] }), known);
  assert.equal(withTable.ok, false);
  assert.deepEqual(unknownTables(["ps_app.mous", "ps_app.audit_log"]), ["ps_app.mous"]);
});

test("the reasons are counts and table names, never a name or an email", () => {
  const secretName = "Real Partner Organisation " + randomBytes(4).toString("hex");
  const secretEmail = `real.${randomBytes(4).toString("hex")}@partner.example`;
  const verdict = assessData(
    facts({ orgNames: [secretName], userEmails: [secretEmail], verificationRows: 3 }),
    new Set(),
  );
  const text = verdict.reasons.join(" ");
  assert.ok(!text.includes(secretName));
  assert.ok(!text.includes(secretEmail));
  assert.match(text, /1 organisation/);
  assert.match(text, /1 user/);
  assert.match(text, /3 row/);
});
