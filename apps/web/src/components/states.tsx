"use client";
// The states every organisation page shares (P1-12 part 2): loading, empty, failure with a retry, no permission. Plain
// language, one place, so no page can forget one.
import type { ReactNode } from "react";
import type { LoadFailure } from "../lib/failure-messages";
import { Notice } from "./ui";

export function LoadingState({ what }: { what: string }) {
  return (
    <p role="status" className="muted">
      Loading {what}…
    </p>
  );
}

export function EmptyState({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty-state">
      <p>
        <strong>{title}</strong>
      </p>
      {children}
    </div>
  );
}

/**
 * A failed load. A missing permission (403) is explained and has no retry (asking again cannot help); every other
 * failure says what happened and offers "Try again". A 404 (not a member) never gets here: the page shows the picker.
 */
export function FailureState({ failure, onRetry }: { failure: LoadFailure; onRetry: () => void }) {
  if (failure.kind === "forbidden") {
    return (
      <div className="notice notice-info" role="status">
        <p>
          <strong>You do not have permission to see this page.</strong>
        </p>
        <p>
          Your role in this organisation does not include it. If you think this is wrong, ask an
          Admin of the organisation.
        </p>
      </div>
    );
  }
  return (
    <>
      <Notice kind="error" message={failure.message} />
      <div className="actions">
        <button type="button" className="button" onClick={onRetry}>
          Try again
        </button>
      </div>
    </>
  );
}
