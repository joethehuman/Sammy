import HouseholdWorkspace, { type WorkspaceQuery } from "./household-workspace";

export { workspaceMetadata as generateMetadata } from "./household-workspace";

export default function Home({ searchParams }: { searchParams: Promise<WorkspaceQuery> }) {
  return <HouseholdWorkspace searchParams={searchParams} />;
}
