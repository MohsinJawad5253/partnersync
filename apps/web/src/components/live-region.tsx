"use client";
// One polite live region for the whole app (P1-12): `useAnnounce()(text)` makes a screen reader say something that has no
// element of its own, such as "Link copied". The region exists from the first render, so announcements are reliable.
// Part 2 uses it for the copy button, the organisation switch and the "organisation changed" notice.
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";

const AnnounceContext = createContext<(text: string) => void>(() => undefined);

export function useAnnounce(): (text: string) => void {
  return useContext(AnnounceContext);
}

export function LiveRegionProvider({ children }: { children: ReactNode }) {
  const [text, setText] = useState("");
  // The same text twice in a row is not announced twice; a trailing non-breaking space makes the second one new.
  const announce = useCallback((next: string) => {
    setText((previous) => (previous === next ? `${next}\u00a0` : next));
  }, []);
  const value = useMemo(() => announce, [announce]);
  return (
    <AnnounceContext.Provider value={value}>
      {children}
      <div role="status" aria-live="polite" aria-atomic="true" className="visually-hidden">
        {text}
      </div>
    </AnnounceContext.Provider>
  );
}
