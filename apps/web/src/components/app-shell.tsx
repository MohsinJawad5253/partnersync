"use client";
// The frame of every signed-in page (P1-12 part 2): the organisation switcher (a labelled region), the navigation, sign-out,
// notices about changes made elsewhere, and the page itself. It owns the life of the organisation store (reads the
// selected id from localStorage, listens to the other tabs) and the two loads every page needs: the person's
// organisations and the selected organisation with the person's role in it.
//
// The page area is keyed by the SWITCH GENERATION: when the organisation changes (here, or in another tab) or the session
// ends, the whole page remounts, so no component state, form text, open dialog, list or link of the previous organisation
// can survive (the store has already wiped its data and aborted its requests; see lib/org-store.ts).
//
// The navigation lists only the pages the role may use. That is a courtesy: the API decides every request.
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  createContext,
  Fragment,
  useContext,
  useEffect,
  useId,
  useState,
  type ReactNode,
} from "react";
import type { OrganizationResponse, OrganizationsResponse } from "@partnersync/contracts";
import { roleLabel } from "../lib/labels";
import { ORG_PATHS, visiblePages } from "../lib/permissions-ui";
import {
  fetchOrganization,
  fetchOrganizations,
  getOrgStore,
  useOrgResource,
  useOrgState,
  useUserResource,
  type Resource,
} from "../lib/use-org";
import { useAnnounce } from "./live-region";
import { SignOutButton } from "./sign-out-button";
import { Notice } from "./ui";

export interface AppContextValue {
  /** The origin the browser uses for this app (`WEB_ORIGIN`), for the links an Admin hands out. */
  webOrigin: string;
  /** The selected organisation and the person's role in it, as the API said (not guessed). */
  organization: Resource<OrganizationResponse>;
  /** The person's organisations. */
  organizations: Resource<OrganizationsResponse["organizations"]>;
}

const AppContext = createContext<AppContextValue | null>(null);

export function useAppContext(): AppContextValue {
  const value = useContext(AppContext);
  if (value === null) throw new Error("useAppContext is used outside the app shell");
  return value;
}

/**
 * A page that was refused (403) may be showing an out-of-date role: ask the API for the role again, so the navigation and
 * the buttons follow what the API says now.
 */
export function useRefreshRoleOnRefusal(failureKind: string | undefined): void {
  const { organization } = useAppContext();
  const { reload } = organization;
  useEffect(() => {
    if (failureKind === "forbidden") reload();
  }, [failureKind, reload]);
}

export function AppShell({ webOrigin, children }: { webOrigin: string; children: ReactNode }) {
  const store = getOrgStore();
  const router = useRouter();
  const pathname = usePathname();
  const state = useOrgState();
  const live = state.ready && !state.signedOut;

  useEffect(() => {
    const dispose = store.init();
    store.beginSession();
    return dispose;
  }, [store]);

  // The session ended here, in another tab, or by a 401: go to the sign-in page. Read the store (not the render's copy of
  // the state): on a fresh mount the effect above has just cleared an old sign-out flag.
  useEffect(() => {
    if (store.getState().signedOut) router.replace("/sign-in");
  }, [store, router, state.signedOut]);

  // A page that needs an organisation, and none is selected: the picker.
  const needsOrg = pathname !== null && ORG_PATHS.includes(pathname);
  useEffect(() => {
    if (live && needsOrg && state.selectedOrgId === null) router.replace("/orgs");
  }, [live, needsOrg, state.selectedOrgId, router]);

  const organizations = useUserResource("organizations", fetchOrganizations, {
    enabled: live,
    requireFresh: true,
  });
  const organization = useOrgResource("organization", fetchOrganization, {
    enabled: live && state.selectedOrgId !== null,
  });

  const role = organization.data?.role;
  const showPage = live && (!needsOrg || state.selectedOrgId !== null);
  const value: AppContextValue = { webOrigin, organization, organizations };

  return (
    <AppContext.Provider value={value}>
      <div className="app-shell">
        <div className="app-bar">
          <Switcher key={state.selectedOrgId ?? "none"} />
          {state.selectedOrgId !== null ? (
            <nav aria-label="Pages of this organisation" className="app-nav">
              <ul className="nav-list">
                {visiblePages(role).map((page) => (
                  <li key={page.id}>
                    <Link
                      href={page.href}
                      className="nav-link"
                      aria-current={pathname === page.href ? "page" : undefined}
                    >
                      {page.label}
                    </Link>
                  </li>
                ))}
              </ul>
            </nav>
          ) : null}
          <div className="app-bar-end">
            <Link
              href="/orgs"
              className="nav-link"
              aria-current={pathname === "/orgs" ? "page" : undefined}
            >
              All organisations
            </Link>
            <SignOutButton onSignedOut={store.signedOutHere} />
          </div>
        </div>
        <ShellNotice />
        {live && organization.phase === "failed" && organization.failure !== null ? (
          <Notice kind="error" message={organization.failure.message} focusOnAppear={false}>
            <button type="button" className="button" onClick={organization.reload}>
              Try again
            </button>
          </Notice>
        ) : null}
        <Fragment key={state.generation}>
          {showPage ? (
            children
          ) : (
            <p role="status" className="muted">
              Loading…
            </p>
          )}
        </Fragment>
      </div>
    </AppContext.Provider>
  );
}

