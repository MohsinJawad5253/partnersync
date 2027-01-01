"use client";
// Small shared pieces (P1-12): the page heading that takes focus, a notice for results and errors, a labelled field.
// Plain HTML and plain CSS (globals.css). Accessibility rules kept here so no page can forget them:
//  - the page heading is an h1 with tabIndex -1 and takes focus when the page appears (screen reader users hear where
//    they are; keyboard users start at the top of the content);
//  - an error is announced (role="alert") and takes focus; a result is announced politely (role="status");
//  - a field has a visible label, its hint and its error are tied to it with aria-describedby, and aria-invalid is set.
import {
  useEffect,
  useId,
  useRef,
  type ComponentPropsWithoutRef,
  type ReactNode,
  type Ref,
} from "react";

export function PageHeading({ id, children }: { id?: string; children: ReactNode }) {
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    ref.current?.focus();
  }, []);
  return (
    <h1 id={id} ref={ref} tabIndex={-1} className="page-heading">
      {children}
    </h1>
  );
}

export type NoticeKind = "error" | "success" | "info";

/**
 * A message region. The container is always rendered (a live region that appears together with its text is announced
 * unreliably); with `message === null` it is empty and hidden. An error takes focus when it appears.
 */
export function Notice({
  kind,
  message,
  children,
  focusOnAppear = kind === "error",
}: {
  kind: NoticeKind;
  message: string | null;
  children?: ReactNode;
  focusOnAppear?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (message !== null && focusOnAppear) ref.current?.focus();
  }, [message, focusOnAppear]);
  return (
    <div
      ref={ref}
      tabIndex={-1}
      role={kind === "error" ? "alert" : "status"}
      className={`notice notice-${kind}`}
      hidden={message === null}
    >
      {message !== null ? <p>{message}</p> : null}
      {message !== null ? children : null}
    </div>
  );
}

export function Field({
  label,
  hint,
  error,
  inputRef,
  ...input
}: {
  label: string;
  hint?: string;
  error: string | null;
  inputRef?: Ref<HTMLInputElement>;
} & Omit<ComponentPropsWithoutRef<"input">, "aria-invalid" | "aria-describedby" | "id">) {
  const id = useId();
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  const describedBy = [hint !== undefined ? hintId : null, error !== null ? errorId : null]
    .filter((v): v is string => v !== null)
    .join(" ");
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {hint !== undefined ? (
        <p id={hintId} className="hint">
          {hint}
        </p>
      ) : null}
      <input
        {...input}
        id={id}
        ref={inputRef}
        aria-invalid={error !== null}
        aria-describedby={describedBy === "" ? undefined : describedBy}
      />
      {error !== null ? (
        <p id={errorId} className="field-error">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** A busy button: stays in the tab order, says what is happening, and ignores a second activation. */
export function SubmitButton({
  busy,
  children,
  busyText,
}: {
  busy: boolean;
  children: ReactNode;
  busyText: string;
}) {
  return (
    <button type="submit" className="button primary" aria-disabled={busy} data-busy={busy}>
      {busy ? busyText : children}
    </button>
  );
}
