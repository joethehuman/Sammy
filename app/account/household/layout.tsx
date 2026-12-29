import type { ReactNode } from "react";
import { HouseholdLayout } from "../../household-admin";
import { adminActor } from "./owner";

export default async function OwnerLayout({ children }: { children: ReactNode }) {
  const actor = await adminActor();
  if (actor?.role !== "owner") return children;
  return <HouseholdLayout>{children}</HouseholdLayout>;
}
