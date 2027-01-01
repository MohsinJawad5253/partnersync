// The organisation store (P1-12 part 2): the ONE place that knows which organisation is selected and holds what was
// loaded for it. Pure TypeScript, no React, no `window`: everything it touches in a browser (storage, the other tabs,
// the page becoming visible, the API client) is passed in, so it is tested with fakes.
//
// What it guarantees (the owner's rule: no data of organisation A may ever render under organisation B):
//   1. Every request for organisation data goes through `request()`. It reads the CURRENT organisation, builds the
//      API calls bound to it (so `X-Organization-Id` can only be the current one), owns an AbortController, and
//      remembers the SWITCH GENERATION it started in.
//   2. When the organisation changes, `wipe()` aborts every in-flight organisation request, deletes all organisation
//      data (members, invitations, audit entries, a link just created) and raises the generation. A response that
//      arrives later, even from a fetch that ignored the abort, finds a different generation and is dropped:
//      `request()` returns `{ stale: true }` and the caller renders and stores nothing. `setOrgData()` checks the
//      generation again, so a caller that forgot the outcome still cannot store stale data.
//   3. The selected id (a UUID, not secret) is kept in localStorage and sent to the other tabs. A tab that receives a
//      different id wipes at once and moves to it; a sign-out in one tab ends the session in all of them.
//   4. Nothing but the selected organisation id ever reaches storage or the channel. Data, links and tokens never do.
//
// Two epochs: `generation` changes whenever the organisation changes or the session ends; `sessionEpoch` only when the
// session ends. Requests for the person (`GET /v1/organizations`, `GET /v1/me`) are tied to the session epoch: they
// survive an organisation switch and die with the session.
import { isAbort, isApiError, type ApiClient } from "./api";
import type { OrgDataKey, OrgDataMap, UserDataKey, UserDataMap } from "./org-data";
import { bindOrgApi, type OrgApi } from "./org-api";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** `null` unless the value is exactly an organisation id. Anything read from storage or another tab goes through this. */
export function parseOrgId(value: unknown): string | null {
  return typeof value === "string" && UUID.test(value) ? value : null;
}

/** The organisation id in the browser's storage. `persistent` is false when storage cannot be used. */
export interface OrgStorage {
  readonly persistent: boolean;
  read(): string | null;
  write(orgId: string | null): void;
}

/** What one tab tells the others. No data, no names, no tokens: an organisation id, or "signed out". */
export type CrossTabMessage = { type: "org-selected"; orgId: string } | { type: "signed-out" };

/** Validates a message from another tab (or from anything that can post to the channel). */
export function parseCrossTabMessage(raw: unknown): CrossTabMessage | null {
  if (typeof raw !== "object" || raw === null) return null;
  const message = raw as Record<string, unknown>;
  if (message["type"] === "signed-out") return { type: "signed-out" };
  if (message["type"] === "org-selected") {
    const orgId = parseOrgId(message["orgId"]);
    return orgId === null ? null : { type: "org-selected", orgId };
  }
  return null;
}

export interface CrossTabChannel {
  post(message: CrossTabMessage): void;
  /** Returns the function that stops listening. Handlers get valid messages only. */
  subscribe(handler: (message: CrossTabMessage) => void): () => void;
}

export interface OrgStoreDeps {
  client: ApiClient;
  storage: OrgStorage;
  channel: CrossTabChannel;
  /** Calls the handler when this tab becomes visible or gets focus again (to catch a message it missed). */
  onVisible?: (handler: () => void) => () => void;
}

export type OrgNotice =
  /** Another tab selected a different organisation; this tab followed. */
  | { kind: "switched-elsewhere"; orgId: string }
  /** The API said the person is not a member (404): the selection was dropped. */
  | { kind: "not-member" }
  /** The session ended (a 401). */
  | { kind: "session-ended" }
  /** Another tab signed out. */
  | { kind: "signed-out-elsewhere" };

export interface OrgStoreState {
  /** `init()` has read the storage. Before that nothing is known and no request may run. */
  readonly ready: boolean;
  readonly selectedOrgId: string | null;
  /** Raised whenever the organisation changes or the session ends. */
  readonly generation: number;
  /** The session ended in this tab, in another tab, or by a 401: the app goes to the sign-in page. */
  readonly signedOut: boolean;
  readonly notice: OrgNotice | null;
  /** False when localStorage could not be used: switching still works in this tab, other tabs are not told by storage. */
  readonly persistent: boolean;
}

