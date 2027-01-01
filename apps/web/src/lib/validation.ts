// Form checks that only save a round trip (P1-12). The API is the authority and applies its own rules again: these
// mirror them (apps/api/src/auth/create-auth.ts: minimum 12, maximum 128 characters) so a person sees the rule before
// they submit. No business logic: nothing here decides what anyone may do.
import { z } from "zod";

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;
export const NAME_MAX_LENGTH = 100;

export type FieldError = "required" | "invalid_email" | "too_short" | "too_long" | "mismatch";

const email = z.email();

export function validateEmail(value: string): FieldError | null {
  const trimmed = value.trim();
  if (trimmed === "") return "required";
  if (trimmed.length > 320 || !email.safeParse(trimmed).success) return "invalid_email";
  return null;
}

export function validateName(value: string): FieldError | null {
  const trimmed = value.trim();
  if (trimmed === "") return "required";
  return trimmed.length > NAME_MAX_LENGTH ? "too_long" : null;
}

/** Counts characters the way the API does (JavaScript string length, not bytes). */
export function validateNewPassword(value: string): FieldError | null {
  if (value === "") return "required";
  if (value.length < PASSWORD_MIN_LENGTH) return "too_short";
  if (value.length > PASSWORD_MAX_LENGTH) return "too_long";
  return null;
}

export function validatePasswordConfirmation(
  password: string,
  confirmation: string,
): FieldError | null {
  if (confirmation === "") return "required";
  return password === confirmation ? null : "mismatch";
}

/** The sentence under a field. Fixed text: nothing the person typed is repeated. */
export function fieldMessage(error: FieldError): string {
  switch (error) {
    case "required":
      return "This field is required.";
    case "invalid_email":
      return "Enter an email address such as name@example.com.";
    case "too_short":
      return `Use at least ${PASSWORD_MIN_LENGTH} characters.`;
    case "too_long":
      return `Use at most ${PASSWORD_MAX_LENGTH} characters.`;
    case "mismatch":
      return "The two passwords are not the same.";
  }
}

export const PASSWORD_RULE_TEXT = `At least ${PASSWORD_MIN_LENGTH} and at most ${PASSWORD_MAX_LENGTH} characters.`;
