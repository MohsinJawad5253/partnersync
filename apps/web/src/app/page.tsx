"use client";
// The home route (P1-12): sends a signed-in person to `/orgs` and everyone else to `/sign-in`. Both are fixed internal
// routes; nothing from the request decides where to go. The page shows a status line while it asks, and a retry if the
// server cannot be reached.
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Notice, PageHeading } from "../components/ui";
import { api, isAbort } from "../lib/api";
import { genericErrorMessage } from "../lib/messages";
import { useAbortScope } from "../lib/use-abort-scope";

export default function HomePage() {
  const router = useRouter();
  const scope = useAbortScope();
  const [failure, setFailure] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const session = await api.getSession({ signal: scope() });
        if (live) router.replace(session === null ? "/sign-in" : "/orgs");
      } catch (error) {
        if (live && !isAbort(error)) setFailure(genericErrorMessage(error));
      }
    })();
    return () => {
      live = false;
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
