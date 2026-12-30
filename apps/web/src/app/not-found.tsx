// A 404 page of our own (P1-12). Next.js's built-in one carries inline `style` attributes and an inline <style> element,
// which the Content-Security-Policy (no `unsafe-inline`) blocks. This one uses the global stylesheet only.
import Link from "next/link";

export const metadata = { title: "Not found" };

export default function NotFound() {
  return (
    <section aria-labelledby="not-found-heading" className="card">
      <h1 id="not-found-heading" className="page-heading">
        Page not found
      </h1>
      <p>This page does not exist.</p>
      <p>
        <Link href="/">Go to the start page</Link>
      </p>
    </section>
  );
}
