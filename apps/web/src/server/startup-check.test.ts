import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomSecret } from "../test-support/fake-upstream";
import { resetWebConfigForTests } from "./env";
import { checkStartup } from "./startup-check";

const KEYS = [
  "NODE_ENV",
  "PS_ENV",
  "API_BASE_URL",
  "WEB_ORIGIN",
  "CLIENT_IP_SOURCE",
  "PROXY_SHARED_SECRET",
] as const;

beforeEach(() => {
  for (const key of KEYS) vi.stubEnv(key, undefined);
  resetWebConfigForTests();
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetWebConfigForTests();
  vi.restoreAllMocks();
});

const exit = () => {
  throw new Error("exit called");
};

function completeProduction(source = "header:x-edge-client") {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("API_BASE_URL", "https://api.example.test");
  vi.stubEnv("WEB_ORIGIN", "https://app.example.test");
  vi.stubEnv("CLIENT_IP_SOURCE", source);
  vi.stubEnv("PROXY_SHARED_SECRET", randomSecret());
}

describe("checkStartup", () => {
  it("a built app without its variables ends the process, printing names and rules only", () => {
    const partial = randomSecret().slice(0, 5);
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PROXY_SHARED_SECRET", partial);
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: string) => void lines.push(line));
    let code: number | undefined;
    expect(() =>
      checkStartup((c) => {
        code = c;
        return exit();
      }),
    ).toThrow("exit called");
    expect(code).toBe(1);
    expect(lines.join("\n")).toContain("API_BASE_URL is required in production");
    expect(lines.join("\n")).not.toContain(partial);
  });

  it("a complete production environment starts", () => {
    completeProduction();
    expect(() => checkStartup(exit)).not.toThrow();
  });

  it("development starts with the defaults; a bad value there is reported by throwing, not by exiting", () => {
    expect(() => checkStartup(exit)).not.toThrow();
    vi.stubEnv("WEB_ORIGIN", "not an origin");
    resetWebConfigForTests();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(() => checkStartup(exit)).toThrow(/WEB_ORIGIN/);
  });

  it("production with the socket source and no custom server warns that visitors share an allowance", () => {
    completeProduction("socket");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    checkStartup(exit);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
