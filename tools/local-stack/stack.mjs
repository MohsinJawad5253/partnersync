// A throwaway local stack for the browser suite (apps/web/e2e) and the local demo (tools/local-stack/demo.mjs):
//   1. a throwaway database on the local Postgres (127.0.0.1:54322, no Docker commands here: the services must already
//      run, `docker compose up -d`), migrated with the repository's own migrations;
//   2. the BUILT API (apps/api/dist/server.js) on a free port;
//   3. one or more BUILT web servers (apps/web/server.mjs, NODE_ENV=production) on free ports;
//   4. `bootstrapAdmin`: the API's own bootstrap script (apps/api/dist/bootstrap.js) for an organisation and its Admin;
//   5. `stop`: stops ONLY the processes this module started (by PID), then drops the throwaway database and its roles.
//
// Everything is local and throwaway: every password, secret and token is generated when the stack starts. Nothing here
// reads a file of the repository except the built code, and nothing talks to a hosted service. Only a superuser URL of
// this machine is used (LOCAL_ADMIN_DATABASE_URL, default: the development value in .env.example), only to create and
// drop the throwaway database and the roles named e2e<4 characters>_*.
//
// A run that crashed leaves its database behind; the next start drops every `e2e*` database whose owner process is gone
// (the role comment holds the PID of the process that created it). A database whose process is alive is never touched.
import { spawn } from "node:child_process";
import { randomBytes, randomInt } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import pg from "pg";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const ADMIN_URL =
  process.env.LOCAL_ADMIN_DATABASE_URL ??
  "postgres://postgres:postgres-dev-only@127.0.0.1:54322/partnersync";
const MARK = "partnersync-e2e:";
const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const SUFFIXES = ["app", "auth", "definer", "migrator"];

const q = pg.escapeIdentifier;
const literal = pg.escapeLiteral;
const secret = (bytes = 24) => randomBytes(bytes).toString("base64url");

async function oneShot(url, sql, values) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await client.query(sql, values);
  } finally {
    await client.end();
  }
}

function urlWith(base, user, password, database) {
  const url = new URL(base);
  url.username = user;
  url.password = password;
  url.pathname = `/${database}`;
  return url.toString();
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

async function dropObjects(prefix) {
  await oneShot(ADMIN_URL, `drop database if exists ${q(`${prefix}_db`)} with (force)`).catch(
    () => undefined,
  );
  for (const suffix of SUFFIXES) {
    const role = `${prefix}_${suffix}`;
    await oneShot(ADMIN_URL, `drop owned by ${q(role)}`).catch(() => undefined);
    await oneShot(ADMIN_URL, `drop role if exists ${q(role)}`).catch(() => undefined);
  }
}

/** Drops the databases and roles of earlier stacks whose process is gone. A live stack is never touched. */
export async function sweepDeadStacks() {
  const { rows } = await oneShot(
    ADMIN_URL,
    `select rolname, shobj_description(oid, 'pg_authid') as comment from pg_roles
     where rolname ~ '^e2e[a-z0-9]{4}_migrator$'`,
  );
  for (const { rolname, comment } of rows) {
    const owner =
      typeof comment === "string" && comment.startsWith(MARK)
        ? comment.slice(MARK.length).split(":")[0]
        : "";
    if (owner === "manual") continue; // made by database.mjs for a by-hand run: dropped only by `database.mjs drop`
    const pid = Number(owner);
    if (Number.isInteger(pid) && processAlive(pid)) continue;
    await dropObjects(rolname.slice(0, 7));
  }
}

/** Drops one throwaway database (and its roles) by the name `createThrowawayDatabase` gave it. */
export async function dropThrowawayDatabase(name) {
  const match = /^(e2e[a-z0-9]{4})_db$/.exec(name);
  if (match === null)
    throw new Error("That is not the name of a throwaway database made by this tool");
  requireLocalPostgres();
  await dropObjects(match[1]);
}

function requireLocalPostgres() {
  const host = new URL(ADMIN_URL).hostname;
  if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(host)) {
    throw new Error("The local stack only runs against a Postgres on this machine");
  }
}

/**
 * Creates a throwaway database and the migration role, applies the repository's migrations, and gives the product roles
 * random passwords. Returns the URLs (they hold throwaway passwords) and `dispose`. `keep`: made for a by-hand run
 * (database.mjs): no process owns it, so a later start does not sweep it away.
 */
