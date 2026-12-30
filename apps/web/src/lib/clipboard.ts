// Copy a link to the clipboard (P1-12 part 2), with a fallback that selects the text so the person can copy it by hand.
// The text is never logged, stored or put in a message: only the outcome ("copied", "selected", "failed") leaves here.
//
// The Clipboard API needs a secure context (https, or http://localhost) and a user gesture; it can also be refused by a
// permission policy. Any of those makes `writeText` reject or be missing: then the fallback runs. The fallback does not
// use `document.execCommand("copy")` (deprecated): it selects the text in the visible field, which the person copies with
// the keyboard, and the page announces that.
export type CopyResult = "copied" | "selected" | "failed";

export interface ClipboardLike {
  writeText(text: string): Promise<void>;
}

/**
 * @param text what to copy
 * @param clipboard `navigator.clipboard`, or undefined when the browser has none here
 * @param select selects the text of the visible field; returns false when it could not
 */
export async function copyText(
  text: string,
  clipboard: ClipboardLike | undefined,
  select: () => boolean,
): Promise<CopyResult> {
  if (clipboard !== undefined && typeof clipboard.writeText === "function") {
    try {
      await clipboard.writeText(text);
      return "copied";
    } catch {
      // Refused or unavailable: fall back to selecting the text.
    }
  }
  try {
    return select() ? "selected" : "failed";
  } catch {
    return "failed";
  }
}

/** The sentence a screen reader hears (and the button area shows) for each outcome. */
export function copyAnnouncement(result: CopyResult): string {
  switch (result) {
    case "copied":
      return "Link copied to the clipboard.";
    case "selected":
      return "The link is selected. Press Control and C, or Command and C, to copy it.";
    case "failed":
      return "The link could not be copied. Select the text and copy it by hand.";
  }
}
