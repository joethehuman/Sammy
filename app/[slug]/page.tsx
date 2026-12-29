import HouseholdWorkspace, { type WorkspaceQuery } from "../household-workspace";

export { workspaceMetadata as generateMetadata } from "../household-workspace";

export default async function ProfilePage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<WorkspaceQuery>;
}) {
  const { slug } = await params;
  return <HouseholdWorkspace slug={slug} searchParams={searchParams} />;
}
