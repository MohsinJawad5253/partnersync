// The organisation store (P1-12 part 2): switching, the generation counter, aborting, dropping late answers, wiping data,
// the other tabs, and storage that does not work. A fake fetch stands in for the API; there is no browser.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiClient, isApiError } from "./api";
import type { ShownLink } from "./org-data";
import {
  NoOrganisationError,
  createOrgStore,
  parseCrossTabMessage,
  parseOrgId,
  type CrossTabChannel,
  type CrossTabMessage,
  type OrgStore,
  type OrgStorage,
} from "./org-store";

const A = "0b9f2f5e-6f3a-4f7e-8f7b-3a1c2d4e5f60";
const B = "1c9f2f5e-6f3a-4f7e-8f7b-3a1c2d4e5f61";

const member = (name: string) => ({
  userId: "u1",
  name,
  email: "person@example.test",
  role: "admin",
  joinedAt: "2026-01-01T00:00:00.000Z",
});
const membersBody = (name: string) => ({ members: [member(name)] });
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

interface Pending {
  url: string;
  orgHeader: string | undefined;
  signal: AbortSignal;
  respond(response: Response): void;
}

/** A fake fetch whose answers the test hands out by hand. `ignoreAbort` models a fetch that does not stop when aborted. */
function manualFetch(options: { ignoreAbort?: boolean } = {}) {
  const pending: Pending[] = [];
  const fetchFn = ((url: string, init: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      const signal = init.signal as AbortSignal;
      pending.push({
        url,
        orgHeader: (init.headers as Record<string, string>)["X-Organization-Id"],
        signal,
        respond: resolve,
      });
      if (options.ignoreAbort !== true) {
        signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      }
    })) as unknown as typeof fetch;
  return { pending, client: createApiClient({ fetchFn }) };
}

/** A fake fetch that answers after `delayMs` of (fake) time, from a function of the organisation header. */
function slowFetch(delayMs: number, reply: (org: string | undefined) => Response) {
  const calls: { org: string | undefined; signal: AbortSignal }[] = [];
  const fetchFn = ((_url: string, init: RequestInit) =>
    new Promise<Response>((resolve) => {
      const org = (init.headers as Record<string, string>)["X-Organization-Id"];
      calls.push({ org, signal: init.signal as AbortSignal });
      setTimeout(() => resolve(reply(org)), delayMs); // ignores the abort signal on purpose
    })) as unknown as typeof fetch;
  return { calls, client: createApiClient({ fetchFn }) };
}

function fakeStorage(initial: string | null = null, persistent = true) {
  const writes: (string | null)[] = [];
  const state = { value: initial };
  const storage: OrgStorage = {
    persistent,
    read: () => state.value,
    write: (id) => {
      writes.push(id);
      if (persistent) state.value = id;
    },
  };
  return { storage, writes, state };
}

/** Tabs of one browser: a message posted by one is delivered to the others (like BroadcastChannel), never to itself. */
function makeBus() {
  const members = new Set<{ handlers: Set<(m: CrossTabMessage) => void> }>();
  const posted: unknown[] = [];
  return {
    posted,
    channel(): CrossTabChannel {
      const me = { handlers: new Set<(m: CrossTabMessage) => void>() };
      members.add(me);
      return {
        post(message) {
          posted.push(message);
          for (const other of members) {
            if (other === me) continue;
            const parsed = parseCrossTabMessage(JSON.parse(JSON.stringify(message)));
            if (parsed !== null) for (const handler of [...other.handlers]) handler(parsed);
          }
        },
        subscribe(handler) {
          me.handlers.add(handler);
          return () => me.handlers.delete(handler);
        },
      };
    },
  };
}

const silentChannel: CrossTabChannel = { post: () => undefined, subscribe: () => () => undefined };

function makeStore(
  client = manualFetch().client,
  extra: Partial<Parameters<typeof createOrgStore>[0]> = {},
) {
  const storage = fakeStorage();
  const store = createOrgStore({
    client,
    storage: storage.storage,
    channel: silentChannel,
    ...extra,
  });
  store.init();
  return { store, storage };
}

const shownLink = (): ShownLink => ({
  kind: "invitation",
  link: `https://app.example.test/invite#${"x".repeat(43)}`,
  expiresAt: "2026-02-01T00:00:00.000Z",
  subject: "someone",
});

