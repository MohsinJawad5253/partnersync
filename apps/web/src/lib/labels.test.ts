// Words and times for the screen (P1-12 part 2).
import { INVITATION_STATUSES, ROLE_NAMES } from "@partnersync/contracts";
import { describe, expect, it } from "vitest";
import { formatDateTime, invitationStatusLabel, roleLabel } from "./labels";

describe("invitationStatusLabel", () => {
  it("has a word for each of the four statuses the API uses", () => {
    expect(INVITATION_STATUSES.map((status) => invitationStatusLabel(status))).toEqual([
      "Pending",
      "Accepted",
      "Revoked",
      "Expired",
    ]);
  });
});

describe("roleLabel", () => {
  it("has a label for every role", () => {
    for (const role of ROLE_NAMES) expect(roleLabel(role).length).toBeGreaterThan(0);
  });
});

describe("formatDateTime", () => {
  it("formats a UTC timestamp in the locale it is given", () => {
    const iso = "2026-03-04T05:06:07.123456Z";
    const text = formatDateTime(iso, "en-GB");
    expect(text).toMatch(/2026/);
    expect(text).not.toContain("T05:06");
    expect(formatDateTime(iso, "en-GB")).not.toBe(formatDateTime(iso, "de-DE"));
  });

  it("an invalid timestamp is 'unknown time', not an exception", () => {
    expect(formatDateTime("nonsense")).toBe("unknown time");
    expect(formatDateTime("")).toBe("unknown time");
  });
});
