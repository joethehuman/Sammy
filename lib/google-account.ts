import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { transaction } from "./db";
import { setProfileScope } from "./db-scope";
import { equalGoogleStrings, openGoogleValue, sealGoogleValue } from "./google-crypto";
import { objectValue } from "./google-gateway";
import { googleCallbackPath, googleWorkspaceConfigured, oauthConfig } from "./google-config";
import { googleContinuationPrefix } from "./google-approval-card";
import { googleScopesFor, googleServices, type GoogleProduct } from "./google-tools";
import { lockProfile, profileMemberId, uuid, type HouseholdActor } from "./household";

export { googleWorkspaceConfigured };
export const googleConsentCookie = "sammy_google_consent";
const consentDuration = 10 * 60;

export function googleConsentCookieOptions() {
  return {
    httpOnly: true,
    secure: oauthConfig()?.callback.protocol === "https:",
    sameSite: "lax" as const,
    maxAge: consentDuration,
    path: googleCallbackPath,
  };
}

export function validGoogleTarget(actor: HouseholdActor, profileId: string) {
  return uuid.test(profileId) && (actor.role === "owner" || actor.profileId === profileId);
}

async function connectionProfile(client: PoolClient, actor: HouseholdActor, profileId: string) {
  const {
    rows: [profile],
  } = await client.query<{
    id: string;
    profile_slug: string | null;
    name: string;
    memberId: string | null;
    allow_google: boolean;
    access_epoch: number;
    google_consent_id: string | null;
  }>(
    `SELECT p.id,p.profile_slug,p.name,p.allow_google,p.access_epoch,p.google_consent_id,m.user_id AS "memberId" FROM profiles p
     LEFT JOIN memberships m ON m.profile_id=p.id AND m.role='member'
     WHERE p.id=$1 AND p.household_id=$2 FOR SHARE OF p`,
    [profileId, actor.householdId],
  );
  return profile;
}

export type GoogleAccount = {
  connection_id: string;
  subject: string;
  email: string;
  scopes: string[];
  services: GoogleProduct[];
  needs_reauth: boolean;
};

// Settings can show and disconnect an inactive account. All operational code
// goes through googleAccount, including the worker and the gateway callback.
async function storedAccount(client: PoolClient, profileId: string, memberId: string) {
  const {
    rows: [account],
  } = await client.query<GoogleAccount & { allow_google: boolean }>(
    `SELECT a.connection_id,a.subject,a.email,a.scopes,a.services,p.allow_google,
       a.needs_reauth OR a.refresh_credential='' AS needs_reauth
     FROM google_workspace_accounts a JOIN profiles p ON p.id=a.profile_id
     WHERE a.profile_id=$1 AND a.member_id=$2`,
    [profileId, memberId],
  );
  return account;
}

export async function googleAccount(client: PoolClient, profileId: string, memberId: string) {
  if (!googleWorkspaceConfigured()) return;
  const account = await storedAccount(client, profileId, memberId);
  if (!account?.allow_google) return;
  const services = googleServices(account.services).filter((service) =>
    googleScopesFor([service]).every((scope) => account.scopes.includes(scope)),
  );
  return { ...account, services };
}

// The browser needs only a version of the settings it saw. Bind it to the
// signed-in actor as well as the profile so a login change invalidates a form.
// Rotating a refresh token alone does not change the member's choices.
function settingsRevision(
  actor: HouseholdActor,
  profile: NonNullable<Awaited<ReturnType<typeof connectionProfile>>>,
  account: GoogleAccount | undefined,
) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        actor.userId,
        profile.id,
        profile.memberId,
        profile.access_epoch,
        profile.google_consent_id,
        account?.connection_id,
        account?.services,
        account?.needs_reauth,
      ]),
    )
    .digest("base64url");
}

export class GoogleSettingsChanged extends Error {}

async function lockSettings(
  client: PoolClient,
  actor: HouseholdActor,
  profileId: string,
  expectedRevision: string,
) {
  await lockProfile(client, actor.userId, profileId);
  const profile = await connectionProfile(client, actor, profileId);
  if (!profile?.memberId) return;
  const account = await storedAccount(client, profileId, profile.memberId);
  if (settingsRevision(actor, profile, account) !== expectedRevision) throw new GoogleSettingsChanged();
  return { profile, memberId: profile.memberId, account };
}

