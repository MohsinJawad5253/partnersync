"use client";
// The invitation token of a page (P1-12): read once from the URL fragment (or from memory when the person came from
// another page of the same flow), removed from the address bar at once, held in memory only, and forgotten when the page
// is left, unless the page hands it on to the next step of the flow (`handOff`, called right before navigating to
// sign-in, sign-up or accept). Nothing is stored anywhere that survives a reload.
import { useCallback, useEffect, useRef, useState } from "react";
import { takeFragmentToken } from "./fragment-token";
import {
  clearPendingInvitation,
  peekPendingInvitation,
  setPendingInvitation,
} from "./pending-invitation";

export interface InvitationToken {
  /** False until the first client render has looked at the address bar. */
  ready: boolean;
  token: string | null;
  /** Forget it now (after use, or when it is refused for good). */
  forget(): void;
  /** Keep it in memory across the next navigation (do not clear it when this page unmounts). */
  handOff(): void;
}

export function useInvitationToken(): InvitationToken {
  const [state, setState] = useState<{ ready: boolean; token: string | null }>({
    ready: false,
    token: null,
  });
  const mirror = useRef<string | null>(null);
  const looked = useRef(false);
  const handedOff = useRef(false);

  useEffect(() => {
    if (!looked.current) {
      looked.current = true;
      const found = takeFragmentToken(window) ?? peekPendingInvitation();
      mirror.current = found;
      if (found !== null) setPendingInvitation(found);
      setState({ ready: true, token: found });
    } else if (mirror.current !== null) {
      // React's development double-run of effects cleared the memory copy: put it back.
      setPendingInvitation(mirror.current);
    }
    return () => {
      if (!handedOff.current) clearPendingInvitation();
    };
  }, []);

  const forget = useCallback(() => {
    mirror.current = null;
    clearPendingInvitation();
    setState({ ready: true, token: null });
  }, []);
  const handOff = useCallback(() => {
    handedOff.current = true;
  }, []);

  return { ready: state.ready, token: state.token, forget, handOff };
}