export const INITIAL_ORG_STATE: OrgStoreState = Object.freeze({
  ready: false,
  selectedOrgId: null,
  generation: 0,
  signedOut: false,
  notice: null,
  persistent: true,
});

export type RequestOutcome<T> = { stale: true } | { stale: false; value: T; generation: number };

const STALE = Object.freeze({ stale: true as const });

/** A request for organisation data was made with no organisation selected (a page bug; the shell redirects first). */
export class NoOrganisationError extends Error {
  constructor() {
    super("No organisation is selected");
    this.name = "NoOrganisationError";
  }
}

export interface RequestOptions {
  /** A new request in the same scope aborts the one before it (a filter change, a second click on "Load more"). */
  scope?: string;
}

export interface OrgRequestContext {
  api: OrgApi;
  signal: AbortSignal;
  orgId: string;
  generation: number;
}

export interface UserRequestContext {
  client: ApiClient;
  signal: AbortSignal;
}

export class OrgStore {
  private state: OrgStoreState = INITIAL_ORG_STATE;
  private readonly listeners = new Set<() => void>();
  private readonly orgData = new Map<string, unknown>();
  private readonly userData = new Map<string, unknown>();
  private readonly orgControllers = new Set<AbortController>();
  private readonly userControllers = new Set<AbortController>();
  private readonly orgScopes = new Map<string, AbortController>();
  private readonly userScopes = new Map<string, AbortController>();
  private sessionEpoch = 0;
  private initCount = 0;
  private teardown: (() => void)[] = [];

  constructor(private readonly deps: OrgStoreDeps) {}

  // ---- subscription (for useSyncExternalStore) ----------------------------------------------------------------

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getState = (): OrgStoreState => this.state;

  /** What the server renders: nothing is known there. */
  readonly getServerState = (): OrgStoreState => INITIAL_ORG_STATE;

  private patch(change: Partial<OrgStoreState>): void {
    this.state = Object.freeze({ ...this.state, ...change });
    for (const listener of [...this.listeners]) listener();
  }

  // ---- lifecycle ----------------------------------------------------------------------------------------------