describe("parseOrgId and parseCrossTabMessage", () => {
  it("accept an organisation id and refuse everything else", () => {
    expect(parseOrgId(A)).toBe(A);
    for (const bad of [null, undefined, 1, "", "not-a-uuid", A.toUpperCase(), `${A} `, {}]) {
      expect(parseOrgId(bad)).toBeNull();
    }
  });

  it("accepts the two message types and nothing else", () => {
    expect(parseCrossTabMessage({ type: "org-selected", orgId: A })).toEqual({
      type: "org-selected",
      orgId: A,
    });
    expect(parseCrossTabMessage({ type: "signed-out", extra: "ignored" })).toEqual({
      type: "signed-out",
    });
    for (const bad of [
      null,
      "x",
      42,
      {},
      { type: "org-selected" },
      { type: "org-selected", orgId: "../etc" },
      { type: "other", orgId: A },
    ]) {
      expect(parseCrossTabMessage(bad)).toBeNull();
    }
  });
});

describe("selecting an organisation", () => {
  it("keeps the id in storage, tells the other tabs, and raises the generation", () => {
    const bus = makeBus();
    const storage = fakeStorage();
    const store = createOrgStore({
      client: manualFetch().client,
      storage: storage.storage,
      channel: bus.channel(),
    });
    store.init();
    expect(store.getState()).toMatchObject({ ready: true, selectedOrgId: null, generation: 0 });
    expect(store.select(A)).toBe(true);
    expect(store.getState()).toMatchObject({ selectedOrgId: A, generation: 1 });
    expect(storage.writes).toEqual([A]);
    expect(bus.posted).toEqual([{ type: "org-selected", orgId: A }]);
    // The same organisation again changes nothing.
    expect(store.select(A)).toBe(false);
    expect(store.getState().generation).toBe(1);
    expect(bus.posted).toHaveLength(1);
  });

  it("refuses an id that is not an organisation id (nothing stored, nothing sent)", () => {
    const bus = makeBus();
    const storage = fakeStorage();
    const store = createOrgStore({
      client: manualFetch().client,
      storage: storage.storage,
      channel: bus.channel(),
    });
    store.init();
    expect(store.select("not-an-id")).toBe(false);
    expect(store.select("")).toBe(false);
    expect(store.getState().selectedOrgId).toBeNull();
    expect(storage.writes).toEqual([]);
    expect(bus.posted).toEqual([]);
  });

  it("starts from the id kept in storage, and ignores junk there", () => {
    const good = createOrgStore({
      client: manualFetch().client,
      storage: fakeStorage(A).storage,
      channel: silentChannel,
    });
    good.init();
    expect(good.getState()).toMatchObject({ ready: true, selectedOrgId: A });
    const junk = createOrgStore({
      client: manualFetch().client,
      storage: fakeStorage("<script>").storage,
      channel: silentChannel,
    });
    junk.init();
    expect(junk.getState().selectedOrgId).toBeNull();
  });

  it("tells subscribers when something changes", () => {
    const { store } = makeStore();
    const listener = vi.fn();
    const stop = store.subscribe(listener);
    store.select(A);
    expect(listener).toHaveBeenCalled();
    const calls = listener.mock.calls.length;
    stop();
    store.select(B);
    expect(listener.mock.calls.length).toBe(calls);
  });
});

