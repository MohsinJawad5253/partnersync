// Applies the migrations to the database named by LOCAL_MIGRATOR_DATABASE_URL (or MIGRATE_DATABASE_URL).
// It must be a direct connection of a role with CREATEROLE that is not a superuser. Never prints the URL.
import { runMigrations } from "./migrate.js";

function redact(message: string, url: string): string {
  let out = message.split(url).join("[url]");
  try {
    const password = new URL(url).password;
    if (password) out = out.split(decodeURIComponent(password)).join("[password]");
  } catch {
    // An unparsable URL is reported by pg; nothing more to hide here.
  }
  return out;
}

async function main(): Promise<void> {
  const url = process.env.LOCAL_MIGRATOR_DATABASE_URL ?? process.env.MIGRATE_DATABASE_URL;
  if (!url) {
    throw new Error(
      "Set LOCAL_MIGRATOR_DATABASE_URL (or MIGRATE_DATABASE_URL) to a direct connection",
    );
  }
  try {
    const { applied, skipped } = await runMigrations({ connectionString: url });
    console.log(`applied: ${applied.length ? applied.join(", ") : "(none)"}`);
    console.log(`skipped: ${skipped.length ? skipped.join(", ") : "(none)"}`);
  } catch (error) {
    throw new Error(redact(error instanceof Error ? error.message : "unknown error", url), {
      cause: error,
    });
  }
}

main().catch((error: unknown) => {
  console.error(`migration failed: ${error instanceof Error ? error.message : "unknown error"}`);
  process.exitCode = 1;
});
