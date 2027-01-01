// What the global setup tells the tests: where the servers are and which made-up people and organisations exist.
// It travels in one environment variable (workers inherit what global setup sets), never in a file, because it holds the
// throwaway passwords of this run. Nothing here is a real person or a real organisation.
import { homedir } from "node:os";
import path from "node:path";

export interface PersonState {
  name: string;
  email: string;
  password: string;
  userId: string;
}

export interface OrgState {
  id: string;
  name: string;
}

export interface E2eState {
  /** The web server whose visitor address comes from the `x-e2e-visitor` header (every test has its own address). */
  web: string;
  /** The web server in `CLIENT_IP_SOURCE=socket` mode: the address is the TCP peer. Used by the rate-limit test only. */
  socketWeb: string;
  api: string;
  orgs: { alpha: OrgState; beta: OrgState };
  people: {
    /** The only Admin of Org Alpha, and also an Admin of Org Beta (so she can switch). */
    alphaAdmin: PersonState;
    alphaViewer: PersonState;
    alphaFinance: PersonState;
    /** The Admin of Org Beta. */
    betaAdmin: PersonState;
    betaViewer: PersonState;
  };
}

export const STATE_VARIABLE = "E2E_STATE";

export function readState(): E2eState {
  const raw = process.env[STATE_VARIABLE];
  if (raw === undefined || raw === "") {
    throw new Error(
      "The browser suite's global setup did not run (no state). Run `pnpm test:e2e`.",
    );
  }
  return JSON.parse(raw) as E2eState;
}

export const DEFAULT_BROWSER_PATH = "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser";
export const BROWSER_VARIABLE = "E2E_BROWSER_PATH";

export function browserPath(): string {
  const value = process.env[BROWSER_VARIABLE];
  return value !== undefined && value !== "" ? value : DEFAULT_BROWSER_PATH;
}

/** Outside the repository, next to it: `~/Developer/PartnerSync-screenshots`. Override with `E2E_SCREENSHOT_DIR`. */
export function screenshotDir(): string {
  const value = process.env["E2E_SCREENSHOT_DIR"];
  return value !== undefined && value !== ""
    ? value
    : path.join(homedir(), "Developer", "PartnerSync-screenshots");
}
