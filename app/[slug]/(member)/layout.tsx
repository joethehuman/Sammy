import { MemberLayout } from "../../member-shell";
import { workspaceMetadata } from "../../workspace-context";

export default MemberLayout;

// Next validates metadata functions against the complete layout signature,
// including the parallel Saved library slot, even when only params are read.
export function generateMetadata({ params }: Parameters<typeof MemberLayout>[0]) {
  return workspaceMetadata({ params, searchParams: Promise.resolve({}) });
}
