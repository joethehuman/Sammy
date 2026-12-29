import { memberRoute, type MemberPageProps } from "../../../member-route";
import { SettingsPanel } from "../../../household-panels";
import { googleConnectionUrl } from "../../../../lib/household-controls";

export default async function Page(props: MemberPageProps) {
  const route = await memberRoute(props, "settings");
  return (
    <SettingsPanel
      {...route}
      noticeCode={route.query.notice}
      googleUrl={
        route.profile.allow_google || route.profile.google_linked
          ? googleConnectionUrl(route.admin ? route.profile.id : undefined)
          : undefined
      }
    />
  );
}
