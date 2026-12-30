"use client";
// A confirmation dialog (P1-12 part 2) built on the native <dialog> element opened with `showModal()`: the browser makes
// everything behind it inert (so Tab stays inside: a focus trap), draws it in the top layer, and closes it on Escape
// (the `cancel` event, handled here). It is labelled (aria-labelledby, aria-describedby) and modal (aria-modal). Focus
// starts on "Cancel", the safe choice, and returns to the button that opened the dialog when it closes (or to the page
// heading when that button is gone, for example a member who was just removed).
//
// Mount it only while it is open. While a request is running the dialog ignores Escape and its buttons, so a person
// cannot dismiss it and believe nothing happened.
// Source (read 2026-12-30): https://developer.mozilla.org/docs/Web/HTML/Element/dialog.
import { useEffect, useId, useRef, type ReactNode } from "react";
import { Notice } from "./ui";

export function ConfirmDialog({
  title,
  children,
  confirmLabel,
  busy,
  error,
  danger = false,
  onConfirm,
  onCancel,
}: {
  title: string;
  children: ReactNode;
  confirmLabel: string;
  busy: boolean;
  /** Shown inside the dialog when the request fails. */
  error: string | null;
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const bodyId = useId();

  useEffect(() => {
    const dialog = ref.current;
    if (dialog === null) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!dialog.open) dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
      const target =
        opener !== null && opener.isConnected
          ? opener
          : document.querySelector<HTMLElement>("h1.page-heading");
      target?.focus();
    };
  }, []);

  return (
    <dialog
      ref={ref}
      className="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={bodyId}
      onCancel={(event) => {
        // Escape. The browser would close the dialog itself: the page decides (by unmounting it) instead.
        event.preventDefault();
        if (!busy) onCancel();
      }}
      // A browser may close the dialog on a second Escape even when `cancel` was prevented: follow it.
      onClose={() => {
        if (!busy) onCancel();
      }}
    >
      <h2 id={titleId} className="dialog-title">
        {title}
      </h2>
      <div id={bodyId} className="dialog-body">
        {children}
      </div>
      <Notice kind="error" message={error} />
      <div className="actions">
        <button
          type="button"
          className="button"
          autoFocus
          aria-disabled={busy}
          onClick={() => {
            if (!busy) onCancel();
          }}
        >
          Cancel
        </button>
        <button
          type="button"
          className={`button primary${danger ? " danger" : ""}`}
          aria-disabled={busy}
          onClick={() => {
            if (!busy) onConfirm();
          }}
        >
          {busy ? "Working…" : confirmLabel}
        </button>
      </div>
    </dialog>
  );
}
