"use client";
// The error boundary of every page (P1-12): an unexpected failure of a page shows a sentence and a retry, never a stack
// trace or a value. Next.js's own fallback uses inline styles, which the Content-Security-Policy blocks.
import { useEffect, useRef } from "react";

export default function PageError({ reset }: { error: Error; reset: () => void }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  return (
    <section aria-labelledby="error-heading" className="card" role="alert">
      <h1 id="error-heading" ref={heading} tabIndex={-1} className="page-heading">
        Something went wrong
      </h1>
      <p>This page could not be shown. Try again; if it keeps happening, reload the page.</p>
      <button type="button" className="button primary" onClick={reset}>
        Try again
      </button>
    </section>
  );
}
