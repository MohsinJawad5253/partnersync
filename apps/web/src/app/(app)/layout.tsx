// The layout of every signed-in page (P1-12 part 2). A server component only so that it can read the configured web origin
// (`WEB_ORIGIN`, the origin the browser uses) and hand it to the client: the links an Admin creates are built from it,
// never from the address bar or a request header. Everything else is in the client component `AppShell`.
import type { ReactNode } from "react";
import { AppShell } from "../../components/app-shell";
import { getWebConfig } from "../../server/env";

export default function AppLayout({ children }: { children: ReactNode }) {
  return <AppShell webOrigin={getWebConfig().webOrigin}>{children}</AppShell>;
}
