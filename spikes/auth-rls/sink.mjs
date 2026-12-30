// One place for everything the spike prints or logs. Every line is scanned for the token strings the
// run has seen (session, bearer, reset). A hit is counted and the line is printed with the token removed.
import { createHash } from "node:crypto";

export function createSink() {
  const known = new Map(); // fingerprint -> { label, variants }
  const lines = [];
  let leaks = 0;
  const leakLabels = new Set();

  const fingerprint = (value) => createHash("sha256").update(value).digest("hex").slice(0, 8);

  // Register a secret-ish string so any later appearance in output is detected. Pieces of a bearer token
  // (token and signature, split on ".") and the URL-encoded form are registered too.
  function register(label, value) {
    if (typeof value !== "string" || value.length < 12) return;
    const variants = new Set([value, encodeURIComponent(value)]);
    for (const piece of value.split(".")) if (piece.length >= 12) variants.add(piece);
    try {
      variants.add(decodeURIComponent(value));
    } catch {
      /* not URL-encoded */
    }
    known.set(fingerprint(value), { label, variants: [...variants] });
  }

  function scrub(line) {
    let clean = line;
    let hit = false;
    for (const { label, variants } of known.values()) {
      for (const v of variants) {
        if (clean.includes(v)) {
          hit = true;
          leakLabels.add(label);
          clean = clean.split(v).join(`<token:${label}>`);
        }
      }
    }
    return { clean, hit };
  }

  function out(line) {
    const raw = String(line);
    const { clean, hit } = scrub(raw);
    if (hit) leaks += 1;
    lines.push(raw);
    process.stdout.write(`${clean}\n`);
  }

  // Lines that are collected but never printed live (library logs, the SQL log). A token can be logged
  // before the spike has seen it, so the whole record is scanned again at the end with every token known.
  function quiet(line) {
    lines.push(String(line));
  }

  // Scans everything ever emitted against every token seen during the run. Returns the number of lines
  // that contain a token (live hits included).
  function finalScan() {
    let n = 0;
    for (const raw of lines) if (scrub(raw).hit) n += 1;
    return Math.max(n, leaks);
  }

  // Anything a library prints with console.* is captured here too: scanned, and printed with tokens removed.
  function installConsole() {
    for (const method of ["log", "info", "warn", "error", "debug"]) {
      console[method] = (...parts) => {
        const raw = parts.map((p) => (typeof p === "string" ? p : safeJson(p))).join(" ");
        const { clean, hit } = scrub(raw);
        if (hit) leaks += 1;
        lines.push(raw);
        (method === "error" || method === "warn" ? process.stderr : process.stdout).write(
          `${clean}\n`,
        );
      };
    }
  }

  return {
    installConsole,
    register,
    out,
    quiet,
    lines,
    finalScan,
    leakLabels: () => [...leakLabels],
    knownCount: () => known.size,
    // Show only the length and a short hash, never the value.
    describe: (value) => `len=${value.length} fp=${fingerprint(value)}`,
  };
}

export function safeJson(value) {
  try {
    return JSON.stringify(value, (_k, v) => (v instanceof Error ? `${v.name}: ${v.message}` : v));
  } catch {
    return "[unserialisable]";
  }
}
