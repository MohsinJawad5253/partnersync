// The root layout (P1-12): skip link, landmark regions, language, and the live region. It reads the request on purpose
// (`connection()`), which makes every page dynamically rendered, as the nonce-based CSP requires: a page rendered once at
// build time could not carry a fresh nonce (https://nextjs.org/docs/app/guides/content-security-policy, 2026-12-30).
import type { Metadata, Viewport } from "next";
import { connection } from "next/server";
import type { ReactNode } from "react";
import { LiveRegionProvider } from "../components/live-region";
import "./globals.css";

export const metadata: Metadata = {
  title: { default: "PartnerSync", template: "%s · PartnerSync" },
  description: "Sign in to PartnerSync.",
  // Never send a Referer from this app, to anyone (the proxy sets the header too).
  referrer: "no-referrer",
  robots: { index: false, follow: false },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  colorScheme: "light dark",
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  await connection();
  return (
    <html lang="en">
      <body>
        <a className="skip-link" href="#main-content">
          Skip to main content
        </a>
        <LiveRegionProvider>
          <header className="site-header" role="banner">
            <span className="site-name">PartnerSync</span>
          </header>
          <main id="main-content" className="site-main" tabIndex={-1}>
            {children}
          </main>
          <footer className="site-footer" role="contentinfo">
            <p>Demonstration data only. Never enter real documents.</p>
          </footer>
        </LiveRegionProvider>
      </body>
    </html>
  );
}
