// Run with: node --test tools/identity-proof/
// Every password below is built at run time, so no secret-shaped literal sits in the repository.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  REQUIRED_KEYS,
  SecretsFileError,
  describeCheck,
  loadSecretsFile,
  parseEnv,
  parsePgUrl,
  validateValues,
} from "./secrets-file.mjs";

const pw = () => randomBytes(24).toString("hex");
const REF = "ref" + randomBytes(6).toString("hex");

/** A complete, valid set of values (made up). */
function goodValues(over = {}) {
  const admin = pw();
  const app = pw();
  const auth = pw();
  const host = "pooler.example.test";
  const url = (role, password, port) =>
    `postgresql://${role}.${REF}:${password}@${host}:${port}/postgres`;
  return {
    SUPABASE_ADMIN_DATABASE_URL: url("postgres", admin, 5432),
    SUPABASE_APP_DATABASE_URL_SESSION: url("partnersync_app", app, 5432),
    SUPABASE_APP_DATABASE_URL_TRANSACTION: url("partnersync_app", app, 6543),
    SUPABASE_AUTH_DATABASE_URL_SESSION: url("partnersync_auth", auth, 5432),
    SUPABASE_AUTH_DATABASE_URL_TRANSACTION: url("partnersync_auth", auth, 6543),
    ...over,
  };
}

const toText = (values) =>
  Object.entries(values)
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "idproof-test-"));
  const repo = join(root, "repo");
  const outside = join(root, "outside");
  mkdirSync(repo);
  mkdirSync(outside);
  return { root, repo, outside, done: () => rmSync(root, { recursive: true, force: true }) };
}

test("parseEnv reads KEY=value lines, skips comments and removes one pair of quotes", () => {
  const out = parseEnv(`# comment\nA=1\n  B = "two words" \nbad line\nC='x'\nlower=no\n`);
  assert.deepEqual(out, { A: "1", B: "two words", C: "x" });
});

test("a good file is read", () => {
  const s = sandbox();
  try {
    const file = join(s.outside, "secrets.env");
    const values = goodValues();
    writeFileSync(file, toText(values), { mode: 0o600 });
    assert.deepEqual(loadSecretsFile(file, { repoRoot: s.repo }), values);
  } finally {
    s.done();
  }
});

test("a file inside the repository, or reached through a link into it, is refused", () => {
  const s = sandbox();
  try {
    const inside = join(s.repo, "secrets.env");
    writeFileSync(inside, "A=1", { mode: 0o600 });
    assert.throws(() => loadSecretsFile(inside, { repoRoot: s.repo }), /outside the repository/);
    const link = join(s.outside, "link.env");
    symlinkSync(inside, link);
    assert.throws(() => loadSecretsFile(link, { repoRoot: s.repo }), /outside the repository/);
  } finally {
    s.done();
  }
});

test("a file readable or writable by other users is refused", () => {
  const s = sandbox();
  try {
    const file = join(s.outside, "secrets.env");
    writeFileSync(file, "A=1");
    for (const mode of [0o644, 0o640, 0o620, 0o604, 0o666]) {
      chmodSync(file, mode);
      assert.throws(
        () => loadSecretsFile(file, { repoRoot: s.repo }),
        /chmod 600/,
        mode.toString(8),
      );
    }
    chmodSync(file, 0o400);
    assert.deepEqual(loadSecretsFile(file, { repoRoot: s.repo }), { A: "1" });
  } finally {
    s.done();
  }
});

test("a missing file, a directory, a file owned by someone else and a file named .env are refused", () => {
  const s = sandbox();
  try {
    assert.throws(
      () => loadSecretsFile(join(s.outside, "nope"), { repoRoot: s.repo }),
      /does not exist/,
    );
    assert.throws(() => loadSecretsFile(undefined, { repoRoot: s.repo }), /does not exist/);
    assert.throws(() => loadSecretsFile(s.outside, { repoRoot: s.repo }), SecretsFileError);
    const file = join(s.outside, "secrets.env");
    writeFileSync(file, "A=1", { mode: 0o600 });
    assert.throws(
      () => loadSecretsFile(file, { repoRoot: s.repo, uid: (process.getuid?.() ?? 0) + 1 }),
      /belongs to another user/,
    );
    const dotenv = join(s.outside, ".env");
    writeFileSync(dotenv, "A=1", { mode: 0o600 });
    assert.throws(() => loadSecretsFile(dotenv, { repoRoot: s.repo }), /\.env/);
  } finally {
    s.done();
  }
});

test("error messages never contain the path or the content", () => {
  const s = sandbox();
  try {
    const secret = pw();
    const file = join(s.outside, `name-${secret}.env`);
    writeFileSync(file, `K=${secret}`, { mode: 0o644 });
    try {
      loadSecretsFile(file, { repoRoot: s.repo });
      assert.fail("should refuse");
    } catch (error) {
      assert.ok(!String(error.message).includes(secret));
      assert.ok(!String(error.message).includes(s.outside));
    }
  } finally {
    s.done();
  }
});

