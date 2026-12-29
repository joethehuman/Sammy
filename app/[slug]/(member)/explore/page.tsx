import { memberRoute, type MemberPageProps } from "../../../member-route";
import { ToolsPanel } from "../../../member-explore";
import { MemberHeading } from "../../../member-heading";

export default async function Page(props: MemberPageProps) {
  const route = await memberRoute(props, "explore");
  const heading = <MemberHeading profile={route.profile} view="explore" noticeCode={route.query.notice} />;
  return (
    <>
      {heading}
      <ToolsPanel profile={route.profile} />
    </>
  );
}
