import { cache } from "react";
import { headers } from "next/headers";
import { householdActor } from "../../../lib/household";

export const adminActor = cache(async () => householdActor(await headers()));
