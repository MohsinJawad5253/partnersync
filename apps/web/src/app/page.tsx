"use client";
// The home route (P1-12): sends a signed-in person to `/overview` (when an organisation was used last in this browser)
// or `/orgs`, and everyone else to `/sign-in`. All are fixed internal routes; nothing from the request decides where to go. The page shows a status line while it asks, and a retry if the
// server cannot be reached.
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Notice, PageHeading } from "../components/ui";
import { api, isAbort } from "../lib/api";
import { genericErrorMessage } from "../lib/messages";
import { useAbortScope } from "../lib/use-abort-scope";
import { getOrgStore } from "../lib/use-org";

export default function HomePage() {
  const router = useRouter();
  const scope = useAbortScope();
  const [failure, setFailure] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    // The organisation the person last used (its id is kept in localStorage; the API still decides whether they belong).
    const store = getOrgStore();
    const release = store.init();
    let live = true;
    void (async () => {
      try {
        const session = await api.getSession({ signal: scope() });
        if (live) {
          const last = store.getState().selectedOrgId;
          router.replace(session === null ? "/sign-in" : last !== null ? "/overview" : "/orgs");
        }
      } catch (error) {
        if (live && !isAbort(error)) setFailure(genericErrorMessage(error));
      }
    })();
    return () => {
      live = false;
      release();
    };
  }, [attempt, router, scope]);

  return (
    <section aria-labelledby="home-heading" className="card">
      <PageHeading id="home-heading">PartnerSync</PageHeading>
      {failure === null ? (
        <p role="status">Checking whether you are signed in…</p>
      ) : (
        <>
          <Notice kind="error" message={failure} />
          <button
            type="button"
            className="button"
            onClick={() => {
              setFailure(null);
              setAttempt((n) => n + 1);
            }}
          >
            Try again
          </button>
        </>
      )}
    </section>
  );
}
