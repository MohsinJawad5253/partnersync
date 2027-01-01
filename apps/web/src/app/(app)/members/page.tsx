import type { Metadata } from "next";
import { MembersView } from "../../../views/members-view";

export const metadata: Metadata = { title: "Members" };

export default function MembersPage() {
  return <MembersView />;
}
