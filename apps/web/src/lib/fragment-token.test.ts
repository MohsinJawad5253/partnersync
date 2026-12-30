// The token helpers (P1-12): read from the URL fragment, removed from the address bar, kept in memory only.
// Tokens in this file are made at run time.
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { takeFragmentToken, type FragmentWindow } from "./fragment-token";
import {
  clearPendingInvitation,
  peekPendingInvitation,
  requestAutoAccept,
  setPendingInvitation,
  takeAutoAccept,
} from "./pending-invitation";

const token = () => randomBytes(32).toString("base64url");

/**
 * A window that fails the test if the helper reaches for any storage: localStorage, sessionStorage, document.cookie,
 * indexedDB, caches, console (a token in a log). Only `location` and `history` exist.
 */
function fakeWindow(hash: string, state: unknown = { app: 1 }) {
  const replaced: { state: unknown; url: string | null | undefined }[] = [];
  const trap = (name: string) => () => {
    throw new Error(`the token helper touched ${name}`);
  };
  const win = {
    location: { hash, pathname: "/invite", search: "?a=1" },
    history: {
      state,
      replaceState(data: unknown, _unused: string, url?: string | null) {
        replaced.push({ state: data, url });
        win.location.hash = ""; // what the browser does
      },
    },
  } as FragmentWindow;
  for (const name of [
    "localStorage",
    "sessionStorage",
    "document",
    "indexedDB",
    "caches",
    "console",
  ]) {
    Object.defineProperty(win, name, { get: trap(name), enumerable: false });
  }
  return { win, replaced };
}

describe("takeFragmentToken", () => {
  it("returns the token and removes the fragment from the address bar at once", () => {
    const value = token();
    const { win, replaced } = fakeWindow(`#${value}`);
    expect(takeFragmentToken(win)).toBe(value);
    expect(replaced).toEqual([{ state: { app: 1 }, url: "/invite?a=1" }]);
    expect(win.location.hash).toBe("");
    // A second read finds nothing: the token is not in the address bar any more.
    expect(takeFragmentToken(win)).toBeNull();
    expect(replaced).toHaveLength(1);
  });

  it("reads a reset token (<organisation>.<link>.<secret>)", () => {
    const value = `0b9f2f5e-6f3a-4f7e-8f7b-3a1c2d4e5f60.1c9f2f5e-6f3a-4f7e-8f7b-3a1c2d4e5f61.${randomBytes(18).toString("base64url").slice(0, 24)}`;
    const { win } = fakeWindow(`#${value}`);
    expect(takeFragmentToken(win)).toBe(value);
  });

  it("keeps the history state Next.js uses (replaceState gets the current one)", () => {
    const state = { __NA: true, tree: [1, 2] };
    const { win, replaced } = fakeWindow(`#${token()}`, state);
    takeFragmentToken(win);
    expect(replaced[0]?.state).toBe(state);
  });

  it("no fragment: nothing to read and nothing to change", () => {
    for (const hash of ["", "#"]) {
      const { win, replaced } = fakeWindow(hash);
      expect(takeFragmentToken(win)).toBeNull();
      expect(replaced).toHaveLength(0);
    }
  });

  it("a fragment that is not a token is removed from the address bar too, and gives nothing", () => {
    for (const hash of [
      "#a b",
      "#<script>",
      `#${"a".repeat(301)}`,
      "#%20",
      "#a/b",
      "#a?b=c",
      "#section-1 x",
    ]) {
      const { win, replaced } = fakeWindow(hash);
      expect(takeFragmentToken(win), hash).toBeNull();
      expect(replaced, hash).toHaveLength(1);
      expect(win.location.hash, hash).toBe("");
    }
  });

  it("works without ever touching storage, cookies or the console (the fake window throws if it does)", () => {
    const { win } = fakeWindow(`#${token()}`);
    expect(() => takeFragmentToken(win)).not.toThrow();
  });
});

