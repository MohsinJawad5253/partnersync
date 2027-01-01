// Copying a link, and the fallback that selects it (P1-12 part 2).
import { describe, expect, it, vi } from "vitest";
import { copyAnnouncement, copyText } from "./clipboard";

describe("copyText", () => {
  it("uses the Clipboard API when it works", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    const select = vi.fn(() => true);
    expect(await copyText("the link", { writeText }, select)).toBe("copied");
    expect(writeText).toHaveBeenCalledWith("the link");
    expect(select).not.toHaveBeenCalled();
  });

  it("falls back to selecting the text when the Clipboard API refuses", async () => {
    const writeText = vi.fn(() => Promise.reject(new DOMException("denied", "NotAllowedError")));
    const select = vi.fn(() => true);
    expect(await copyText("the link", { writeText }, select)).toBe("selected");
    expect(select).toHaveBeenCalledTimes(1);
  });

  it("falls back when there is no Clipboard API (an insecure page, an old browser)", async () => {
    const select = vi.fn(() => true);
    expect(await copyText("the link", undefined, select)).toBe("selected");
    // A clipboard object without writeText counts as none.
    expect(await copyText("the link", {} as never, select)).toBe("selected");
    expect(select).toHaveBeenCalledTimes(2);
  });

  it("says it failed when the text cannot be selected either", async () => {
    expect(await copyText("x", undefined, () => false)).toBe("failed");
    expect(
      await copyText("x", undefined, () => {
        throw new Error("no selection");
      }),
    ).toBe("failed");
  });

  it("never returns or throws the text", async () => {
    const secret = "S".repeat(43);
    const result = await copyText(secret, undefined, () => false);
    expect(result).toBe("failed");
    for (const outcome of ["copied", "selected", "failed"] as const) {
      expect(copyAnnouncement(outcome)).not.toContain(secret);
    }
  });
});

describe("copyAnnouncement", () => {
  it("has a sentence for each outcome, and the selected one says how to copy", () => {
    expect(copyAnnouncement("copied")).toMatch(/copied/i);
    expect(copyAnnouncement("selected")).toMatch(/Control and C/);
    expect(copyAnnouncement("failed")).toMatch(/by hand/);
  });
});
