// Run with: node --test tools/identity-proof/
// The command line of the real script, started as a child process. It needs no database and no built package: every
// case here ends before the script would connect to anything (bad arguments, a bad secrets file, `--check-file`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const RUN = join(dirname(fileURLToPath(import.meta.url)), "run.mjs");
const pw = () => randomBytes(24).toString("hex");

function run(args, env = {}) {
  const result = spawnSync(process.execPath, [RUN, ...args], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, ...env },
    timeout: 30000,
  });
  return { code: result.status, out: `${result.stdout}${result.stderr}` };
}

function secretsFile(mode = 0o600, drop = []) {
  const dir = mkdtempSync(join(tmpdir(), "idproof-cli-"));
  const ref = "ref" + randomBytes(5).toString("hex");
  const pass = { admin: pw(), app: pw(), auth: pw() };
  const url = (role, password, port) =>
    `postgresql://${role}.${ref}:${password}@pool-${ref}.example.test:${port}/postgres`;
  const all = {
    SUPABASE_ADMIN_DATABASE_URL: url("postgres", pass.admin, 5432),
    SUPABASE_APP_DATABASE_URL_SESSION: url("partnersync_app", pass.app, 5432),
    SUPABASE_APP_DATABASE_URL_TRANSACTION: url("partnersync_app", pass.app, 6543),
    SUPABASE_AUTH_DATABASE_URL_SESSION: url("partnersync_auth", pass.auth, 5432),
    SUPABASE_AUTH_DATABASE_URL_TRANSACTION: url("partnersync_auth", pass.auth, 6543),
  };
  const values = Object.fromEntries(Object.entries(all).filter(([key]) => !drop.includes(key)));
  const file = join(dir, "secrets.env");
  writeFileSync(
    file,
    Object.entries(values)
      .map(([k, v]) => `${k}=${v}`)
      .join("\n"),
    { mode: 0o600 },
  );
  chmodSync(file, mode);
  return {
    file,
    dir,
    ref,
    secrets: [...Object.values(pass), ref, `pool-${ref}.example.test`],
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("no arguments, an unknown target and an unknown option are usage errors (exit 2)", () => {
  for (const args of [[], ["hosted"], ["local", "--nope"], ["supabase"]]) {
    const { code, out } = run(args);
    assert.equal(code, 2, args.join(" "));
    assert.match(out, /usage:/);
  }
});

test("--check-file on a good file prints key names, exits 0 and shows no value", () => {
  const f = secretsFile();
  try {
    const { code, out } = run(["supabase", "--secrets-file", f.file, "--check-file"]);
    assert.equal(code, 0, out);
    assert.match(out, /present \(5\/5\)/);
    assert.match(out, /FILE OK/);
    for (const secret of f.secrets) assert.ok(!out.includes(secret), "a value leaked");
  } finally {
    f.done();
  }
});

test("--check-file names the missing keys and exits 2", () => {
  const f = secretsFile(0o600, ["SUPABASE_AUTH_DATABASE_URL_TRANSACTION"]);
  try {
    const { code, out } = run(["supabase", "--secrets-file", f.file, "--check-file"]);
    assert.equal(code, 2);
    assert.match(out, /missing \(1\): SUPABASE_AUTH_DATABASE_URL_TRANSACTION/);
    assert.match(out, /FILE NOT READY/);
    for (const secret of f.secrets) assert.ok(!out.includes(secret));
  } finally {
    f.done();
  }
});

test("a secrets file that others can read is refused before anything else happens", () => {
  const f = secretsFile(0o644);
  try {
    for (const extra of [["--check-file"], []]) {
      const { code, out } = run(["supabase", "--secrets-file", f.file, ...extra]);
      assert.equal(code, 2);
      assert.match(out, /chmod 600/);
      for (const secret of f.secrets) assert.ok(!out.includes(secret));
    }
  } finally {
    f.done();
  }
});

test("a secrets file inside the repository is refused", () => {
  const repoFile = join(dirname(fileURLToPath(import.meta.url)), "run.mjs");
  const { code, out } = run(["supabase", "--secrets-file", repoFile, "--check-file"]);
  assert.equal(code, 2);
  assert.match(out, /outside the repository/);
});

test("PARTNERSYNC_SECRETS_FILE names the file when the option is absent", () => {
  const f = secretsFile();
  try {
    const { code } = run(["supabase", "--check-file"], { PARTNERSYNC_SECRETS_FILE: f.file });
    assert.equal(code, 0);
  } finally {
    f.done();
  }
});
