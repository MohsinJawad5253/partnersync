// Small harness for the spike: HTTP helper, per-instance server boot, item bookkeeping.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import express from "express";
import { fromNodeHeaders, toNodeHandler } from "better-auth/node";
import { makeAuth } from "./auth.mjs";
import { url } from "./config.mjs";
import { makePool } from "./pgutil.mjs";
import { safeJson } from "./sink.mjs";

export const resetCapture = new AsyncLocalStorage();

export function createReporter(sink) {
  const items = new Map();
  let current = null;
  return {
    items,
    begin(n, title) {
      current = n;
      items.set(n, { title, pass: true, failures: [] });
      sink.out(`\n== Item ${n}: ${title} ==`);
    },
    use(n) {
      current = n;
    },
    assert(cond, msg) {
      const it = items.get(current);
      if (!cond) {
        it.pass = false;
        it.failures.push(msg);
      }
      sink.out(`  ${cond ? "ok  " : "FAIL"} ${msg}`);
      return Boolean(cond);
    },
    info: (msg) => sink.out(`  info ${msg}`),
    finding: (letter, msg) => sink.out(`FINDING ${letter}: ${msg}`),
    fail(n, msg) {
      const it = items.get(n);
      it.pass = false;
      it.failures.push(msg);
      sink.out(`  FAIL ${msg}`);
    },
  };
}

export async function http(base, method, path, { body, headers = {} } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    redirect: "manual",
    headers: { "content-type": "application/json", origin: base, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, headers: res.headers, json, text };
}

// Starts a real Express 5 server on 127.0.0.1 (ephemeral port) with Better Auth mounted BEFORE body parsing,
// then builds the auth instance with that base URL. Returns handles for the checks.
export async function bootInstance({
  name,
  sink,
  stats,
  secret,
  authOptions = {},
  connection = "pooled",
}) {
  const state = { handler: null, auth: null };
  const app = express();
  // Better Auth first, so it reads the raw body itself. https://www.better-auth.com/docs/integrations/express
  app.all("/api/auth/*splat", (req, res) => state.handler(req, res));
  app.use(express.json());
  app.get("/me", async (req, res) => {
    const session = await state.auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
    if (!session) return res.status(401).json({ error: "unauthenticated" });
    res.json({ userId: session.user.id });
  });
  // Our own endpoint: returns the reset token in the SAME response (finding e). Capture is per request.
  app.post("/admin/reset-link", async (req, res) => {
    const store = {};
    await resetCapture.run(store, () =>
      state.auth.api.requestPasswordReset({ body: { email: req.body.email } }),
    );
    res.json({ token: store.token ?? null });
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const pool = makePool({
    connectionString: url("partnersync_auth", { pooled: connection === "pooled" }),
    sink,
    tag: name,
    stats,
  });
  const captured = [];
  state.auth = makeAuth({
    pool,
    baseURL: base,
    secret,
    log: (src, level, message, args) =>
      sink.quiet(`[${src}:${name}:${level}] ${message} ${safeJson(args)}`),
    onResetToken: (token) => {
      sink.register("reset-token", token);
      captured.push(token);
      const store = resetCapture.getStore();
      if (store) store.token = token;
    },
    ...authOptions,
  });
  state.handler = toNodeHandler(state.auth);
  return {
    name,
    auth: state.auth,
    base,
    pool,
    captured,
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await pool.end().catch(() => {});
    },
  };
}

export const randomSecret = () => randomBytes(32).toString("hex");
