"use server";

import { refresh } from "next/cache";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { sendTurn } from "../../actions";
import { householdActor, uuid } from "../../../lib/household";
import { googleConnectionUrl } from "../../../lib/household-controls";
import {
  decideGoogleAction,
  googleActionProfile,
  googleActionUrl,
  googleContinuationQuestion,
  googleReview,
} from "../../../lib/google-workspace";
import {
  disconnectGoogleAccount,
  GoogleSettingsChanged,
  googleConsentCookie,
  googleConsentCookieOptions,
  saveGoogleServices,
} from "../../../lib/google-account";
import { googleServices } from "../../../lib/google-tools";

function connectionError(error: unknown) {
  return error instanceof GoogleSettingsChanged
    ? "Google settings changed. Reload and check the account and services before trying again."
    : "The connection couldn’t be updated. Try again in a moment.";
}

export async function changeGoogleConnection(revision: string, form: FormData) {
  const actor = await householdActor(await headers());
  if (!actor) redirect("/");
  const profileId = String(form.get("profile") ?? actor.profileId ?? "");
  if (!uuid.test(profileId)) redirect("/");
  const target = actor.role === "owner" ? profileId : undefined;
  const operation = form.get("operation");
  if (operation === "disconnect") {
    const ok = await disconnectGoogleAccount(actor, profileId, revision).catch(connectionError);
    if (typeof ok === "string") return ok;
    if (!ok) return "Couldn’t disconnect this account. Try again in a moment.";
    (await cookies()).set(googleConsentCookie, "", { ...googleConsentCookieOptions(), maxAge: 0 });
    redirect(googleConnectionUrl(target));
  }

  const services = googleServices(form.getAll("service"));
  if (!services.length) return "Select at least one service.";
  const result = await saveGoogleServices(
    actor,
    profileId,
    services,
    revision,
    operation === "reconnect",
  ).catch(connectionError);
  if (typeof result === "string") return result;
  if (!result) return "The connection couldn’t be updated. Try again in a moment.";
  if (result.saved) return refresh();
  (await cookies()).set(googleConsentCookie, result.cookie, googleConsentCookieOptions());
  redirect(result.url);
}

export async function reviewGoogleAction(form: FormData) {
  const actor = await householdActor(await headers());
  if (!actor) redirect("/");
  const profileId = googleActionProfile(actor, form.get("profile"));
  const id = String(form.get("action") ?? "");
  const decision = form.get("decision");
  if (!profileId || !uuid.test(id) || (decision !== "approve" && decision !== "decline"))
    redirect("/account/google");
  let notice = "";
  try {
    await decideGoogleAction(actor, id, decision === "approve", profileId);
  } catch {
    notice = "&notice=action";
  }
  redirect(googleActionUrl(id, profileId) + notice);
}

export async function continueGoogleConversation(form: FormData) {
  const actor = await householdActor(await headers());
  if (!actor) redirect("/");
  const profileId = googleActionProfile(actor, form.get("profile"));
  if (!profileId) redirect("/account/google");
  const id = String(form.get("action") ?? "");
  const action = await googleReview(actor, id, profileId);
  if (action?.status !== "complete" || !action.available) redirect(googleConnectionUrl(profileId));
  const turn = new FormData();
  turn.set("profile", profileId);
  turn.set("conversation", action.conversation_id);
  turn.set("turn", String(form.get("turn") ?? ""));
  turn.set("question", googleContinuationQuestion(action.id));
  redirect(await sendTurn(turn));
}