describe("the invitation held in memory between pages", () => {
  beforeEach(() => clearPendingInvitation());

  it("holds, shows and forgets one token", () => {
    const value = token();
    expect(peekPendingInvitation()).toBeNull();
    setPendingInvitation(value);
    expect(peekPendingInvitation()).toBe(value);
    expect(peekPendingInvitation()).toBe(value);
    clearPendingInvitation();
    expect(peekPendingInvitation()).toBeNull();
  });

  it("the accept-now flag is read once, and forgetting the token clears it too", () => {
    requestAutoAccept();
    expect(takeAutoAccept()).toBe(true);
    expect(takeAutoAccept()).toBe(false);
    requestAutoAccept();
    clearPendingInvitation();
    expect(takeAutoAccept()).toBe(false);
  });
});

/** Every .ts and .tsx file under a folder (not tests). */
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(ts|tsx)$/.test(name) && !/\.test\.ts$/.test(name) ? [path] : [];
  });
}

const FORBIDDEN = [
  /\blocalStorage\b/,
  /\bsessionStorage\b/,
  /document\.cookie/,
  /\bindexedDB\b/,
  /\bcaches\b\./,
  /\bconsole\./,
  /navigator\.sendBeacon/,
  /\bBroadcastChannel\b/,
  /window\.name/,
];

/** The code of a file without its comment lines (comments may name these things on purpose). */
function codeOf(path: string): string {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
    .join("\n");
}

describe("no page or helper that handles a token or a link can store it", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  // The files that handle an invitation or reset TOKEN (part 1), and, from part 2, every file that builds, holds, shows
  // or copies a LINK that carries one, plus the pages of the signed-in area. The organisation id (not secret) is kept in
  // localStorage by ONE module, lib/org-browser.ts, which is deliberately not listed here (see the next block).
  const watched = [
    "lib/fragment-token.ts",
    "lib/pending-invitation.ts",
    "lib/use-invitation-token.ts",
    "lib/use-invitation-preview.ts",
    "lib/api.ts",
    "lib/links.ts",
    "lib/clipboard.ts",
    "lib/shown-link.ts",
    "lib/org-api.ts",
    "lib/use-org.ts",
    "lib/audit-display.ts",
    "lib/failure-messages.ts",
    "components/copy-once-panel.tsx",
    "components/confirm-dialog.tsx",
    "components/app-shell.tsx",
    "components/states.tsx",
    ...sources(join(root, "views")).map((p) => relative(root, p)),
    ...sources(join(root, "app", "(auth)")).map((p) => relative(root, p)),
    ...sources(join(root, "app", "(app)")).map((p) => relative(root, p)),
  ];

  it("watches the files that exist", () => {
    for (const file of watched) expect(() => statSync(join(root, file)), file).not.toThrow();
    // 16 helpers and components, 5 views, the 4 pages of (auth), the layout and 5 pages of (app)
    expect(watched.length).toBeGreaterThanOrEqual(30);
    expect(watched).toContain("components/copy-once-panel.tsx");
    expect(watched).toContain("views/members-view.tsx");
    expect(watched).toContain("views/invitations-view.tsx");
  });

  it.each(watched)(
    "%s does not use web storage, cookies, IndexedDB, the console or analytics",
    (file) => {
      const text = codeOf(join(root, file));
      for (const forbidden of FORBIDDEN) {
        expect(text, `${file} matches ${forbidden}`).not.toMatch(forbidden);
      }
    },
  );

  it("storage and the tab channel are touched in ONE module (lib/org-browser.ts), nowhere else in the app", () => {
    const offenders = sources(root)
      .map((p) => relative(root, p))
      .filter((file) => {
        const text = codeOf(join(root, file));
        return FORBIDDEN.some((forbidden) => forbidden.test(text));
      });
    // `server/` writes log lines on purpose (it is not browser code and never sees a link); everything in the browser
    // part of the app is clean except the one module.
    const browserOffenders = offenders.filter((file) => !file.startsWith("server/"));
    expect(browserOffenders).toEqual(["lib/org-browser.ts"]);
  });
});
