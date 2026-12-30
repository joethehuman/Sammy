import { notFound, redirect } from "next/navigation";
import { signInUrl } from "../../../../lib/sign-in-url";
import { householdAdminUrl, householdSections } from "../../../../lib/household-admin-url";
import { workspaceNotice } from "../../../../lib/workspace-notices";
import { HouseholdAdmin } from "../../../household-admin";
import { adminActor } from "../owner";

export default async function AdminSection({
  params,
  searchParams,
}: {
  params: Promise<{ section?: string[] }>;
  searchParams: Promise<{ ruleProfile?: string; notice?: string }>;
}) {
  const [actor, { section }, query] = await Promise.all([adminActor(), params, searchParams]);
  if (section?.length === 1 && (section[0] === "sammy" || section[0] === "connections"))
    redirect(householdAdminUrl(section[0], query.ruleProfile, query.notice));
  const page = householdSections.find((item) => item === (section?.[0] ?? "overview"));
  if (!page || (section?.length ?? 0) > 1) notFound();
  if (!actor) redirect(signInUrl(householdAdminUrl(page, query.ruleProfile, query.notice)));
  if (actor.role !== "owner") redirect("/");
  const notice = workspaceNotice(query.notice);
  const billing = page === "settings" && query.notice?.startsWith("billing-");
  return (
    <>
      {notice && !billing && (
        <p className="notice" role="status">
          {notice}
        </p>
      )}
      <HouseholdAdmin
        actor={actor}
        section={page}
        ruleProfile={query.ruleProfile}
        notice={billing ? notice : undefined}
      />
    </>
  );
}
