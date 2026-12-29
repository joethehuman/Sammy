import Link from "next/link";
import { householdUrl } from "../lib/household-controls";
import { workspaceNotice } from "../lib/workspace-notices";
import type { MemberProps, MemberView } from "./member-route";

export function MemberHeading({
  profile,
  view,
  noticeCode,
}: Pick<MemberProps, "profile"> & {
  view: Exclude<MemberView, "chat">;
  noticeCode?: string;
}) {
  const notice = workspaceNotice(noticeCode);
  const titles = {
    saved: "Saved",
    explore: "Explore with Sammy",
    settings: "Settings",
    archive: "Archived threads",
  };
  return (
    <>
      <div className="page-heading">
        {view === "archive" && (
          <Link className="text-link small" href={householdUrl(profile, "settings") + "#threads"}>
            Back to Settings
          </Link>
        )}
        <h1>{titles[view]}</h1>
      </div>
      {notice && (
        <p className="notice" role="status">
          {notice}
        </p>
      )}
    </>
  );
}
