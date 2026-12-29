import { memberRoute, type MemberPageProps } from "../../../../member-route";
import { SavedPanel } from "../../../../member-saved";
import { savedFilter } from "../../../../../lib/saved-filters";
import { MemberHeading } from "../../../../member-heading";

export default async function Page(props: MemberPageProps) {
  const route = await memberRoute(props, "saved");
  const heading = <MemberHeading profile={route.profile} view="saved" noticeCode={route.query.notice} />;
  return <SavedPanel {...route} kind={savedFilter(route.query.kind)} heading={heading} />;
}
