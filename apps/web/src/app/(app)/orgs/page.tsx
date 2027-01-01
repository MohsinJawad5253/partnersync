// `/orgs`: the organisation picker (P1-12 part 2). The page is a thin server wrapper (it sets the document title); the
// view is in src/views/orgs-view.tsx.
import type { Metadata } from "next";
import { OrgsView } from "../../../views/orgs-view";

export const metadata: Metadata = { title: "Your organisations" };

export default function OrganizationsPage() {
  return <OrgsView />;
}
