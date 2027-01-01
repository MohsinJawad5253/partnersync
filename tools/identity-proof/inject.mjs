// Test-only failure injection for the local rehearsal (P1-13). `IDENTITY_PROOF_FAIL_AT=<step>` makes the run stop with an
// error at that step, so the rehearsal can show what a failed run leaves behind, what the next run does, and that
// `--cleanup-only` removes exactly that. Honoured ONLY by the `local` target: the hosted target ignores the variable.

/** The steps, in the order a run reaches them. */
export const STEPS = Object.freeze([
  "after-ledger",
  "after-migrations",
  "after-bootstrap",
  "after-invite",
  "after-accept",
  "after-removal",
]);

export class InjectedFailure extends Error {
  constructor(step) {
    super(`injected failure at step "${step}" (local rehearsal only)`);
    this.name = "InjectedFailure";
  }
}

/**
 * Returns { inject(step), ignored }. `ignored` is true when the variable is set on a target that does not honour it.
 * Throws a plain Error for an unknown step name (a typo must not turn into a normal run).
 */
export function makeInject({ target, env }) {
  const at = env.IDENTITY_PROOF_FAIL_AT;
  if (at === undefined || at === "") return { inject: () => undefined, ignored: false };
  if (target !== "local") return { inject: () => undefined, ignored: true };
  if (!STEPS.includes(at)) {
    throw new Error(`IDENTITY_PROOF_FAIL_AT must be one of: ${STEPS.join(", ")}`);
  }
  return {
    inject(step) {
      if (step === at) throw new InjectedFailure(step);
    },
    ignored: false,
  };
}