export async function createThrowawayDatabase({ keep = false } = {}) {
  requireLocalPostgres();
  const migrationsEntry = path.join(ROOT, "packages/db/dist/index.js");
  if (!existsSync(migrationsEntry)) {
    throw new Error("packages/db is not built. Run `pnpm build` first.");
  }
  try {
    await oneShot(ADMIN_URL, "select 1");
  } catch {
    throw new Error(
      "Postgres is not reachable on 127.0.0.1:54322. Start the services with `docker compose up -d` and run `node tools/db-dev/setup.mjs`.",
    );
  }
  await sweepDeadStacks().catch(() => undefined);

  const prefix = `e2e${Array.from({ length: 4 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("")}`;
  const name = `${prefix}_db`;
  const roles = { app: `${prefix}_app`, auth: `${prefix}_auth`, definer: `${prefix}_definer` };
  const migrator = `${prefix}_migrator`;
  const passwords = { migrator: secret(), app: secret(), auth: secret() };

  try {
    await oneShot(
      ADMIN_URL,
      `create role ${q(migrator)} login createrole nosuperuser nocreatedb nobypassrls noreplication password ${literal(passwords.migrator)}`,
    );
    await oneShot(
      ADMIN_URL,
      `comment on role ${q(migrator)} is ${literal(`${MARK}${keep ? "manual" : process.pid}:${Date.now()}`)}`,
    );
    await oneShot(ADMIN_URL, `create database ${q(name)} owner ${q(migrator)}`);
    const migratorUrl = urlWith(ADMIN_URL, migrator, passwords.migrator, name);
    const { runMigrations } = await import(pathToFileURL(migrationsEntry).href);
    await runMigrations({ connectionString: migratorUrl, roles });
    for (const role of [roles.app, roles.auth]) {
      const password = role === roles.app ? passwords.app : passwords.auth;
      await oneShot(ADMIN_URL, `alter role ${q(role)} password ${literal(password)}`);
    }
    return {
      name,
      appUrl: urlWith(ADMIN_URL, roles.app, passwords.app, name),
      authUrl: urlWith(ADMIN_URL, roles.auth, passwords.auth, name),
      migratorUrl,
      dispose: () => dropObjects(prefix),
    };
  } catch (error) {
    await dropObjects(prefix);
    throw error;
  }
}

function freePort(taken) {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => (taken.has(port) ? freePort(taken).then(resolve, reject) : resolve(port)));
    });
  });
}

function startNode({ name, args, cwd, env, onLog }) {
  const child = spawn(process.execPath, args, {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const tail = [];
  const take = (chunk) => {
    for (const line of String(chunk).split("\n")) {
      if (line.trim() === "") continue;
      tail.push(line);
      if (tail.length > 60) tail.shift();
      onLog?.(name, line);
    }
  };
  child.stdout.on("data", take);
  child.stderr.on("data", take);
  let exit = null;
  const exited = new Promise((resolve) => {
    child.once("exit", (code, signal) => {
      exit = { code, signal };
      resolve(exit);
    });
  });
  child.once("error", (error) => take(`could not start: ${error.name}`));
  return {
    name,
    pid: child.pid,
    tail,
    exited,
    hasExited: () => exit !== null,
    killNow: () => child.kill("SIGKILL"),
    async stop() {
      if (exit !== null) return;
      child.kill("SIGTERM");
      const winner = await Promise.race([exited, sleep(8000).then(() => null)]);
      if (winner === null) {
        child.kill("SIGKILL");
        await exited;
      }
    },
  };
}

async function waitHealthy(label, url, processHandle, timeoutMs = 90_000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    if (processHandle.hasExited()) {
      throw new Error(
        `${label} stopped while starting. Last output:\n${processHandle.tail.slice(-12).join("\n")}`,
      );
    }
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(3000), redirect: "manual" });
      if (response.status === 200) return;
    } catch {
      // not listening yet
    }
    if (Date.now() > until) {
      throw new Error(`${label} did not answer ${url} within ${timeoutMs / 1000} seconds`);
    }
    await sleep(250);
  }
}

