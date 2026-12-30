"use client";
// Sign out (P1-12): ends the session at the API (which expires the cookie through the proxy), then goes to the sign-in
// page. Part 2 wraps this to tell the other open tabs and to clear the data store. A failure is shown, not swallowed:
// a person who thinks they are signed out must not be signed in.
import { useRouter } from "next/navigation";
import { useState } from "react";
import { api, isAbort } from "../lib/api";
import { genericErrorMessage } from "../lib/messages";
import { useAbortScope } from "../lib/use-abort-scope";
import { Notice } from "./ui";

export function SignOutButton({ onSignedOut }: { onSignedOut?: () => void }) {
  const router = useRouter();
  const scope = useAbortScope();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  async function signOut() {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    try {
      await api.signOut({ signal: scope() });
      onSignedOut?.();
      router.replace("/sign-in");
    } catch (error) {
      if (isAbort(error)) return;
      setFailure(genericErrorMessage(error));
      setBusy(false);
    }
  }

  return (
    <>
      <button type="button" className="button" aria-disabled={busy} onClick={() => void signOut()}>
        {busy ? "Signing out…" : "Sign out"}
      </button>
      <Notice kind="error" message={failure} />
    </>
  );
}
