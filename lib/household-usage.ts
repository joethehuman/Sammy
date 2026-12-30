import { modelActivityKey } from "./household-models";
import { scopedDb, setProfileScope } from "./db-scope";
import { transaction } from "./db";
import { savedCountSql } from "./family-content";
import type { HouseholdActor } from "./household";
import { billingProviders, deploymentBilling, type BillingProvider } from "./household-billing";

export type ActivityDay = {
  day: string;
  messages: number;
  web: number;
  voiceTurns: number;
  replies: number;
  failed: number;
  images: number;
  liveSeconds: number;
  unconfirmedCalls: number;
  metered: number;
  priced: number;
  spend: number | null;
};
export type ProfileUsage = {
  id: string;
  name: string;
  days: ActivityDay[];
  saved: number;
  conversations: number;
  paired: boolean;
};
type BillingRow = {
  provider: BillingProvider;
  daily: Record<string, number> | null;
  last_success: Date | null;
  failed: boolean;
  billing_target: string | null;
  billing_scope: string | null;
};
export type HouseholdUsage = Awaited<ReturnType<typeof readHouseholdUsage>>;

export async function readHouseholdUsage(actor: HouseholdActor, profiles: { id: string; name: string }[]) {
  if (actor.role !== "owner") throw new Error("Household admin required");
  const db = scopedDb("", actor.userId);
  const {
    rows: [house],
  } = await db.query<{
    allow_web: boolean;
    allow_images: boolean;
    allow_workspace: boolean;
    time_zone: string;
    today: string;
    meter_day: string;
  }>(
    "SELECT allow_web,allow_images,allow_workspace,time_zone,(statement_timestamp() AT TIME ZONE time_zone)::date::text AS today,(usage_started_at AT TIME ZONE time_zone)::date::text AS meter_day FROM households WHERE id=$1",
    [actor.householdId],
  );
  const [usage, { rows: spend }] = await Promise.all([
    Promise.all(
      profiles.map((profile) => readProfileUsage(actor.userId, profile, house.time_zone, house.today)),
    ),
    db.query<BillingRow>(
      `SELECT provider, CASE WHEN provider='digitalocean' THEN daily->'beforeDiscounts' ELSE daily END AS daily,
              last_success,failed,billing_target,billing_scope
       FROM household_billing WHERE household_id=$1`,
      [actor.householdId],
    ),
  ]);
  const billing = billingProviders.map((provider) => {
    const row = spend.find((entry) => entry.provider === provider);
    const saved = Boolean(row?.billing_target);
    const deployment = saved ? null : deploymentBilling(actor.householdId, provider);
    const target = row?.billing_target ?? "";
    const billingScope = row?.billing_scope ?? deployment?.scope ?? "";
    const scope =
      provider === "openai"
        ? "API project"
        : billingScope === "entire-account"
          ? "Account usage before discounts · estimated"
          : "Selected usage before discounts · estimated";
    return {
      provider,
      scope,
      configured: saved || Boolean(deployment),
      managed: Boolean(deployment),
      target,
      billingScope,
      daily: row?.daily ?? {},
      synced: row?.daily && row.last_success ? row.last_success.toISOString() : null,
      failed: Boolean(row?.failed),
    };
  });
  return { ...house, billingToday: new Date().toISOString().slice(0, 10), usage, billing };
}

