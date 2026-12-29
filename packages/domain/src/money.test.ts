import { describe, expect, it } from "vitest";
import { addPaise, paise } from "./money.js";

describe("paise", () => {
  it("accepts whole numbers", () => {
    expect(paise(150_000)).toBe(150_000n);
  });
  it("rejects floats, NaN and unsafe integers", () => {
    expect(() => paise(10.5)).toThrow(RangeError);
    expect(() => paise(Number.NaN)).toThrow(RangeError);
    expect(() => paise(Number.MAX_SAFE_INTEGER + 2)).toThrow(RangeError);
  });
  it("adds without rounding", () => {
    expect(addPaise(paise(1), paise(2))).toBe(3n);
  });
});