export async function googleSettings(actor: HouseholdActor, profileId: string) {
  if (!validGoogleTarget(actor, profileId)) return;
  return transaction(async (client) => {
    await setProfileScope(client, profileId, actor.userId);
    const profile = await connectionProfile(client, actor, profileId);
    if (!profile) return;
    const account = profile.memberId ? await storedAccount(client, profileId, profile.memberId) : undefined;
    return {
      revision: settingsRevision(actor, profile, account),
      profile: { id: profile.id, profile_slug: profile.profile_slug, name: profile.name },
      allowed: profile.allow_google,
      hasMember: Boolean(profile.memberId),
      account: account && {
        email: account.email,
        services: account.services,
        needs_reauth: account.needs_reauth,
      },
    };
  });
}

type Consent = {
  id: string;
  state: string;
  verifier: string;
  expires: number;
  userId: string;
  profileId: string;
  memberId: string;
  services: GoogleProduct[];
  currentConnection?: string;
  previousServices?: GoogleProduct[];
  accessEpoch: number;
};
const consentContext = "google-oauth-consent";

// Rotate under the profile lock even when returning to the same service
// selection or to no account. Only an active flow has a matching sealed cookie.
async function rotateConsent(client: PoolClient, profileId: string, id: string = randomUUID()) {
  const result = await client.query("UPDATE profiles SET google_consent_id=$2 WHERE id=$1", [profileId, id]);
  if (!result.rowCount) throw new Error("Google authorization could not be updated.");
}

// Serialize with liveTurn, the review worker and the gateway. A cached answer
// can combine multiple products, so discard in-progress private contexts on
// any reduction. Unrelated work, completed replies and other profiles stay.
async function retireGoogleWork(
  client: PoolClient,
  profileId: string,
  memberId: string,
  removed: GoogleProduct[] | null,
) {
  const args = [profileId, memberId, removed];
  await client.query(
    `UPDATE turns t SET status='cancelled',reply_preview=NULL
    WHERE t.profile_id=$1 AND t.status IN ('pending','running') AND (
      t.private_google OR EXISTS (SELECT FROM browser_turn_jobs j WHERE j.profile_id=t.profile_id
        AND j.turn_id=t.id AND 'google'=ANY(j.cached_access))
      OR EXISTS (SELECT FROM google_workspace_actions a
        WHERE a.profile_id=t.profile_id AND a.member_id=$2 AND ($3::text[] IS NULL OR a.product=ANY($3))
          AND (a.turn_id=t.id OR a.id=t.id OR t.question=$4||a.id::text||'.'))
    )`,
    [...args, googleContinuationPrefix],
  );
  // A completed chat is separate from the raw, short-lived provider result.
  // Re-enabling a service must not make an old result or queued write usable.
  await client.query(
    `UPDATE google_workspace_actions SET arguments=NULL,result=NULL,
      status=CASE WHEN status='pending' THEN 'declined'
        WHEN status='running' THEN CASE WHEN dispatched_at IS NULL THEN 'failed' ELSE 'unknown' END
        ELSE status END
    WHERE profile_id=$1 AND member_id=$2 AND ($3::text[] IS NULL OR product=ANY($3))
      AND (status IN ('pending','running') OR result IS NOT NULL)`,
    args,
  );
}