function readProfileUsage(
  user: string,
  profile: { id: string; name: string },
  zone: string,
  today: string,
): Promise<ProfileUsage> {
  return transaction(async (client) => {
    await setProfileScope(client, profile.id, user);
    const { rows: days } = await client.query<ActivityDay>(
      `WITH dates AS (SELECT $3::date - i AS day FROM generate_series(0,30) AS i),
       turns_by_day AS (
         SELECT (created_at AT TIME ZONE $2)::date AS day, count(*)::int AS messages,
           count(*) FILTER (WHERE voice_attempt_id IS NULL)::int AS web,
           count(*) FILTER (WHERE voice_attempt_id IS NOT NULL)::int AS voice,
           count(*) FILTER (WHERE status='complete')::int AS replies,
           count(*) FILTER (WHERE status='failed')::int AS failed
         FROM turns WHERE profile_id=$1 AND origin_turn_id IS NULL AND project_result_for IS NULL AND created_at >= (($3::date-30)::timestamp AT TIME ZONE $2) GROUP BY 1
       ), events AS (
         SELECT (occurred_at AT TIME ZONE $2)::date AS day, kind, estimated_usd,
           kind='provider' AND provider='openai' AND model='gpt-live-1.1' AS live,
           CASE WHEN units->'confirmed' = 'true'::jsonb AND jsonb_typeof(units->'active_seconds')='number'
             AND units->'active_seconds' >= '0'::jsonb THEN (units->>'active_seconds')::numeric END AS seconds
         FROM profile_usage_events WHERE profile_id=$1 AND occurred_at >= (($3::date-30)::timestamp AT TIME ZONE $2)
       ), events_by_day AS (
         SELECT day, count(*) FILTER (WHERE kind='image')::int AS images,
           sum(seconds) FILTER (WHERE live)::double precision AS live_seconds,
           count(*) FILTER (WHERE live AND seconds IS NULL)::int AS unconfirmed,
           count(*) FILTER (WHERE kind='provider')::int AS metered,
           count(estimated_usd)::int AS priced,
           sum(estimated_usd)::double precision AS spend
         FROM events GROUP BY day
       )
       SELECT dates.day::text, coalesce(t.messages,0) AS messages,coalesce(t.web,0) AS web,
         coalesce(t.voice,0) AS "voiceTurns",coalesce(t.replies,0) AS replies,coalesce(t.failed,0) AS failed,
         coalesce(e.images,0) AS images,coalesce(e.live_seconds,0) AS "liveSeconds",
         coalesce(e.unconfirmed,0) AS "unconfirmedCalls",
         coalesce(e.metered,0) AS metered,coalesce(e.priced,0) AS priced,e.spend
       FROM dates LEFT JOIN turns_by_day t USING(day) LEFT JOIN events_by_day e USING(day) ORDER BY dates.day`,
      [profile.id, zone, today],
    );
    const {
      rows: [counts],
    } = await client.query<{ saved: number; conversations: number; paired: boolean }>(
      `SELECT (${savedCountSql}) AS saved,
        (SELECT count(DISTINCT conversation_id)::int FROM turns WHERE profile_id=$1 AND created_at>= (($3::date-6)::timestamp AT TIME ZONE $2)) AS conversations,
        EXISTS (SELECT 1 FROM voice_bindings WHERE profile_id=$1 AND revoked_at IS NULL AND expires_at>now()) AS paired`,
      [profile.id, zone, today],
    );
    return { ...profile, ...counts, days };
  });
}

// Only the connection diagnostics need to look for review evidence. Keep this
// off Overview and avoid reading conversation text or rebuilding activity charts.
export async function connectionActivity(actor: HouseholdActor, profiles: { id: string; name: string }[]) {
  if (actor.role !== "owner") throw new Error("Household admin required");
  const times = new Map<string, Date>();
  let reviewed: string | undefined;
  type Activity = { provider: "openai" | "digitalocean"; model: string; last: Date };
  for (const profile of profiles) {
    const db = scopedDb(profile.id, actor.userId);
    if (!reviewed) {
      const { rows } = await db.query<{ approved: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM turns WHERE profile_id=$1 AND voice_attempt_id IS NULL AND origin_turn_id IS NULL
          AND typed_question_approved AND web_reply_approved AND NOT voice_note
          AND status='complete' AND family_display_question=question AND family_display_answer=answer
          AND reply_withdrawn_at IS NULL AND NOT private_google) AS approved`,
        [profile.id],
      );
      if (rows[0].approved) reviewed = profile.name;
    }
    const { rows } = await db.query<Activity>(
      `SELECT provider,model,max(occurred_at) AS last FROM profile_usage_events
       WHERE profile_id=$1 AND kind='provider' AND provider IS NOT NULL AND model IS NOT NULL
       AND occurred_at>now()-interval '31 days' GROUP BY provider,model`,
      [profile.id],
    );
    for (const item of rows) {
      const key = modelActivityKey(item.provider, item.model);
      const old = times.get(key);
      if (!old || old < item.last) times.set(key, item.last);
    }
  }
  return { reviewed, times };
}
