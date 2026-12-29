import { memberRoute, type MemberPageProps } from "../../../../member-route";
import { ChatContent } from "../../../../member-chat";

export default async function Page(props: MemberPageProps) {
  const route = await memberRoute(props, "chat");
  return <ChatContent {...route} noticeCode={route.query.notice} explore={route.query.explore} />;
}
