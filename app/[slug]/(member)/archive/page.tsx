import { memberRoute, type MemberPageProps } from "../../../member-route";
import { ArchiveContent } from "../../../member-archive";
import { MemberHeading } from "../../../member-heading";

export default async function Page(props: MemberPageProps) {
  const route = await memberRoute(props, "archive");
  const heading = <MemberHeading profile={route.profile} view="archive" noticeCode={route.query.notice} />;
  return (
    <>
      {heading}
      <ArchiveContent {...route} />
    </>
  );
}