/** The organisation switcher: a labelled region with a native select and an explicit "Switch" button. */
function Switcher() {
  const store = getOrgStore();
  const router = useRouter();
  const pathname = usePathname();
  const announce = useAnnounce();
  const state = useOrgState();
  const { organizations, organization } = useAppContext();
  const selectId = useId();
  const [choice, setChoice] = useState(state.selectedOrgId ?? "");
  const list = organizations.data ?? [];

  function switchNow() {
    if (choice === "" || choice === state.selectedOrgId) return;
    const target = list.find((item) => item.id === choice);
    if (!store.select(choice)) return;
    announce(
      `Switched to ${target?.name ?? "the other organisation"}. Everything from the previous organisation was cleared.`,
    );
    if (pathname === "/orgs") router.push("/overview");
  }

  const currentName =
    organization.data?.organization.name ??
    list.find((item) => item.id === state.selectedOrgId)?.name;

  return (
    <section aria-label="Organisation switcher" className="switcher">
      <p className="switcher-current">
        {state.selectedOrgId !== null ? (
          <>
            Organisation: <strong>{currentName ?? "…"}</strong>
            {organization.data !== undefined ? (
              <span className="muted"> ({roleLabel(organization.data.role)})</span>
            ) : null}
          </>
        ) : (
          "No organisation chosen"
        )}
      </p>
      {list.length > 1 || (list.length === 1 && list[0]?.id !== state.selectedOrgId) ? (
        <div className="switcher-controls">
          <label htmlFor={selectId} className="switcher-label">
            Switch to
          </label>
          <select
            id={selectId}
            className="select"
            value={choice}
            onChange={(event) => setChoice(event.target.value)}
          >
            {state.selectedOrgId === null ? <option value="">Choose an organisation</option> : null}
            {list.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name} ({roleLabel(item.role)})
              </option>
            ))}
          </select>
          <button
            type="button"
            className="button"
            aria-disabled={choice === "" || choice === state.selectedOrgId}
            onClick={switchNow}
          >
            Switch organisation
          </button>
        </div>
      ) : null}
    </section>
  );
}

/** What changed elsewhere: another tab selected an organisation, or this person is not a member of the one selected. */
function ShellNotice() {
  const store = getOrgStore();
  const state = useOrgState();
  const { organizations } = useAppContext();
  const notice = state.notice;
  let message: string | null = null;
  if (notice?.kind === "switched-elsewhere") {
    const name = organizations.data?.find((item) => item.id === notice.orgId)?.name;
    message = `The organisation was changed in another tab. You are now viewing ${name ?? "the other organisation"}. Nothing from the previous one is shown.`;
  } else if (notice?.kind === "not-member") {
    message =
      "You are not a member of that organisation, or it no longer exists. Choose one of your organisations.";
  }
  return (
    <Notice kind="info" message={message} focusOnAppear={false}>
      <button type="button" className="link-button" onClick={store.dismissNotice}>
        Dismiss this message
      </button>
    </Notice>
  );
}