export async function saveGoogleServices(
  actor: HouseholdActor,
  profileId: string,
  services: GoogleProduct[],
  expectedRevision: string,
  reconnect = false,
) {
  const config = oauthConfig();
  if (
    !config ||
    !googleWorkspaceConfigured() ||
    !validGoogleTarget(actor, profileId) ||
    !services.length ||
    googleServices(services).length !== services.length
  )
    return;
  return transaction(async (client) => {
    const current = await lockSettings(client, actor, profileId, expectedRevision);
    if (!current?.profile.allow_google) return;
    const { profile, memberId, account } = current;
    const scopes = googleScopesFor(services);
    if (
      !reconnect &&
      account &&
      !account.needs_reauth &&
      scopes.every((scope) => account.scopes.includes(scope))
    ) {
      await rotateConsent(client, profileId);
      const removed = account.services.filter((service) => !services.includes(service));
      if (removed.length) await retireGoogleWork(client, profileId, memberId, removed);
      await client.query(
        "UPDATE google_workspace_accounts SET services=$3 WHERE profile_id=$1 AND member_id=$2",
        [profileId, memberId, services],
      );
      return { saved: true } as const;
    }
    const state = randomBytes(32).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    const consent: Consent = {
      id: randomUUID(),
      state,
      verifier,
      expires: Date.now() + consentDuration * 1000,
      userId: actor.userId,
      profileId,
      memberId,
      services,
      currentConnection: account?.connection_id,
      previousServices: account && googleServices(account.services),
      accessEpoch: profile.access_epoch,
    };
    await rotateConsent(client, profileId, consent.id);
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.search = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: config.callback.href,
      scope: ["openid", "email", ...scopes].join(" "),
      response_type: "code",
      access_type: "offline",
      include_granted_scopes: "true",
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      prompt: account ? "consent" : "consent select_account",
      ...(account ? { login_hint: account.email } : {}),
    }).toString();
    return {
      saved: false,
      url: url.href,
      cookie: sealGoogleValue(JSON.stringify(consent), consentContext),
    } as const;
  });
}

export function readGoogleConsent(value: string, state: string) {
  try {
    const flow = JSON.parse(openGoogleValue(value, consentContext)) as Consent;
    if (
      flow.expires > Date.now() &&
      uuid.test(flow.id) &&
      Number.isInteger(flow.accessEpoch) &&
      equalGoogleStrings(flow.state, state) &&
      uuid.test(flow.profileId) &&
      googleServices(flow.services).length === flow.services.length &&
      flow.services.length
    )
      return flow;
  } catch {
    /* Invalid, tampered or expired OAuth state. */
  }
}

function refreshContext(profileId: string, memberId: string, connectionId: string) {
  return JSON.stringify(["google-refresh", profileId, memberId, connectionId]);
}

async function googleTokenRequest(
  config: NonNullable<ReturnType<typeof oauthConfig>>,
  params: Record<string, string>,
) {
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    body: new URLSearchParams({ client_id: config.clientId, client_secret: config.clientSecret, ...params }),
  });
  const token = objectValue(await response.json());
  return { ok: response.ok, token };
}

// A sealed consent cookie is evidence of an earlier request. Re-check it
// before exchanging the code, after each network wait and under the final lock.
async function currentConsent(client: PoolClient, actor: HouseholdActor, flow: Consent, lock = false) {
  if (flow.expires <= Date.now() || !googleWorkspaceConfigured()) return;
  if (lock) await lockProfile(client, actor.userId, flow.profileId);
  else await setProfileScope(client, flow.profileId, actor.userId);
  const profile = await connectionProfile(client, actor, flow.profileId);
  if (
    !profile?.allow_google ||
    profile.memberId !== flow.memberId ||
    profile.access_epoch !== flow.accessEpoch ||
    profile.google_consent_id !== flow.id
  )
    return;
  const account = await storedAccount(client, flow.profileId, flow.memberId);
  if (account?.connection_id !== flow.currentConnection) return;
  // A delayed reconnect must not undo a newer change to enabled products.
  if (account && googleServices(account.services).join() !== flow.previousServices?.join()) return;
  return { account };
}