function baseEnv() {
  const env = { NEXT_TELEMETRY_DISABLED: "1" };
  for (const key of ["PATH", "HOME", "TMPDIR", "LANG"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/**
 * Starts the database, the API and the web servers. `webs` is a list of `{ key, clientIpSource }`; the key names the
 * server in the result. A failure stops whatever was started.
 */
export async function startStack({
  webs = [{ key: "main", clientIpSource: "socket" }],
  onLog,
} = {}) {
  const apiEntry = path.join(ROOT, "apps/api/dist/server.js");
  const bootstrapEntry = path.join(ROOT, "apps/api/dist/bootstrap.js");
  const webDir = path.join(ROOT, "apps/web");
  if (
    !existsSync(apiEntry) ||
    !existsSync(bootstrapEntry) ||
    !existsSync(path.join(webDir, ".next/BUILD_ID"))
  ) {
    throw new Error("The API or the web app is not built. Run `pnpm build` first.");
  }

  const taken = new Set();
  const apiPort = await freePort(taken);
  taken.add(apiPort);
  const webPorts = [];
  for (let i = 0; i < webs.length; i += 1) {
    const port = await freePort(taken);
    taken.add(port);
    webPorts.push(port);
  }
  const apiOrigin = `http://localhost:${apiPort}`;
  const webOrigins = webPorts.map((port) => `http://localhost:${port}`);
  const proxySecret = secret(36);
  const authSecret = secret(48);

  const started = [];
  let database = null;
  let stopped = false;
  const killAll = () => {
    for (const handle of started) if (!handle.hasExited()) handle.killNow();
  };
  process.once("exit", killAll);

  const stop = async () => {
    if (stopped) return;
    stopped = true;
    process.removeListener("exit", killAll);
    for (const handle of [...started].reverse()) await handle.stop().catch(() => undefined);
    if (database !== null) await database.dispose().catch(() => undefined);
  };

  try {
    database = await createThrowawayDatabase();
    const apiEnv = {
      ...baseEnv(),
      PS_ENV: "development",
      PORT: String(apiPort),
      DATABASE_URL: database.appUrl,
      AUTH_DATABASE_URL: database.authUrl,
      BETTER_AUTH_SECRET: authSecret,
      BASE_URL: apiOrigin,
      TRUSTED_ORIGINS: webOrigins.join(","),
      SIGNUP_MODE: "invitation",
      PROXY_SHARED_SECRET: proxySecret,
      LOG_LEVEL: "info",
    };
    const api = startNode({ name: "api", args: [apiEntry], cwd: ROOT, env: apiEnv, onLog });
    started.push(api);
    await waitHealthy("The API", `${apiOrigin}/v1/health`, api);

    const servers = {};
    for (let i = 0; i < webs.length; i += 1) {
      const spec = webs[i];
      const port = webPorts[i];
      const handle = startNode({
        name: `web-${spec.key}`,
        args: ["server.mjs"],
        cwd: webDir,
        env: {
          ...baseEnv(),
          NODE_ENV: "production",
          PS_ENV: "development",
          WEB_ORIGIN: webOrigins[i],
          API_BASE_URL: apiOrigin,
          PROXY_SHARED_SECRET: proxySecret,
          CLIENT_IP_SOURCE: spec.clientIpSource,
          WEB_PORT: String(port),
          WEB_HOST: "127.0.0.1",
        },
        onLog,
      });
      started.push(handle);
      servers[spec.key] = { origin: webOrigins[i], port };
    }
    for (let i = 0; i < webs.length; i += 1) {
      const handle = started[1 + i];
      await waitHealthy(`The web server (${webs[i].key})`, `${webOrigins[i]}/sign-in`, handle);
    }

    const bootstrapAdmin = ({ orgName, adminName, email, password }) =>
      new Promise((resolve, reject) => {
        const handle = startNode({
          name: "bootstrap",
          args: [bootstrapEntry],
          cwd: ROOT,
          env: {
            ...apiEnv,
            BOOTSTRAP_ORG_NAME: orgName,
            BOOTSTRAP_ADMIN_NAME: adminName,
            BOOTSTRAP_ADMIN_EMAIL: email,
            BOOTSTRAP_ADMIN_PASSWORD: password,
            BOOTSTRAP_DATABASE_URL: database.migratorUrl,
          },
        });
        void handle.exited.then(({ code }) => {
          const text = handle.tail.join("\n");
          const organizationId = /^organization_id=([0-9a-f-]{36})$/m.exec(text)?.[1];
          const userId = /^user_id=(\S+)$/m.exec(text)?.[1];
          if (code === 0 && organizationId !== undefined && userId !== undefined) {
            resolve({ organizationId, userId });
          } else {
            // The script prints a stage and a code, never a value (apps/api/src/bootstrap.ts).
            reject(
              new Error(
                `bootstrap failed: ${text
                  .split("\n")
                  .filter((l) => l.startsWith("bootstrap failed"))
                  .join(" ")}`,
              ),
            );
          }
        });
      });

    return {
      database: { name: database.name },
      api: { origin: apiOrigin, port: apiPort },
      webs: servers,
      trustedOrigins: webOrigins,
      bootstrapAdmin,
      apiLog: () => api.tail.slice(),
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