describe("requests for organisation data", () => {
  it("send X-Organization-Id of the CURRENT organisation, and only that", async () => {
    const fetcher = manualFetch();
    const { store } = makeStore(fetcher.client);
    store.select(A);
    const first = store.request(({ api }) => api.listMembers());
    expect(fetcher.pending[0]?.orgHeader).toBe(A);
    fetcher.pending[0]?.respond(json(membersBody("Ann")));
    await first;
    store.select(B);
    const second = store.request(({ api }) => api.listMembers());
    expect(fetcher.pending[1]?.orgHeader).toBe(B);
    fetcher.pending[1]?.respond(json(membersBody("Bob")));
    await second;
    expect(fetcher.pending.map((p) => p.orgHeader)).toEqual([A, B]);
  });

  it("with no organisation selected a request is a programming error, and nothing is sent", async () => {
    const fetcher = manualFetch();
    const { store } = makeStore(fetcher.client);
    await expect(store.request(({ api }) => api.listMembers())).rejects.toBeInstanceOf(
      NoOrganisationError,
    );
    expect(fetcher.pending).toHaveLength(0);
  });

  it("returns the answer when nothing changed meanwhile", async () => {
    const fetcher = manualFetch();
    const { store } = makeStore(fetcher.client);
    store.select(A);
    const promise = store.request(({ api }) => api.listMembers());
    fetcher.pending[0]?.respond(json(membersBody("Ann")));
    const outcome = await promise;
    expect(outcome).toMatchObject({ stale: false, generation: 1 });
    expect(outcome.stale ? null : outcome.value.members[0]?.name).toBe("Ann");
    expect(store.inFlight()).toBe(0);
  });

  it("an API failure is thrown to the page, with its status and code", async () => {
    const fetcher = manualFetch();
    const { store } = makeStore(fetcher.client);
    store.select(A);
    const promise = store.request(({ api }) => api.listMembers());
    fetcher.pending[0]?.respond(
      json({ error: { code: "forbidden", message: "no", requestId: "r1" } }, 403),
    );
    const error = await promise.catch((e: unknown) => e);
    expect(isApiError(error)).toBe(true);
    expect(error).toMatchObject({ status: 403, code: "forbidden" });
    expect(store.getState().signedOut).toBe(false);
  });
});

