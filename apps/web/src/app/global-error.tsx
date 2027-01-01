"use client";
// The last-resort error page (P1-12): it replaces the whole root layout, so it brings its own html and body and the
// shared stylesheet. No inline styles (the Content-Security-Policy blocks them).
import "./globals.css";

export default function GlobalError({ reset }: { error: Error; reset: () => void }) {
  return (
    <html lang="en">
      <body>
        <main className="site-main">
          <section className="card" role="alert">
            <h1 className="page-heading">Something went wrong</h1>
            <p>
              The application could not be shown. Try again; if it keeps happening, reload the page.
            </p>
            <button type="button" className="button primary" onClick={reset}>
              Try again
            </button>
          </section>
        </main>
      </body>
    </html>
  );
}