export async function completeGoogleConsent(actor: HouseholdActor, flow: Consent, code: string) {
  const config = oauthConfig();
  if (
    !config ||
    actor.userId !== flow.userId ||
    !validGoogleTarget(actor, flow.profileId) ||
    !(await transaction((client) => currentConsent(client, actor, flow)))
  )
    return false;
  const { ok, token } = await googleTokenRequest(config, {
    grant_type: "authorization_code",
    code,
    redirect_uri: config.callback.href,
    code_verifier: flow.verifier,
  });
  if (
    !ok ||
    typeof token?.access_token !== "string" ||
    typeof token.refresh_token !== "string" ||
    typeof token.scope !== "string"
  )
    return false;
  const scopes = token.scope.split(/\s+/);
  if (
    !googleScopesFor(flow.services).every((scope) => scopes.includes(scope)) ||
    !(await transaction((client) => currentConsent(client, actor, flow)))
  )
    return false;
  const response = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { Authorization: "Bearer " + token.access_token },
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  const identity = response.ok ? objectValue(await response.json()) : undefined;
  const { sub, email, email_verified } = identity ?? {};
  if (typeof sub !== "string" || !sub || typeof email !== "string" || !email || email_verified !== true)
    return false;
  const refresh = token.refresh_token;
  return transaction(async (client) => {
    const { profileId, memberId } = flow;
    const current = await currentConsent(client, actor, flow, true);
    if (!current || (current.account && current.account.subject !== sub)) return false;
    await rotateConsent(client, profileId);
    if (current.account) await retireGoogleWork(client, profileId, memberId, null);
    const id = randomUUID();
    const sealed = sealGoogleValue(refresh, refreshContext(profileId, memberId, id));
    await client.query(
      `INSERT INTO google_workspace_accounts
      (profile_id,member_id,connection_id,subject,email,refresh_credential,scopes,services)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8)
      ON CONFLICT(profile_id) DO UPDATE SET member_id=EXCLUDED.member_id,connection_id=EXCLUDED.connection_id,
        subject=EXCLUDED.subject,email=EXCLUDED.email,refresh_credential=EXCLUDED.refresh_credential,
        scopes=EXCLUDED.scopes,services=EXCLUDED.services,needs_reauth=false`,
      [profileId, memberId, id, sub, email, sealed, scopes, flow.services],
    );
    return true;
  });
}

export async function disconnectGoogleAccount(
  actor: HouseholdActor,
  profileId: string,
  expectedRevision: string,
) {
  if (!validGoogleTarget(actor, profileId)) return false;
  return transaction(async (client) => {
    const current = await lockSettings(client, actor, profileId, expectedRevision);
    if (!current) return false;
    const { memberId } = current;
    await rotateConsent(client, profileId);
    await retireGoogleWork(client, profileId, memberId, null);
    await client.query("DELETE FROM google_workspace_accounts WHERE profile_id=$1 AND member_id=$2", [
      profileId,
      memberId,
    ]);
    await client.query("DELETE FROM google_workspace_actions WHERE profile_id=$1 AND member_id=$2", [
      profileId,
      memberId,
    ]);
    // Deleting locally preserves independent connections when two profiles use the same Google account.
    return true;
  });
}

export async function refreshGoogleAccess(
  profileId: string,
  userId: string,
  memberId: string,
  connectionId: string,
  product: GoogleProduct,
) {
  const config = oauthConfig();
  if (!config || !googleWorkspaceConfigured()) return;
  async function credential(client: PoolClient) {
    await setProfileScope(client, profileId, userId);
    if ((await profileMemberId(client, profileId, true)) !== memberId) return;
    const {
      rows: [row],
    } = await client.query<{ refresh_credential: string }>(
      `SELECT a.refresh_credential FROM google_workspace_accounts a JOIN profiles p ON p.id=a.profile_id
       WHERE a.profile_id=$1 AND a.member_id=$2 AND a.connection_id=$3
         AND p.allow_google AND NOT a.needs_reauth AND $4=ANY(a.services)`,
      [profileId, memberId, connectionId, product],
    );
    return row?.refresh_credential;
  }
  const before = await transaction(credential);
  if (!before) return;
  const context = refreshContext(profileId, memberId, connectionId);
  // Do not hold a profile lock across Google's response. Revocation must be
  // able to clear the credential while a refresh is in flight.
  const { ok, token } = await googleTokenRequest(config, {
    grant_type: "refresh_token",
    refresh_token: openGoogleValue(before, context),
  });
  return transaction(async (client) => {
    if (!googleWorkspaceConfigured() || (await credential(client)) !== before) return;
    if (!ok) {
      if (token?.error === "invalid_grant")
        await client.query(
          "UPDATE google_workspace_accounts SET needs_reauth=true,refresh_credential='' WHERE profile_id=$1 AND member_id=$2 AND connection_id=$3",
          [profileId, memberId, connectionId],
        );
      return;
    }
    if (typeof token?.refresh_token === "string")
      await client.query(
        "UPDATE google_workspace_accounts SET refresh_credential=$4 WHERE profile_id=$1 AND member_id=$2 AND connection_id=$3",
        [profileId, memberId, connectionId, sealGoogleValue(token.refresh_token, context)],
      );
    return typeof token?.access_token === "string" ? token.access_token : undefined;
  });
}