describe("switching the organisation", () => {
  it("aborts every request in flight and drops its answer, even from a fetch that ignores the abort", async () => {
    const fetcher = manualFetch({ ignoreAbort: true });
    const { store } = makeStore(fetcher.client);
    store.select(A);
    const members = store.loadOrgData("members", ({ api }) =>
      api.listMembers().then((r) => r.members),
    );
    const invitations = store.request(({ api }) => api.listInvitations());
    expect(store.inFlight()).toBe(2);

    store.select(B);

    // The store aborted both signals at once.
    expect(fetcher.pending.map((p) => p.signal.aborted)).toEqual([true, true]);
    expect(store.inFlight()).toBe(0);

    // The answers of organisation A arrive late. Nothing is returned and nothing is stored.
    fetcher.pending[0]?.respond(json(membersBody("FROM-A")));
    fetcher.pending[1]?.respond(
      json({
        invitations: [],
        nextCursor: null,
      }),
    );
    expect(await members).toEqual({ stale: true });
    expect(await invitations).toEqual({ stale: true });
    expect(store.getOrgData("members")).toBeUndefined();
  });

  it("a slow answer for organisation A that arrives after the switch to B is dropped (fake timers)", async () => {
    vi.useFakeTimers();
    try {
      const fetcher = slowFetch(5000, (org) => json(membersBody(org === A ? "FROM-A" : "FROM-B")));
      const { store } = makeStore(fetcher.client);
      store.select(A);
      const forA = store.loadOrgData("members", ({ api }) =>
        api.listMembers().then((r) => r.members),
      );
      await vi.advanceTimersByTimeAsync(1000);
      store.select(B);
      const forB = store.loadOrgData("members", ({ api }) =>
        api.listMembers().then((r) => r.members),
      );
      await vi.advanceTimersByTimeAsync(10_000); // both answers arrive; A's is the late one
      expect(await forA).toEqual({ stale: true });
      const answerB = await forB;
      expect(answerB.stale).toBe(false);
      expect(store.getOrgData("members")?.map((m) => m.name)).toEqual(["FROM-B"]);
      expect(fetcher.calls.map((c) => c.org)).toEqual([A, B]);
      expect(fetcher.calls[0]?.signal.aborted).toBe(true);
      expect(fetcher.calls[1]?.signal.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("wipes members, invitations, audit entries and a link just created; the person's own data stays", async () => {
    const fetcher = manualFetch();
    const { store } = makeStore(fetcher.client);
    store.select(A);
    const generation = store.getState().generation;
    expect(store.setOrgData("members", [], generation)).toBe(true);
    store.setOrgData("invitations", { items: [], nextCursor: null }, generation);
    store.setOrgData(
      "audit",
      { items: [], nextCursor: null, query: { action: null, entityType: null } },
      generation,
    );
    store.setOrgData("link", shownLink(), generation);
    const me = store.loadUserData("me", ({ client, signal }) => client.me({ signal }));
    fetcher.pending[0]?.respond(json({ id: "u1", name: "N", email: "person@example.test" }));
    await me;

    store.select(B);

    for (const key of ["members", "invitations", "audit", "link"] as const) {
      expect(store.getOrgData(key), key).toBeUndefined();
    }
    expect(store.getUserData("me")?.id).toBe("u1");
  });

  it("refuses to store data for an old generation (a caller that forgot to check the outcome)", () => {
    const { store } = makeStore();
    store.select(A);
    const old = store.getState().generation;
    store.select(B);
    expect(store.setOrgData("members", [], old)).toBe(false);
    expect(store.updateOrgData("members", old, () => [])).toBe(false);
    expect(store.getOrgData("members")).toBeUndefined();
    expect(store.setOrgData("members", [], store.getState().generation)).toBe(true);
  });

  it("a request that finishes after the switch never shows its data under the new organisation", async () => {
    const fetcher = manualFetch({ ignoreAbort: true });
    const { store } = makeStore(fetcher.client);
    store.select(A);
    const forA = store.loadOrgData("members", ({ api }) =>
      api.listMembers().then((r) => r.members),
    );
    store.select(B);
    const forB = store.loadOrgData("members", ({ api }) =>
      api.listMembers().then((r) => r.members),
    );
    // B answers first, then A's late answer arrives.
    fetcher.pending[1]?.respond(json(membersBody("FROM-B")));
    await forB;
    fetcher.pending[0]?.respond(json(membersBody("FROM-A")));
    await forA;
    expect(store.getOrgData("members")?.map((m) => m.name)).toEqual(["FROM-B"]);
  });

  it("a newer request of the same scope aborts the older one", async () => {
    const fetcher = manualFetch();
    const { store } = makeStore(fetcher.client);
    store.select(A);
    const first = store.request(({ api }) => api.listAuditLog(), { scope: "audit" });
    const second = store.request(({ api }) => api.listAuditLog({ action: "member.removed" }), {
      scope: "audit",
    });
    expect(fetcher.pending[0]?.signal.aborted).toBe(true);
    expect(fetcher.pending[1]?.signal.aborted).toBe(false);
    expect(await first).toEqual({ stale: true });
    fetcher.pending[1]?.respond(json({ items: [], nextCursor: null }));
    expect((await second).stale).toBe(false);
  });

  it("the person's own requests survive an organisation switch", async () => {
    const fetcher = manualFetch();
    const { store } = makeStore(fetcher.client);
    store.select(A);
    const mine = store.loadUserData(
      "organizations",
      async ({ client, signal }) => (await client.listOrganizations({ signal })).organizations,
    );
    store.select(B);
    expect(fetcher.pending[0]?.signal.aborted).toBe(false);
    fetcher.pending[0]?.respond(json({ organizations: [{ id: A, name: "Alpha", role: "admin" }] }));
    expect((await mine).stale).toBe(false);
    expect(store.getUserData("organizations")?.[0]?.name).toBe("Alpha");
  });

  it("only the organisation id is ever written to storage or sent to other tabs", () => {
    const bus = makeBus();
    const storage = fakeStorage();
    const store = createOrgStore({
      client: manualFetch().client,
      storage: storage.storage,
      channel: bus.channel(),
    });
    store.init();
    store.select(A);
    store.setOrgData("link", shownLink(), store.getState().generation);
    store.select(B);
    store.leaveOrganisation();
    store.signedOutHere();
    expect(storage.writes.every((w) => w === null || parseOrgId(w) !== null)).toBe(true);
    expect(JSON.stringify(bus.posted)).not.toContain("invite#");
    expect(bus.posted).toEqual([
      { type: "org-selected", orgId: A },
      { type: "org-selected", orgId: B },
      { type: "signed-out" },
    ]);
  });
});

describe("a person who is not a member (404)", () => {
  it("leaveOrganisation drops the selection, wipes the data and shows the picker notice", () => {
    const { store, storage } = makeStore();
    store.select(A);
    const generation = store.getState().generation;
    store.setOrgData("members", [], generation);
    store.leaveOrganisation();
    expect(store.getState()).toMatchObject({
      selectedOrgId: null,
      notice: { kind: "not-member" },
      generation: generation + 1,
    });
    expect(store.getOrgData("members")).toBeUndefined();
    expect(storage.state.value).toBeNull();
    store.dismissNotice();
    expect(store.getState().notice).toBeNull();
  });
});

describe("the session ends", () => {
  it("a 401 clears everything, aborts the rest and signs this tab out", async () => {
    const fetcher = manualFetch();
    const { store, storage } = makeStore(fetcher.client);
    store.select(A);
    const other = store.request(({ api }) => api.listInvitations());
    const failing = store.request(({ api }) => api.listMembers());
    fetcher.pending[1]?.respond(
      json({ error: { code: "unauthenticated", message: "x", requestId: "r" } }, 401),
    );
    expect(await failing).toEqual({ stale: true });
    expect(fetcher.pending[0]?.signal.aborted).toBe(true);
    expect(await other).toEqual({ stale: true });
    expect(store.getState()).toMatchObject({
      signedOut: true,
      selectedOrgId: null,
      notice: { kind: "session-ended" },
    });
    expect(storage.state.value).toBeNull();
    expect(store.inFlight()).toBe(0);
  });

  it("a 401 for the person's own request ends the session too", async () => {
    const fetcher = manualFetch();
    const { store } = makeStore(fetcher.client);
    const mine = store.loadUserData("me", ({ client, signal }) => client.me({ signal }));
    fetcher.pending[0]?.respond(
      json({ error: { code: "unauthenticated", message: "x", requestId: "r" } }, 401),
    );
    expect(await mine).toEqual({ stale: true });
    expect(store.getState().signedOut).toBe(true);
  });

  it("signing out here wipes the person's data and tells the other tabs; beginSession starts clean", () => {
    const bus = makeBus();
    const store = createOrgStore({
      client: manualFetch().client,
      storage: fakeStorage().storage,
      channel: bus.channel(),
    });
    store.init();
    store.select(A);
    store.signedOutHere();
    expect(store.getState()).toMatchObject({ signedOut: true, selectedOrgId: null });
    expect(bus.posted.at(-1)).toEqual({ type: "signed-out" });
    store.beginSession();
    expect(store.getState()).toMatchObject({ signedOut: false, notice: null });
  });
});

describe("two tabs", () => {
  function twoTabs(initial: string | null = null) {
    const bus = makeBus();
    const storage = fakeStorage(initial); // one browser: both tabs share localStorage
    const one = manualFetch({ ignoreAbort: true });
    const two = manualFetch({ ignoreAbort: true });
    const tab1 = createOrgStore({
      client: one.client,
      storage: storage.storage,
      channel: bus.channel(),
    });
    const tab2 = createOrgStore({
      client: two.client,
      storage: storage.storage,
      channel: bus.channel(),
    });
    tab1.init();
    tab2.init();
    return { tab1, tab2, one, two, storage };
  }

  it("a tab that selects another organisation makes the other tab clear its data and follow", async () => {
    const { tab1, tab2, two } = twoTabs(A);
    expect(tab2.getState().selectedOrgId).toBe(A);
    const g = tab2.getState().generation;
    tab2.setOrgData("members", [], g);
    tab2.setOrgData("link", shownLink(), g);
    const inFlight = tab2.loadOrgData("invitations", ({ api }) =>
      api.listInvitations().then((r) => ({ items: r.invitations, nextCursor: r.nextCursor })),
    );

    tab1.select(B);

    // Tab 2: data of A is gone at once, its request is aborted, it follows to B and says why.
    expect(tab2.getState()).toMatchObject({
      selectedOrgId: B,
      generation: g + 1,
      notice: { kind: "switched-elsewhere", orgId: B },
    });
    expect(tab2.getOrgData("members")).toBeUndefined();
    expect(tab2.getOrgData("link")).toBeUndefined();
    expect(two.pending[0]?.signal.aborted).toBe(true);
    two.pending[0]?.respond(json({ invitations: [], nextCursor: null }));
    expect(await inFlight).toEqual({ stale: true });
    expect(tab2.getOrgData("invitations")).toBeUndefined();
  });

  it("a sign-out in one tab signs the other out and clears everything there", () => {
    const { tab1, tab2 } = twoTabs(A);
    tab2.setOrgData("members", [], tab2.getState().generation);
    tab1.signedOutHere();
    expect(tab2.getState()).toMatchObject({
      signedOut: true,
      selectedOrgId: null,
      notice: { kind: "signed-out-elsewhere" },
    });
    expect(tab2.getOrgData("members")).toBeUndefined();
  });

  it("follows every change, in both directions", () => {
    const { tab1, tab2 } = twoTabs(A);
    const start = tab2.getState().generation;
    tab1.select(B);
    tab1.select(A); // back again: tab 2 follows twice
    expect(tab2.getState().selectedOrgId).toBe(A);
    expect(tab2.getState().generation).toBe(start + 2);
    tab2.select(B);
    expect(tab1.getState().selectedOrgId).toBe(B);
  });

  it("a message for the organisation this tab already shows changes nothing", () => {
    let deliver: (m: CrossTabMessage) => void = () => undefined;
    const channel: CrossTabChannel = {
      post: () => undefined,
      subscribe(handler) {
        deliver = handler;
        return () => undefined;
      },
    };
    const store = createOrgStore({
      client: manualFetch().client,
      storage: fakeStorage(A).storage,
      channel,
    });
    store.init();
    const g = store.getState().generation;
    deliver({ type: "org-selected", orgId: A });
    expect(store.getState().generation).toBe(g);
  });

  it("a tab that was hidden and missed the message catches up when it becomes visible", () => {
    const visible: (() => void)[] = [];
    const storage = fakeStorage(A);
    const store = createOrgStore({
      client: manualFetch().client,
      storage: storage.storage,
      channel: silentChannel,
      onVisible: (handler) => {
        visible.push(handler);
        return () => undefined;
      },
    });
    store.init();
    store.setOrgData("members", [], store.getState().generation);
    storage.state.value = B; // another tab wrote it; the message was missed
    for (const handler of visible) handler();
    expect(store.getState()).toMatchObject({
      selectedOrgId: B,
      notice: { kind: "switched-elsewhere", orgId: B },
    });
    expect(store.getOrgData("members")).toBeUndefined();
    // Nothing to catch up on the second time.
    const g = store.getState().generation;
    for (const handler of visible) handler();
    expect(store.getState().generation).toBe(g);
  });
});

describe("storage that does not work", () => {
  it("switching still works in this tab (memory only) and the state says storage is not persistent", () => {
    const storage = fakeStorage(null, false);
    const store = createOrgStore({
      client: manualFetch().client,
      storage: storage.storage,
      channel: silentChannel,
    });
    store.init();
    expect(store.getState().persistent).toBe(false);
    store.select(A);
    store.setOrgData("members", [], store.getState().generation);
    store.select(B);
    expect(store.getState().selectedOrgId).toBe(B);
    expect(store.getOrgData("members")).toBeUndefined();
  });

  it("starting the store again keeps the in-memory selection when storage cannot be read", () => {
    const store = createOrgStore({
      client: manualFetch().client,
      storage: fakeStorage(null, false).storage,
      channel: silentChannel,
    });
    const release = store.init();
    store.select(A);
    release();
    store.init();
    expect(store.getState().selectedOrgId).toBe(A);
  });

  it("starting again after a pause wipes what was loaded if the stored selection changed meanwhile", () => {
    const storage = fakeStorage(A);
    const store = createOrgStore({
      client: manualFetch().client,
      storage: storage.storage,
      channel: silentChannel,
    });
    const release = store.init();
    store.setOrgData("members", [], store.getState().generation);
    release();
    storage.state.value = B;
    store.init();
    expect(store.getState().selectedOrgId).toBe(B);
    expect(store.getOrgData("members")).toBeUndefined();
  });
});

describe("start and stop", () => {
  let store: OrgStore;
  beforeEach(() => {
    store = createOrgStore({
      client: manualFetch().client,
      storage: fakeStorage(A).storage,
      channel: silentChannel,
    });
  });
  afterEach(() => vi.restoreAllMocks());

  it("init twice (React strict mode) is one start; the last release stops listening and aborts requests", () => {
    const subscribe = vi.fn(() => () => undefined);
    const watched = createOrgStore({
      client: manualFetch().client,
      storage: fakeStorage(A).storage,
      channel: { post: () => undefined, subscribe },
    });
    const releaseOne = watched.init();
    const releaseTwo = watched.init();
    expect(subscribe).toHaveBeenCalledTimes(1);
    releaseOne();
    releaseOne(); // a second call of the same release does nothing
    releaseTwo();
    watched.init();
    expect(subscribe).toHaveBeenCalledTimes(2);
  });

  it("the server snapshot is the empty state, whatever the store holds", () => {
    store.init();
    expect(store.getServerState().selectedOrgId).toBeNull();
    expect(store.getServerState().ready).toBe(false);
  });
});
