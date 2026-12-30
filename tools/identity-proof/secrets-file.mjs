// The secrets file of the hosted identity proof (P1-13): where it may be, what it must hold, and a shape check that names
// KEYS only, never a value. Pure apart from the file system calls in `loadSecretsFile`, which take the file system as a
// parameter so the tests can use a temporary directory.
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, sep } from "node:path";

export const REQUIRED_KEYS = Object.freeze([
  "SUPABASE_ADMIN_DATABASE_URL",
  "SUPABASE_APP_DATABASE_URL_SESSION",
  "SUPABASE_APP_DATABASE_URL_TRANSACTION",
  "SUPABASE_AUTH_DATABASE_URL_SESSION",
  "SUPABASE_AUTH_DATABASE_URL_TRANSACTION",
]);

/** The hosted role names (the migrations' defaults). The proof refuses URLs for any other login role. */
export const HOSTED_ROLES = Object.freeze({
  app: "partnersync_app",
  auth: "partnersync_auth",
  definer: "partnersync_definer",
});

export const MIN_PASSWORD_LENGTH = 16;

export class SecretsFileError extends Error {
  constructor(message) {
    super(message);
    this.name = "SecretsFileError";
  }
}

/** `KEY=value` lines. Comment lines start with `#`. One pair of surrounding quotes is removed. */
export function parseEnv(text) {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) {
    if (/^\s*#/.test(line)) continue;
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2");
  }
  return out;
}

const REAL_FS = { existsSync, readFileSync, realpathSync, statSync };

/**
 * Reads the file only when it is safe to: it exists, is a regular file you own, lies outside the repository (after
 * following links), is not named `.env`, and is not readable or writable by group or others.
 * Messages never contain the path or any content.
 */
export function loadSecretsFile(file, { repoRoot, fs = REAL_FS, uid } = {}) {
  if (!file || !fs.existsSync(file)) throw new SecretsFileError("The secrets file does not exist");
  const real = fs.realpathSync(file);
  const root = fs.realpathSync(repoRoot);
  if (real === root || real.startsWith(root + sep)) {
    throw new SecretsFileError("Refusing: the secrets file must be outside the repository");
  }
  if (/^\.env(\..*)?$/.test(basename(real)) || /^\.env(\..*)?$/.test(basename(file))) {
    throw new SecretsFileError("Refusing: a file named .env is never read for hosted values");
  }
  const info = fs.statSync(real);
  if (typeof info.isFile === "function" && !info.isFile()) {
    throw new SecretsFileError("Refusing: the secrets file is not a regular file");
  }
  if (uid !== undefined && info.uid !== undefined && info.uid !== uid) {
    throw new SecretsFileError("Refusing: the secrets file belongs to another user");
  }
  if (info.mode & 0o077) {
    throw new SecretsFileError(
      "Refusing: the secrets file is readable or writable by other users. Run: chmod 600 <file>",
    );
  }
  return parseEnv(fs.readFileSync(real, "utf8"));
}

