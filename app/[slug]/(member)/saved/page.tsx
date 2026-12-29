import { memberRoute, type MemberPageProps } from "../../../member-route";

export default async function Page(props: MemberPageProps) {
  await memberRoute(props, "saved");
  return null;
}
