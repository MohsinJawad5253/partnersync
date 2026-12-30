// Keeps secrets out of anything the proof prints. The owner runs the hosted proof in a normal terminal
// and pastes the output, so every printed line goes through redact().
const secrets = new Set();

const add = (value) => {
  if (typeof value === "string" && value.length >= 4) secrets.add(value);
};

// Register everything sensitive in a connection string or URL: the whole string, user, password, host,
// and the project reference that Supabase puts after the dot in a pooler user name.
export function registerUrl(url) {
  if (!url) return;
  add(url);
  try {
    const u = new URL(url);
    // A bare role name such as "postgres" is not secret and would make the output unreadable; the project
    // reference after the dot in a pooler user name is registered below instead.
    for (const v of [u.password, u.hostname, u.search.slice(1)]) {
      add(v);
      try {
        add(decodeURIComponent(v));
      } catch {
        // not percent-encoded, nothing to add
      }
    }
    const login = decodeURIComponent(u.username);
    if (login.includes(".")) {
      add(login);
      add(login.split(".").slice(1).join("."));
    }
    const host = u.hostname.match(/^db\.([a-z0-9]+)\.supabase\.co$/);
    if (host) add(host[1]);
    const proj = u.hostname.match(/^([a-z0-9]+)\.supabase\.co$/);
    if (proj) add(proj[1]);
  } catch {
    // not a URL: the whole string is still registered
  }
}

export function registerValue(value) {
  add(value);
}

export function redact(text) {
  let out = String(text);
  for (const s of [...secrets].sort((a, b) => b.length - a.length))
    out = out.split(s).join("<redacted>");
  // Anything that still looks like a connection string or a JWT is removed too.
  out = out.replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, "<redacted-url>");
  out = out.replace(
    /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g,
    "<redacted-token>",
  );
  return out;
}

export function installRedactingConsole() {
  for (const m of ["log", "error", "warn", "info"]) {
    const original = console[m].bind(console);
    console[m] = (...args) =>
      original(
        ...args.map((a) =>
          typeof a === "string"
            ? redact(a)
            : redact(a instanceof Error ? a.message : JSON.stringify(a)),
        ),
      );
  }
}