/** Parts of a pooler or direct URL. `role` is the part of the user name before the first dot; `ref` the rest. */
export function parsePgUrl(value) {
  if (typeof value !== "string" || value === "") return null;
  let u;
  try {
    u = new URL(value);
  } catch {
    return null;
  }
  if (u.protocol !== "postgres:" && u.protocol !== "postgresql:") return null;
  let login;
  let password;
  try {
    login = decodeURIComponent(u.username);
    password = decodeURIComponent(u.password);
  } catch {
    return null;
  }
  if (!login || !password || !u.hostname) return null;
  const dot = login.indexOf(".");
  return {
    role: dot < 0 ? login : login.slice(0, dot),
    ref: dot < 0 ? "" : login.slice(dot + 1),
    password,
    host: u.hostname,
    port: u.port || "5432",
    database: u.pathname.replace(/^\//, "") || "postgres",
  };
}

const RESERVED = /^(postgres|anon|authenticated|service_role|supabase_.*|pg_.*|partnersync_.*)$/;

/**
 * Checks the shape of the values. Returns problems that name KEYS only (never a value), and which required keys are
 * present or missing. A key that is present but wrong is listed as present and in `problems`.
 */
export function validateValues(values) {
  const present = REQUIRED_KEYS.filter((k) => (values[k] ?? "") !== "");
  const missing = REQUIRED_KEYS.filter((k) => (values[k] ?? "") === "");
  const unknown = Object.keys(values).filter((k) => !REQUIRED_KEYS.includes(k));
  const problems = [];
  const parsed = {};
  for (const key of present) {
    parsed[key] = parsePgUrl(values[key]);
    if (parsed[key] === null) {
      problems.push(`${key}: must be a postgres:// URL with a user name, a password and a host`);
    } else if (parsed[key].password.length < MIN_PASSWORD_LENGTH) {
      problems.push(`${key}: the password is shorter than ${MIN_PASSWORD_LENGTH} characters`);
    }
  }
  const ok = (key) => parsed[key] !== undefined && parsed[key] !== null;
  const A = {
    admin: "SUPABASE_ADMIN_DATABASE_URL",
    appS: "SUPABASE_APP_DATABASE_URL_SESSION",
    appT: "SUPABASE_APP_DATABASE_URL_TRANSACTION",
    authS: "SUPABASE_AUTH_DATABASE_URL_SESSION",
    authT: "SUPABASE_AUTH_DATABASE_URL_TRANSACTION",
  };

  if (ok(A.admin) && RESERVED.test(parsed[A.admin].role) && parsed[A.admin].role !== "postgres") {
    problems.push(`${A.admin}: the user must be the project's admin role (postgres.PROJECT_REF)`);
  }
  for (const key of [A.appS, A.appT]) {
    if (ok(key) && parsed[key].role !== HOSTED_ROLES.app) {
      problems.push(`${key}: the user must be ${HOSTED_ROLES.app}.PROJECT_REF`);
    }
  }
  for (const key of [A.authS, A.authT]) {
    if (ok(key) && parsed[key].role !== HOSTED_ROLES.auth) {
      problems.push(`${key}: the user must be ${HOSTED_ROLES.auth}.PROJECT_REF`);
    }
  }
  const samePassword = (a, b, what) => {
    if (ok(a) && ok(b) && parsed[a].password !== parsed[b].password) {
      problems.push(`${a} and ${b}: the ${what} password must be the same in both`);
    }
  };
  samePassword(A.appS, A.appT, "app role");
  samePassword(A.authS, A.authT, "auth role");
  const distinct = (a, b) => {
    if (ok(a) && ok(b) && parsed[a].password === parsed[b].password) {
      problems.push(`${a} and ${b}: must use different passwords`);
    }
  };
  distinct(A.admin, A.appS);
  distinct(A.admin, A.authS);
  distinct(A.appS, A.authS);

  // The three session-mode URLs name one server and port; the two transaction-mode URLs name another port of it.
  const where = (key) => `${parsed[key].host}:${parsed[key].port}`;
  const sessionKeys = [A.admin, A.appS, A.authS].filter(ok);
  if (new Set(sessionKeys.map(where)).size > 1) {
    problems.push(
      `${A.admin}, ${A.appS} and ${A.authS}: must use the same host and port (the session pooler)`,
    );
  }
  const transactionKeys = [A.appT, A.authT].filter(ok);
  if (new Set(transactionKeys.map(where)).size > 1) {
    problems.push(
      `${A.appT} and ${A.authT}: must use the same host and port (the transaction pooler)`,
    );
  }
  if (sessionKeys.length > 0 && transactionKeys.length > 0) {
    if (parsed[sessionKeys[0]].port === parsed[transactionKeys[0]].port) {
      problems.push(
        "the session URLs and the transaction URLs use the same port: the two modes must differ (5432 and 6543)",
      );
    }
    if (parsed[sessionKeys[0]].host !== parsed[transactionKeys[0]].host) {
      problems.push("the session URLs and the transaction URLs name different hosts");
    }
  }
  const everyKey = Object.keys(parsed).filter(ok);
  if (new Set(everyKey.map((k) => parsed[k].ref)).size > 1) {
    problems.push("the user names carry different project references (the part after the dot)");
  }
  if (new Set(everyKey.map((k) => parsed[k].database)).size > 1) {
    problems.push("the URLs name different databases");
  }
  return { present, missing, unknown, problems };
}

/** The lines `--check-file` prints: key names only. */
export function describeCheck(result) {
  const lines = [];
  lines.push(
    `present (${result.present.length}/${REQUIRED_KEYS.length}): ${result.present.join(", ") || "(none)"}`,
  );
  lines.push(`missing (${result.missing.length}): ${result.missing.join(", ") || "(none)"}`);
  if (result.unknown.length > 0) {
    lines.push(`ignored keys (${result.unknown.length}): ${result.unknown.join(", ")}`);
  }
  for (const p of result.problems) lines.push(`problem: ${p}`);
  const good = result.missing.length === 0 && result.problems.length === 0;
  lines.push(
    good ? "FILE OK: shape and permissions look right" : "FILE NOT READY: fix the lines above",
  );
  return { lines, ok: good };
}
