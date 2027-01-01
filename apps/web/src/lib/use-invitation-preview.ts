"use client";
// Looks an invitation up for display (POST /v1/invitations/preview): which organisation, which role, the masked email.
// The token goes in the request body. The API answers 404 for every unusable invitation (unknown, expired, revoked,
// used), so "invalid" is all this can say.
import type { InvitationPreviewResponse } from "@partnersync/contracts";
import { useCallback, useEffect, useState } from "react";
import { api, isAbort, isApiError } from "./api";
import { genericErrorMessage } from "./messages";
import { useAbortScope } from "./use-abort-scope";

export type PreviewState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; preview: InvitationPreviewResponse }
  | { status: "invalid" }
  | { status: "error"; message: string };

export function useInvitationPreview(token: string | null): {
  state: PreviewState;
  retry(): void;
} {
  const scope = useAbortScope();
  const [state, setState] = useState<PreviewState>({ status: "idle" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (token === null) return;
    let live = true;
    void (async () => {
      setState({ status: "loading" });
      try {
        const preview = await api.previewInvitation(token, { signal: scope() });
        if (live) setState({ status: "ready", preview });
      } catch (error) {
        if (!live || isAbort(error)) return;
        setState(
          isApiError(error, "not_found")
            ? { status: "invalid" }
            : { status: "error", message: genericErrorMessage(error) },
        );
      }
    })();
    return () => {
      live = false;
    };
  }, [token, attempt, scope]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return { state: token === null ? { status: "idle" } : state, retry };
}
