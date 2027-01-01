// What the identity proof prints (P1-13). Every line goes through `redact` before it is written, so a URL, password,
// host, token, cookie or email that slipped into a message is removed. Checks are named PASS or FAIL lines; INFO lines
// are not checks. The last line is `ALL PASSED (n checks, target=...)` or `k FAILED (n checks, target=...)`.

/**
 * @param {{ write: (line: string) => void, redact: (text: string) => string }} io
 */
export function createReporter({ write, redact }) {
  const results = [];
  const line = (text) => write(redact(String(text)));
  return {
    results,
    line,
    heading(title) {
      line(`\n== ${title} ==`);
    },
    info(text) {
      line(`INFO  ${text}`);
    },
    /** One named check. `detail` is a count, a code or a status word, never row content. */
    check(name, ok, detail = "") {
      const passed = Boolean(ok);
      results.push({ name, ok: passed });
      line(`${passed ? "PASS" : "FAIL"}  ${name}${detail ? ` - ${detail}` : ""}`);
      return passed;
    },
    failed: () => results.filter((r) => !r.ok),
    /** `stopped`: an error ended the run, so "all passed" would be misleading even when every check so far passed. */
    summary(target, { stopped = false } = {}) {
      const failed = results.filter((r) => !r.ok).length;
      const head = stopped
        ? `RUN STOPPED BY AN ERROR${failed === 0 ? "" : `, ${failed} FAILED`}`
        : failed === 0
          ? "ALL PASSED"
          : `${failed} FAILED`;
      const text = `${head} (${results.length} checks, target=${target})`;
      line(`\n${text}`);
      return { failed, total: results.length, text };
    },
  };
}

/** A short, safe description of an error: its Postgres code (or Node code) and its message, redacted by the reporter. */
export function describeError(error) {
  if (error instanceof Error) {
    const code = typeof error.code === "string" ? `${error.code}: ` : "";
    return `${code}${error.message}`;
  }
  return String(error);
}
