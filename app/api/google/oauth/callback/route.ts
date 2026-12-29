import { NextRequest, NextResponse } from "next/server";
import {
  completeGoogleConsent,
  googleConsentCookie,
  googleConsentCookieOptions,
  readGoogleConsent,
} from "../../../../../lib/google-account";
import { householdActor } from "../../../../../lib/household";
import { oauthConfig } from "../../../../../lib/google-config";

export async function GET(request: NextRequest) {
  const config = oauthConfig();
  if (!config)
    return new NextResponse(null, {
      status: 404,
      headers: {
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      },
    });
  const state = request.nextUrl.searchParams.get("state");
  const cookie = request.cookies.get(googleConsentCookie)?.value;
  const flow = state && cookie ? readGoogleConsent(cookie, state) : undefined;
  const code = request.nextUrl.searchParams.get("code");
  const actor = flow ? await householdActor(request.headers) : null;
  let connected = false;
  if (flow && actor && code && code.length <= 2048) {
    try {
      connected = await completeGoogleConsent(actor, flow, code);
    } catch {
      /* Avoid exposing or logging OAuth errors and codes. */
    }
  }
  // Return only to the validated public origin, even behind a TLS proxy.
  const destination = new URL("/account/google", config.callback.origin);
  if (actor?.role === "owner" && flow?.userId === actor.userId)
    destination.searchParams.set("profile", flow.profileId);
  destination.searchParams.set("notice", connected ? "connected" : "consent");
  const response = NextResponse.redirect(destination, 303);
  if (flow) response.cookies.set(googleConsentCookie, "", { ...googleConsentCookieOptions(), maxAge: 0 });
  response.headers.set("Cache-Control", "no-store");
  response.headers.set("Referrer-Policy", "no-referrer");
  return response;
}
