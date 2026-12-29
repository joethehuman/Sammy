import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { householdActor, uuid } from "../../lib/household";
import { householdUrl } from "../../lib/household-controls";
import { localWorkspacePath } from "../../lib/sign-in-url";
import { SignIn } from "../auth-form";
import { SignInView } from "../sammy";

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<{ profile?: string; next?: string }>;
}) {
  const { profile, next } = await searchParams;
  const destination = localWorkspacePath(
    typeof next === "string" ? next : householdUrl(profile && uuid.test(profile) ? profile : undefined),
  );
  const requestHeaders = await headers();
  if (requestHeaders.has("cookie") && (await householdActor(requestHeaders))) redirect(destination);
  const changed =
    new URL(destination, "http://workspace.invalid").searchParams.get("notice") === "admin-password-changed";
  return (
    <SignInView>
      {changed && (
        <p className="notice" role="status">
          Admin password changed. Sign in with your new password.
        </p>
      )}
      <SignIn destination={destination} />
    </SignInView>
  );
}
