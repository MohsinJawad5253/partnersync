// Starts everything the browser suite needs, with no Docker command: a throwaway database on the running local Postgres,
// the BUILT API, two BUILT web servers (see tools/local-stack/stack.mjs), two made-up organisations with an Admin each
// (the API's own bootstrap script), and a few made-up members. Returns the teardown, which Playwright runs after the
// last test even when tests failed: it stops only the processes started here and drops the throwaway database.
import { appendFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startStack, type Stack } from "../../../../tools/local-stack/stack.mjs";
import {
  inviteNewPerson,
  newEmail,
  newPassword,
  ProxyClient,
  VISITOR_HEADER,
  type Invited,
} from "./api-client";
import {
  BROWSER_VARIABLE,
  browserPath,
  screenshotDir,
  STATE_VARIABLE,
  type E2eState,
  type PersonState,
} from "./state";

const OUTPUT = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../test-results");

function person(
  name: string,
  credentials: Invited | { email: string; password: string; userId: string },
): PersonState {
  return {
    name,
    email: credentials.email,
    password: credentials.password,
    userId: credentials.userId,
  };
}

export default async function globalSetup(): Promise<() => Promise<void>> {
  const executable = browserPath();
  if (!existsSync(executable)) {
    throw new Error(
      `No browser was found at the path in ${BROWSER_VARIABLE} (or the default, Brave on macOS): ${executable}\n` +
        `Set ${BROWSER_VARIABLE} to the executable of a Chromium-based browser (for example Brave, Chrome or Chromium). ` +
        `The suite never downloads a browser.`,
    );
  }

  // The screenshots of the last run are replaced by this run's: remove the files this suite names (and only those).
  const shots = screenshotDir();
  mkdirSync(shots, { recursive: true });
  for (const file of readdirSync(shots)) {
    if (/^\d\d-[a-z0-9-]+__(desktop|phone)-\d+__(light|dark)\.png$/.test(file)) {
      rmSync(path.join(shots, file));
    }
  }

  mkdirSync(OUTPUT, { recursive: true });
  const logFile = path.join(OUTPUT, "servers.log");
  writeFileSync(logFile, "");
  const log = (name: string, line: string) => appendFileSync(logFile, `[${name}] ${line}\n`);

  let stack: Stack | null = null;
  const teardown = async () => {
    const running = stack;
    stack = null;
    await running?.stop();
  };

  try {
    stack = await startStack({
      webs: [
        { key: "main", clientIpSource: `header:${VISITOR_HEADER}` },
        { key: "socket", clientIpSource: "socket" },
      ],
      onLog: log,
    });
    const main = stack.webs["main"];
    const socket = stack.webs["socket"];
    if (main === undefined || socket === undefined)
      throw new Error("the web servers did not start");

    // Two made-up organisations, each with one Admin, through the API's own bootstrap script.
    const alphaPassword = newPassword();
    const betaPassword = newPassword();
    const alphaEmail = newEmail("alpha.admin");
    const betaEmail = newEmail("beta.admin");
    const alpha = await stack.bootstrapAdmin({
      orgName: "Org Alpha",
      adminName: "Alpha Admin",
      email: alphaEmail,
      password: alphaPassword,
    });
    const beta = await stack.bootstrapAdmin({
      orgName: "Org Beta",
      adminName: "Beta Admin",
      email: betaEmail,
      password: betaPassword,
    });

    // The rest of the people come in the way real people do: an invitation, a sign-up, an acceptance.
    const alphaClient = new ProxyClient(main.origin);
    ProxyClient.expect(
      await alphaClient.signIn(alphaEmail, alphaPassword),
      200,
      "sign in Alpha Admin",
    );
    const betaClient = new ProxyClient(main.origin);
    ProxyClient.expect(await betaClient.signIn(betaEmail, betaPassword), 200, "sign in Beta Admin");

    const alphaViewer = await inviteNewPerson(alphaClient, alpha.organizationId, {
      name: "Alpha Viewer",
      emailLabel: "alpha.viewer",
      role: "viewer",
    });
    const alphaFinance = await inviteNewPerson(alphaClient, alpha.organizationId, {
      name: "Alpha Finance",
      emailLabel: "alpha.finance",
      role: "finance",
    });
    const betaViewer = await inviteNewPerson(betaClient, beta.organizationId, {
      name: "Beta Viewer",
      emailLabel: "beta.viewer",
      role: "viewer",
    });
    // Alpha's Admin is also an Admin of Org Beta: Beta's Admin invites her existing address and she accepts.
    const toBeta = ProxyClient.expect(
      await betaClient.call<{ token: string }>("POST", "/invitations", {
        org: beta.organizationId,
        body: { email: alphaEmail, role: "admin" },
      }),
      201,
      "invite Alpha Admin to Org Beta",
    );
    ProxyClient.expect(
      await alphaClient.call("POST", "/invitations/accept", { body: { token: toBeta.token } }),
      200,
      "Alpha Admin accepts Org Beta",
    );

    const state: E2eState = {
      web: main.origin,
      socketWeb: socket.origin,
      api: stack.api.origin,
      orgs: {
        alpha: { id: alpha.organizationId, name: "Org Alpha" },
        beta: { id: beta.organizationId, name: "Org Beta" },
      },
      people: {
        alphaAdmin: person("Alpha Admin", {
          email: alphaEmail,
          password: alphaPassword,
          userId: alpha.userId,
        }),
        alphaViewer: person("Alpha Viewer", alphaViewer),
        alphaFinance: person("Alpha Finance", alphaFinance),
        betaAdmin: person("Beta Admin", {
          email: betaEmail,
          password: betaPassword,
          userId: beta.userId,
        }),
        betaViewer: person("Beta Viewer", betaViewer),
      },
    };
    process.env[STATE_VARIABLE] = JSON.stringify(state);
  } catch (error) {
    // Say what failed (a step name, never a value), keep the API's last lines for the person who has to fix it.
    const lines = stack?.apiLog().slice(-8) ?? [];
    await teardown();
    if (lines.length > 0) {
      console.error(`Last lines of the API:\n${lines.join("\n")}`);
    }
    throw error;
  }
  return teardown;
}
