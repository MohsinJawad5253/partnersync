// Command line of the identity proof (P1-13). Pure: no I/O. Returns `{ error }` for anything it does not understand,
// so a typo never turns into a run against the wrong thing.
//
//   node tools/identity-proof/run.mjs local    [--cleanup | --cleanup-only]
//   node tools/identity-proof/run.mjs local    --reset | --plant-stranger | --remove-stranger
//   node tools/identity-proof/run.mjs supabase --secrets-file <path outside the repo> [--cleanup | --cleanup-only]
//   node tools/identity-proof/run.mjs supabase --secrets-file <path outside the repo> --check-file

export const USAGE = [
  "usage:",
  "  node tools/identity-proof/run.mjs supabase --secrets-file <file outside the repo> [--cleanup | --cleanup-only]",
  "  node tools/identity-proof/run.mjs supabase --secrets-file <file outside the repo> --check-file",
  "  node tools/identity-proof/run.mjs local [--cleanup | --cleanup-only]",
  "  node tools/identity-proof/run.mjs local --reset | --plant-stranger | --remove-stranger",
  "see docs/identity-proof.md",
].join("\n");

const FLAGS = new Set([
  "--cleanup",
  "--cleanup-only",
  "--check-file",
  "--reset",
  "--plant-stranger",
  "--remove-stranger",
  "--secrets-file",
  "--help",
]);

export function parseArgs(argv, env = {}) {
  const [target, ...rest] = argv;
  if (target === "--help" || target === "-h") return { help: true };
  if (target !== "local" && target !== "supabase") {
    return { error: "the first argument must be `local` or `supabase`" };
  }
  const out = {
    target,
    cleanup: false,
    cleanupOnly: false,
    checkFile: false,
    reset: false,
    plantStranger: false,
    removeStranger: false,
    secretsFile: undefined,
  };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (!FLAGS.has(arg))
      return { error: `unknown option ${JSON.stringify(String(arg).slice(0, 40))}` };
    if (arg === "--secrets-file") {
      const value = rest[i + 1];
      if (value === undefined || value.startsWith("--")) {
        return { error: "--secrets-file needs a file name" };
      }
      out.secretsFile = value;
      i += 1;
    } else if (arg === "--help") {
      return { help: true };
    } else {
      out[
        {
          "--cleanup": "cleanup",
          "--cleanup-only": "cleanupOnly",
          "--check-file": "checkFile",
          "--reset": "reset",
          "--plant-stranger": "plantStranger",
          "--remove-stranger": "removeStranger",
        }[arg]
      ] = true;
    }
  }
  if (target === "supabase") {
    out.secretsFile ??= env.PARTNERSYNC_SECRETS_FILE || undefined;
    if (!out.secretsFile) {
      return { error: "give the secrets file: --secrets-file <path outside the repo>" };
    }
    if (out.reset || out.plantStranger || out.removeStranger) {
      return { error: "--reset, --plant-stranger and --remove-stranger exist only for `local`" };
    }
  } else {
    if (out.secretsFile !== undefined) return { error: "--secrets-file is only for `supabase`" };
    if (out.checkFile) return { error: "--check-file is only for `supabase`" };
  }
  if (out.cleanup && out.cleanupOnly) {
    return { error: "use either --cleanup or --cleanup-only, not both" };
  }
  const single = [out.reset, out.plantStranger, out.removeStranger].filter(Boolean).length;
  if (single > 1) return { error: "use only one of --reset, --plant-stranger, --remove-stranger" };
  if (single === 1 && (out.cleanup || out.cleanupOnly)) {
    return { error: "--reset, --plant-stranger and --remove-stranger take no cleanup option" };
  }
  if (out.checkFile && (out.cleanup || out.cleanupOnly)) {
    return { error: "--check-file only inspects the file: it takes no cleanup option" };
  }
  return out;
}
