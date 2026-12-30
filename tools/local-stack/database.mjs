// A throwaway local database for a BY-HAND run of the API and the web app (apps/web/e2e/README.md, "By hand").
//
//   eval "$(node tools/local-stack/database.mjs create)"   creates and migrates a database, exports its settings into
//                                                          YOUR shell (made-up passwords, printed nowhere else)
//   node tools/local-stack/database.mjs drop <name>         deletes that database and its roles
//
// `create` prints shell `export` lines on standard output and a note on standard error; the exports hold throwaway
// passwords made up now. It never runs Docker: Postgres (docker compose up -d) must already be running. Nothing here
// touches the main `partnersync` database.
import { randomBytes } from "node:crypto";
import { createThrowawayDatabase, dropThrowawayDatabase } from "./stack.mjs";

const [command, argument] = process.argv.slice(2);

try {
  if (command === "create") {
    const database = await createThrowawayDatabase({ keep: true });
    const lines = {
      PS_THROWAWAY_DATABASE: database.name,
      DATABASE_URL: database.appUrl,
      AUTH_DATABASE_URL: database.authUrl,
      BOOTSTRAP_DATABASE_URL: database.migratorUrl,
      BETTER_AUTH_SECRET: randomBytes(48).toString("base64url"),
    };
    for (const [key, value] of Object.entries(lines)) console.log(`export ${key}='${value}'`);
    console.error(
      `Created the throwaway database ${database.name}. Delete it with: node tools/local-stack/database.mjs drop ${database.name}`,
    );
  } else if (command === "drop" && argument !== undefined) {
    await dropThrowawayDatabase(argument);
    console.log(`Deleted ${argument}.`);
  } else {
    console.error("Usage: node tools/local-stack/database.mjs create | drop <name>");
    process.exitCode = 2;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "Failed.");
  process.exitCode = 1;
}