  /** Reads the selection from storage and starts listening to the other tabs. Safe to call twice (React strict mode). */
  readonly init = (): (() => void) => {
    if (this.initCount === 0) {
      this.teardown = [
        this.deps.channel.subscribe(this.onMessage),
        ...(this.deps.onVisible !== undefined ? [this.deps.onVisible(this.syncFromStorage)] : []),
      ];
      const persistent = this.deps.storage.persistent;
      // Storage is the truth when it works. Without it the selection lives in memory only: keep what this tab has.
      const stored = persistent ? parseOrgId(this.deps.storage.read()) : this.state.selectedOrgId;
      if (this.state.ready && stored !== this.state.selectedOrgId) {
        // Started again after a pause (no listener ran) and the selection changed meanwhile: nothing loaded before
        // belongs to it.
        this.wipe();
        this.patch({
          persistent,
          selectedOrgId: stored,
          generation: this.state.generation + 1,
        });
      } else {
        this.patch({ ready: true, selectedOrgId: stored, persistent });
      }
    }
    this.initCount += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.initCount -= 1;
      if (this.initCount === 0) {
        for (const stop of this.teardown) stop();
        this.teardown = [];
        this.abortAll();
      }
    };
  };

  /** A person has signed in (the app area was opened): forget that a session ended. Data stays empty until loaded. */
  readonly beginSession = (): void => {
    if (this.state.signedOut || this.state.notice?.kind === "session-ended") {
      this.patch({ signedOut: false, notice: null });
    }
  };

  // ---- the selected organisation ------------------------------------------------------------------------------

  /** Selects an organisation of this tab, wipes the previous one's data and tells the other tabs. */
  readonly select = (orgId: string): boolean => {
    const id = parseOrgId(orgId);
    if (id === null || id === this.state.selectedOrgId) return false;
    this.wipe();
    this.deps.storage.write(id);
    this.patch({
      selectedOrgId: id,
      generation: this.state.generation + 1,
      notice: null,
    });
    this.deps.channel.post({ type: "org-selected", orgId: id });
    return true;
  };

  /** The API says this person is not a member of the selected organisation (404): forget it and show the picker. */
  readonly leaveOrganisation = (): void => {
    if (this.state.selectedOrgId === null) return;
    this.wipe();
    this.deps.storage.write(null);
    this.patch({
      selectedOrgId: null,
      generation: this.state.generation + 1,
      notice: { kind: "not-member" },
    });
  };

  readonly dismissNotice = (): void => {
    if (this.state.notice !== null) this.patch({ notice: null });
  };

  /** The person signed out here: end the session, tell the other tabs. */
  readonly signedOutHere = (): void => {
    this.endSession(null);
    this.deps.channel.post({ type: "signed-out" });
  };

  /** A request got 401 (the session is gone): end the session here only (the other tabs find out by themselves). */
  private endSession(notice: OrgNotice | null): void {
    this.abortAll();
    this.orgData.clear();
    this.userData.clear();
    this.sessionEpoch += 1;
    this.deps.storage.write(null);
    this.patch({
      selectedOrgId: null,
      generation: this.state.generation + 1,
      signedOut: true,
      notice,
    });
  }

  /** Aborts organisation requests and deletes every organisation's data. Does not change the generation by itself. */
  private wipe(): void {
    for (const controller of this.orgControllers) controller.abort();
    this.orgControllers.clear();
    this.orgScopes.clear();
    this.orgData.clear();
  }

  private abortAll(): void {
    this.wipe();
    for (const controller of this.userControllers) controller.abort();
    this.userControllers.clear();
    this.userScopes.clear();
  }

  // ---- the other tabs -----------------------------------------------------------------------------------------

  private readonly onMessage = (message: CrossTabMessage): void => {
    if (message.type === "signed-out") {
      this.endSession({ kind: "signed-out-elsewhere" });
      return;
    }
    this.followOtherTab(message.orgId);
  };

  private followOtherTab(orgId: string): void {
    if (orgId === this.state.selectedOrgId) return;
    this.wipe();
    this.patch({
      selectedOrgId: orgId,
      generation: this.state.generation + 1,
      notice: { kind: "switched-elsewhere", orgId },
    });
  }

  /** A tab that was hidden may have missed a message: compare with what storage says now. */
  private readonly syncFromStorage = (): void => {
    if (!this.state.ready || this.state.signedOut) return;
    const stored = parseOrgId(this.deps.storage.read());
    if (stored !== null && stored !== this.state.selectedOrgId) this.followOtherTab(stored);
  };

  // ---- data ---------------------------------------------------------------------------------------------------

  readonly getOrgData = <K extends OrgDataKey>(key: K): OrgDataMap[K] | undefined =>
    this.orgData.get(key) as OrgDataMap[K] | undefined;

  readonly getUserData = <K extends UserDataKey>(key: K): UserDataMap[K] | undefined =>
    this.userData.get(key) as UserDataMap[K] | undefined;

  /** Stores organisation data, but only for the generation the caller started in. False means it was dropped. */
  readonly setOrgData = <K extends OrgDataKey>(
    key: K,
    value: OrgDataMap[K],
    generation: number,
  ): boolean => {
    if (generation !== this.state.generation || this.state.selectedOrgId === null) return false;
    this.orgData.set(key, value);
    this.notifyData();
    return true;
  };

  /** Changes stored data in place (appending a page), again only for the caller's generation. */
  readonly updateOrgData = <K extends OrgDataKey>(
    key: K,
    generation: number,
    change: (current: OrgDataMap[K] | undefined) => OrgDataMap[K] | undefined,
  ): boolean => {
    if (generation !== this.state.generation || this.state.selectedOrgId === null) return false;
    const next = change(this.orgData.get(key) as OrgDataMap[K] | undefined);
    if (next === undefined) this.orgData.delete(key);
    else this.orgData.set(key, next);
    this.notifyData();
    return true;
  };

  readonly clearOrgData = (key: OrgDataKey): void => {
    if (this.orgData.delete(key)) this.notifyData();
  };

  /** Data changed without a state change: listeners read the new snapshot (their selectors return the new value). */
  private notifyData(): void {
    for (const listener of [...this.listeners]) listener();
  }

  // ---- requests -----------------------------------------------------------------------------------------------

  /**
   * The one way to ask for organisation data or change it. `run` gets calls bound to the current organisation and a
   * signal that is aborted when the organisation changes, the session ends or a newer request of the same scope starts.
   * Returns `{ stale: true }` for an answer that must not be shown or stored (switched away, aborted, superseded,
   * session ended). Other failures throw (an ApiCallError, for the page to describe).
   */
  readonly request = async <T>(
    run: (context: OrgRequestContext) => Promise<T>,
    options: RequestOptions = {},
  ): Promise<RequestOutcome<T>> => {
    const orgId = this.state.selectedOrgId;
    if (orgId === null) throw new NoOrganisationError();
    const generation = this.state.generation;
    const controller = new AbortController();
    this.track(controller, this.orgControllers, this.orgScopes, options.scope);
    const current = () => generation === this.state.generation && !controller.signal.aborted;
    try {
      const value = await run({
        api: bindOrgApi(this.deps.client, { signal: controller.signal, orgId }),
        signal: controller.signal,
        orgId,
        generation,
      });
      return current() ? { stale: false, value, generation } : STALE;
    } catch (error) {
      if (!current() || isAbort(error)) return STALE;
      if (isApiError(error) && error.status === 401) {
        this.endSession({ kind: "session-ended" });
        return STALE;
      }
      throw error;
    } finally {
      this.untrack(controller, this.orgControllers, this.orgScopes, options.scope);
    }
  };

  /** Runs a request and stores its answer under `key`, unless it went stale. */
  readonly loadOrgData = async <K extends OrgDataKey>(
    key: K,
    run: (context: OrgRequestContext) => Promise<OrgDataMap[K]>,
    options: RequestOptions = {},
  ): Promise<RequestOutcome<OrgDataMap[K]>> => {
    const outcome = await this.request(run, { scope: options.scope ?? key });
    if (!outcome.stale) this.setOrgData(key, outcome.value, outcome.generation);
    return outcome;
  };

  /** A request for the person (not for an organisation): tied to the session, not to the selected organisation. */
  readonly userRequest = async <T>(
    run: (context: UserRequestContext) => Promise<T>,
    options: RequestOptions = {},
  ): Promise<RequestOutcome<T>> => {
    const epoch = this.sessionEpoch;
    const generation = this.state.generation;
    const controller = new AbortController();
    this.track(controller, this.userControllers, this.userScopes, options.scope);
    const current = () => epoch === this.sessionEpoch && !controller.signal.aborted;
    try {
      const value = await run({ client: this.deps.client, signal: controller.signal });
      return current() ? { stale: false, value, generation } : STALE;
    } catch (error) {
      if (!current() || isAbort(error)) return STALE;
      if (isApiError(error) && error.status === 401) {
        this.endSession({ kind: "session-ended" });
        return STALE;
      }
      throw error;
    } finally {
      this.untrack(controller, this.userControllers, this.userScopes, options.scope);
    }
  };

  readonly loadUserData = async <K extends UserDataKey>(
    key: K,
    run: (context: UserRequestContext) => Promise<UserDataMap[K]>,
  ): Promise<RequestOutcome<UserDataMap[K]>> => {
    const epoch = this.sessionEpoch;
    const outcome = await this.userRequest(run, { scope: `user:${key}` });
    if (!outcome.stale && epoch === this.sessionEpoch) {
      this.userData.set(key, outcome.value);
      this.notifyData();
    }
    return outcome;
  };

  private track(
    controller: AbortController,
    group: Set<AbortController>,
    scopes: Map<string, AbortController>,
    scope: string | undefined,
  ): void {
    if (scope !== undefined) {
      scopes.get(scope)?.abort();
      scopes.set(scope, controller);
    }
    group.add(controller);
  }

  private untrack(
    controller: AbortController,
    group: Set<AbortController>,
    scopes: Map<string, AbortController>,
    scope: string | undefined,
  ): void {
    group.delete(controller);
    if (scope !== undefined && scopes.get(scope) === controller) scopes.delete(scope);
  }

  /** For tests and diagnostics: how many requests are still running. */
  readonly inFlight = (): number => this.orgControllers.size + this.userControllers.size;
}

export function createOrgStore(deps: OrgStoreDeps): OrgStore {
  return new OrgStore(deps);
}
