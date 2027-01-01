"use client";
// The panel that shows a freshly created link ONCE (P1-12 part 2): an invitation link or a password-reset link. A labelled
// region with the link in a read-only field, a copy button (Clipboard API, with a fallback that selects the text), and a
// close button. The link comes from the in-memory store; this component keeps nothing of it anywhere else, writes it to no
// storage, URL or log, and the store drops it when the panel is closed, the page is left, the organisation changes, the
// session ends, or after SHOWN_LINK_TIMEOUT_MS.
import { useEffect, useId, useRef, useState } from "react";
import { copyAnnouncement, copyText } from "../lib/clipboard";
import { formatDateTime } from "../lib/labels";
import type { ShownLink } from "../lib/org-data";
import { scheduleLinkClear } from "../lib/shown-link";
import { getOrgStore } from "../lib/use-org";

export function CopyOncePanel({ shown, onClose }: { shown: ShownLink; onClose: () => void }) {
  const headingId = useId();
  const fieldId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  // The result of the last copy, tied to the link it was for (a newer link starts with no result).
  const [result, setResult] = useState<{ for: ShownLink; text: string } | null>(null);

  useEffect(() => {
    heading.current?.focus();
    return scheduleLinkClear(getOrgStore(), shown);
  }, [shown]);

  async function copy() {
    const outcome = await copyText(shown.link, navigator.clipboard, () => {
      const element = field.current;
      if (element === null) return false;
      element.focus();
      element.select();
      return true;
    });
    setResult({ for: shown, text: copyAnnouncement(outcome) });
  }

  const noun = shown.kind === "invitation" ? "invitation link" : "password reset link";
  return (
    <section aria-labelledby={headingId} className="once-panel">
      <h2 id={headingId} ref={heading} tabIndex={-1} className="once-title">
        New {noun}: {shown.subject}
      </h2>
      <p>
        <strong>This link is shown only once.</strong> It is not saved anywhere. Copy it now and
        send it to the person yourself. If you lose it, create a new one.
      </p>
      <p className="muted">
        It stops working on{" "}
        <time dateTime={shown.expiresAt}>{formatDateTime(shown.expiresAt)}</time>. Anyone who has
        the link can use it, so share it only with the person it is for.
      </p>
      <label htmlFor={fieldId} className="once-label">
        The {noun}
      </label>
      <textarea
        id={fieldId}
        ref={field}
        className="once-field"
        readOnly
        rows={3}
        value={shown.link}
        spellCheck={false}
        autoComplete="off"
        onFocus={(event) => event.currentTarget.select()}
      />
      <div className="actions">
        <button type="button" className="button primary" onClick={() => void copy()}>
          Copy link
        </button>
        <button
          type="button"
          className="button"
          onClick={() => {
            onClose();
            // The panel is about to disappear: keep the keyboard on the page, at its heading.
            document.querySelector<HTMLElement>("h1.page-heading")?.focus();
          }}
        >
          Close and hide the link
        </button>
      </div>
      <p role="status" aria-live="polite" className="once-result">
        {result !== null && result.for === shown ? result.text : ""}
      </p>
    </section>
  );
}
