"use client";
// A page's requests share one scope: starting a new request aborts the one before it, and leaving the page aborts the
// last (P1-12). A late answer of an aborted request is never used (the call throws AbortError, see api.ts `isAbort`).
import { useCallback, useEffect, useRef } from "react";

export function useAbortScope(): () => AbortSignal {
  const current = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      current.current?.abort();
      current.current = null;
    },
    [],
  );
  return useCallback(() => {
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    return controller.signal;
  }, []);
}
