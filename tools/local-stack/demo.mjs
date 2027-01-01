// Local demo for the owner: `pnpm demo:web` (after `pnpm build`, with the local Postgres running).
//
// Starts a THROWAWAY database, the built API and the built web app, creates two made-up organisations ("Org Alpha" and
// "Org Beta") each with an Admin through the API's own bootstrap script, prints the web address and the Admins' made-up
// sign-in details, and waits. Press Ctrl+C to stop: it stops only the programs it started and drops the throwaway
// database.
//
// The passwords are made up when the demo starts and are printed here, in YOUR terminal, because the demo is local and
// throwaway (the database disappears when you stop). Nothing here is a real person or a real organisation. No Docker
// command is run: the services from `docker compose up -d` (Postgres) must already be running.
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startStack } from "./stack.mjs";

const password = () => `Demo-${randomBytes(12).toString("base64url")}`;
const suffix = randomBytes(2).toString("hex");

const people = {
  alpha: {
    orgName: "Org Alpha",
    adminName: "Alice Alpha",
    email: `alice.alpha.${suffix}@example.test`,
    password: password(),
  },
  beta: {
    orgName: "Org Beta",
    adminName: "Ben Beta",
    email: `ben.beta.${suffix}@example.test`,
    password: password(),
  },
};

const logFile = path.join(mkdtempSync(path.join(tmpdir(), "partnersync-demo-")), "servers.log");
const log = (name, line) => appendFileSync(logFile, `[${name}] ${line}\n`);

let stack = null;
let stopping = false;
async function stop(code) {
  if (stopping) return;
  stopping = true;
  console.log("\nStopping the demo and deleting the throwaway database...");
  try {
    await stack?.stop();
    console.log("Stopped. The throwaway database is gone.");
  } catch {
    console.log(
      "Stopping failed part-way. Run the demo again: it removes a left-over database when it starts.",
    );
    code = 1;
  }
  process.exit(code);
}
process.on("SIGINT", () => void stop(0));
process.on("SIGTERM", () => void stop(0));

try {
  console.log("Starting a throwaway database, the API and the web app (about 10 seconds)...");
  stack = await startStack({ webs: [{ key: "web", clientIpSource: "socket" }], onLog: log });
  const alpha = await stack.bootstrapAdmin(people.alpha);
  const beta = await stack.bootstrapAdmin(people.beta);
  const web = stack.webs.web.origin;
  console.log(`
PartnerSync demo is running. Everything here is made up and local.

  Open this address in your browser:   ${web}/sign-in

  Org Alpha  (id ${alpha.organizationId})
    Admin:    ${people.alpha.adminName}
    Email:    ${people.alpha.email}
    Password: ${people.alpha.password}

  Org Beta   (id ${beta.organizationId})
    Admin:    ${people.beta.adminName}
    Email:    ${people.beta.email}
    Password: ${people.beta.password}

  The API runs at ${stack.api.origin} (the web app talks to it for you; you do not need it).
  Server log (no passwords in it): ${logFile}

Use a second, private browser window for the second person. Press Ctrl+C here to stop and delete everything.
`);
} catch (error) {
  console.error(error instanceof Error ? error.message : "The demo could not start.");
  await stop(1);
}