test("parsePgUrl splits the pooler user name into role and project reference", () => {
  const password = pw();
  const parsed = parsePgUrl(
    `postgresql://partnersync_app.${REF}:${password}@h.example.test:6543/postgres`,
  );
  assert.deepEqual(parsed, {
    role: "partnersync_app",
    ref: REF,
    password,
    host: "h.example.test",
    port: "6543",
    database: "postgres",
  });
  assert.equal(parsePgUrl("not a url"), null);
  assert.equal(parsePgUrl("https://u:p@h/db"), null);
  assert.equal(parsePgUrl(`postgres://user@h/db`), null, "no password");
  assert.equal(parsePgUrl(""), null);
});

test("a complete, consistent set of values passes", () => {
  const result = validateValues(goodValues());
  assert.deepEqual(result.missing, []);
  assert.deepEqual(result.problems, []);
  assert.equal(describeCheck(result).ok, true);
});

test("missing keys are named, and a key that is only missing is not also a problem", () => {
  const values = goodValues();
  delete values.SUPABASE_AUTH_DATABASE_URL_SESSION;
  const result = validateValues(values);
  assert.deepEqual(result.missing, ["SUPABASE_AUTH_DATABASE_URL_SESSION"]);
  assert.equal(describeCheck(result).ok, false);
});

test("wrong roles, passwords and ports are problems", () => {
  const v = goodValues();
  const wrongRole = validateValues({
    ...v,
    SUPABASE_APP_DATABASE_URL_SESSION: v.SUPABASE_APP_DATABASE_URL_SESSION.replace(
      "partnersync_app",
      "partnersync_auth",
    ),
  });
  assert.ok(
    wrongRole.problems.some((p) => /SUPABASE_APP_DATABASE_URL_SESSION.*partnersync_app/.test(p)),
  );

  const other = validateValues({
    ...v,
    SUPABASE_APP_DATABASE_URL_TRANSACTION: goodValues().SUPABASE_APP_DATABASE_URL_TRANSACTION,
  });
  assert.ok(
    other.problems.some((p) => /same/.test(p)),
    "app passwords must match",
  );

  const samePort = validateValues({
    ...v,
    SUPABASE_APP_DATABASE_URL_TRANSACTION: v.SUPABASE_APP_DATABASE_URL_TRANSACTION.replace(
      ":6543",
      ":5432",
    ),
    SUPABASE_AUTH_DATABASE_URL_TRANSACTION: v.SUPABASE_AUTH_DATABASE_URL_TRANSACTION.replace(
      ":6543",
      ":5432",
    ),
  });
  assert.ok(samePort.problems.some((p) => /same port/.test(p)));

  const short = validateValues({
    ...v,
    SUPABASE_ADMIN_DATABASE_URL: "postgresql://postgres.x:short@h.example.test:5432/postgres",
  });
  assert.ok(short.problems.some((p) => /shorter than 16/.test(p)));

  const reserved = validateValues({
    ...v,
    SUPABASE_ADMIN_DATABASE_URL: v.SUPABASE_ADMIN_DATABASE_URL.replace(
      "postgres.",
      "partnersync_app.",
    ),
  });
  assert.ok(reserved.problems.some((p) => /admin role/.test(p)));
});

test("the same password for two roles, and different project references, are problems", () => {
  const v = goodValues();
  const app = parsePgUrl(v.SUPABASE_APP_DATABASE_URL_SESSION).password;
  const reuse = validateValues({
    ...v,
    SUPABASE_AUTH_DATABASE_URL_SESSION: v.SUPABASE_AUTH_DATABASE_URL_SESSION.replace(
      parsePgUrl(v.SUPABASE_AUTH_DATABASE_URL_SESSION).password,
      app,
    ),
  });
  assert.ok(reuse.problems.some((p) => /different passwords/.test(p)));
  const refs = validateValues({
    ...v,
    SUPABASE_AUTH_DATABASE_URL_TRANSACTION: v.SUPABASE_AUTH_DATABASE_URL_TRANSACTION.replace(
      REF,
      "other",
    ),
  });
  assert.ok(refs.problems.some((p) => /project references/.test(p)));
});

test("the check report names keys and never a value", () => {
  const v = goodValues();
  v.SUPABASE_APP_DATABASE_URL_SESSION = v.SUPABASE_APP_DATABASE_URL_SESSION.replace(
    "partnersync_app",
    "wrong_role",
  );
  delete v.SUPABASE_AUTH_DATABASE_URL_TRANSACTION;
  v.EXTRA_KEY_NAME = pw();
  const { lines } = describeCheck(validateValues(v));
  const text = lines.join("\n");
  for (const value of Object.values(v)) assert.ok(!text.includes(value), "a value leaked");
  for (const url of Object.values(v)) {
    const parsed = parsePgUrl(url);
    if (parsed) {
      assert.ok(!text.includes(parsed.password));
      assert.ok(!text.includes(parsed.host));
      assert.ok(!text.includes(parsed.ref));
    }
  }
  assert.match(text, /missing \(1\): SUPABASE_AUTH_DATABASE_URL_TRANSACTION/);
  assert.match(text, /ignored keys \(1\): EXTRA_KEY_NAME/);
  assert.match(text, /FILE NOT READY/);
  assert.equal(REQUIRED_KEYS.length, 5);
});
