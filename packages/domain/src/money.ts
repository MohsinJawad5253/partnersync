// Smoke module for the toolchain. Money is whole paise, never a float.
// The exact representation (bigint vs number) is settled by ADR 0010 and may change in Phase 4.
declare const paiseBrand: unique symbol;
export type Paise = bigint & { readonly [paiseBrand]: true };

export function paise(value: bigint | number): Paise {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new RangeError(`Paise must be a safe integer, got ${value}`);
    }
    return BigInt(value) as Paise;
  }
  return value as Paise;
}

export function addPaise(a: Paise, b: Paise): Paise {
  return (a + b) as Paise;
}
