import { describe, expect, it } from "vitest";
import {
  fieldMessage,
  NAME_MAX_LENGTH,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  PASSWORD_RULE_TEXT,
  validateEmail,
  validateName,
  validateNewPassword,
  validatePasswordConfirmation,
} from "./validation";

describe("validateEmail", () => {
  it("accepts an ordinary address, trimmed", () => {
    expect(validateEmail("person@example.test")).toBeNull();
    expect(validateEmail("  person+tag@example.test  ")).toBeNull();
  });
  it.each([
    ["", "required"],
    ["   ", "required"],
    ["person", "invalid_email"],
    ["person@", "invalid_email"],
    ["@example.test", "invalid_email"],
    ["a b@example.test", "invalid_email"],
    [`${"a".repeat(320)}@example.test`, "invalid_email"],
  ])("refuses %j (%s)", (value, expected) => {
    expect(validateEmail(value)).toBe(expected);
  });
});

describe("validateNewPassword (the API's rule: 12 to 128 characters)", () => {
  it("matches the limits the API enforces", () => {
    expect(PASSWORD_MIN_LENGTH).toBe(12);
    expect(PASSWORD_MAX_LENGTH).toBe(128);
  });
  it("counts characters at the edges", () => {
    expect(validateNewPassword("")).toBe("required");
    expect(validateNewPassword("x".repeat(11))).toBe("too_short");
    expect(validateNewPassword("x".repeat(12))).toBeNull();
    expect(validateNewPassword("x".repeat(128))).toBeNull();
    expect(validateNewPassword("x".repeat(129))).toBe("too_long");
  });
  it("does not trim: spaces are part of a password", () => {
    expect(validateNewPassword(" ".repeat(12))).toBeNull();
  });
});

describe("validatePasswordConfirmation", () => {
  it("requires the same text twice", () => {
    expect(validatePasswordConfirmation("abc", "")).toBe("required");
    expect(validatePasswordConfirmation("abc", "abd")).toBe("mismatch");
    expect(validatePasswordConfirmation("abc", "abc")).toBeNull();
  });
});

describe("validateName", () => {
  it("needs something, not too long", () => {
    expect(validateName("  ")).toBe("required");
    expect(validateName("A")).toBeNull();
    expect(validateName("x".repeat(NAME_MAX_LENGTH))).toBeNull();
    expect(validateName("x".repeat(NAME_MAX_LENGTH + 1))).toBe("too_long");
  });
});

describe("messages", () => {
  it("every field error has a sentence, and none repeats what the person typed", () => {
    for (const error of [
      "required",
      "invalid_email",
      "too_short",
      "too_long",
      "mismatch",
    ] as const) {
      expect(fieldMessage(error).length).toBeGreaterThan(10);
    }
    expect(PASSWORD_RULE_TEXT).toContain("12");
    expect(PASSWORD_RULE_TEXT).toContain("128");
  });
});
