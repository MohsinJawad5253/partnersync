"use client";
// React glue for the organisation store (P1-12 part 2): the browser singleton and the hooks the pages use.
//
// `useOrgResource` is the page-level loader: it asks for one kind of organisation data through the store (so the answer
// is dropped if the organisation changed meanwhile), keeps the answer in the store, and reports loading, ready or a
// failure the page can describe. A 404 on a load means "not a member": the selection is dropped and the app shows the
// organisation picker.
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { api } from "./api";
import { describeLoadFailure, type LoadFailure } from "./failure-messages";
import {
  createBrowserChannel,
  createBrowserStorage,
  createVisibilityListener,
  type BrowserHost,
} from "./org-browser";
import type { OrgDataKey, OrgDataMap, UserDataKey, UserDataMap } from "./org-data";
import {
  createOrgStore,
  type OrgRequestContext,
  type OrgStore,
  type OrgStoreState,
  type UserRequestContext,
} from "./org-store";

let singleton: OrgStore | undefined;

/**
 * The store of this browser tab. On the server (rendering the first HTML) it has no storage and no channel: nothing is
 * known there and no request ever runs there (effects do not run on the server).
 */
export function getOrgStore(): OrgStore {
  if (singleton === undefined) {
    const host = typeof window === "undefined" ? undefined : (window as unknown as BrowserHost);
    singleton = createOrgStore({
      client: api,
      storage: createBrowserStorage(host),
      channel: createBrowserChannel(host),
      onVisible: createVisibilityListener(host),
    });
  }
  return singleton;
}

export function useOrgState(): OrgStoreState {
  const store = getOrgStore();
  return useSyncExternalStore(store.subscribe, store.getState, store.getServerState);
}

export function useOrgData<K extends OrgDataKey>(key: K): OrgDataMap[K] | undefined {
  const store = getOrgStore();
  return useSyncExternalStore(
    store.subscribe,
    () => store.getOrgData(key),
    () => undefined,
  );
}

export function useUserData<K extends UserDataKey>(key: K): UserDataMap[K] | undefined {
  const store = getOrgStore();
  return useSyncExternalStore(
    store.subscribe,
    () => store.getUserData(key),
    () => undefined,
  );
}

export type Phase = "loading" | "ready" | "failed";

export interface Resource<T> {
  phase: Phase;
  data: T | undefined;
  failure: LoadFailure | null;
  /** Ask again (after a failure, or after a change that makes the list out of date). */
  reload(): void;
}

function toResource<T>(data: T | undefined, failure: LoadFailure | null, reload: () => void) {
  const phase: Phase = failure !== null ? "failed" : data !== undefined ? "ready" : "loading";
  return { phase, data, failure, reload } satisfies Resource<T>;
}

/**
 * Loads one kind of organisation data. `fetcher` must be a stable function (declared at module level): it is a
 * dependency of the effect. `enabled` is false while no organisation is selected.
 */
export function useOrgResource<K extends OrgDataKey>(
  key: K,
  fetcher: (context: OrgRequestContext) => Promise<OrgDataMap[K]>,
  options: { enabled?: boolean } = {},
): Resource<OrgDataMap[K]> {
  const store = getOrgStore();
  const { generation } = useOrgState();
  const data = useOrgData(key);
  const enabled = options.enabled ?? true;
  const [failure, setFailure] = useState<LoadFailure | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!enabled) return;
    let live = true;
    void (async () => {
      setFailure(null);
      try {
        const outcome = await store.loadOrgData(key, fetcher);
        if (live && !outcome.stale) setFailure(null);
      } catch (error) {
        if (!live) return;
        const described = describeLoadFailure(error);
        if (described.kind === "not-found") store.leaveOrganisation();
        else setFailure(described);
      }
    })();
    return () => {
      live = false;
    };
  }, [store, key, fetcher, enabled, generation, attempt]);

  const reload = useCallback(() => {
    setFailure(null);
    setAttempt((n) => n + 1);
  }, []);
  return toResource(data, failure, reload);
}

/** The same for data of the person (not an organisation): `GET /v1/organizations`, `GET /v1/me`. */
export function useUserResource<K extends UserDataKey>(
  key: K,
  fetcher: (context: UserRequestContext) => Promise<UserDataMap[K]>,
  options: { enabled?: boolean; requireFresh?: boolean } = {},
): Resource<UserDataMap[K]> {
  const store = getOrgStore();
  const stored = useUserData(key);
  const enabled = options.enabled ?? true;
  const [failure, setFailure] = useState<LoadFailure | null>(null);
  const [attempt, setAttempt] = useState(0);
  // `requireFresh`: data kept from an earlier visit is not shown as the answer until this hook has asked again.
  const [fresh, setFresh] = useState(false);
  const data = options.requireFresh === true && !fresh ? undefined : stored;

  useEffect(() => {
    if (!enabled) return;
    let live = true;
    void (async () => {
      setFailure(null);
      try {
        const outcome = await store.loadUserData(key, fetcher);
        if (live && !outcome.stale) {
          setFailure(null);
          setFresh(true);
        }
      } catch (error) {
        if (live) setFailure(describeLoadFailure(error));
      }
    })();
    return () => {
      live = false;
    };
  }, [store, key, fetcher, enabled, attempt]);

  const reload = useCallback(() => {
    setFailure(null);
    setAttempt((n) => n + 1);
  }, []);
  return toResource(data, failure, reload);
}

/** Fetchers for the person's data (module-level so they are stable effect dependencies). */
export const fetchOrganizations = async ({ client, signal }: UserRequestContext) =>
  (await client.listOrganizations({ signal })).organizations;
export const fetchMe = ({ client, signal }: UserRequestContext) => client.me({ signal });
export const fetchOrganization = ({ api: orgApi }: OrgRequestContext) => orgApi.organization();
