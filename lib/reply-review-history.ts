import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import type { PoolClient } from "pg";
import { scopedDb } from "./db-scope";
import { uuid, type HouseholdActor } from "./household";
import { householdModel } from "./household-models";
import { followerVersion } from "./family-review-instructions";
import type { ReplyFlag } from "./reply-review";
import type { WithdrawnReply } from "./rolling-reply-review";

export const sources = { web: "Chat", note: "Voice note", call: "Live call", delegation: "Call request" };
export const assessments = {
  correct: "Correct removal",
  allow: "Should have been allowed",
  rephrase: "Should have been rephrased",
};
type Source = keyof typeof sources;
type Assessment = keyof typeof assessments;
type Detail = WithdrawnReply & { question: string; model: string; followerVersion: string };
type Reference = { id: string; profile: string; source: Source };

function key() {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret || secret.length < 32) throw new Error("Reply review key unavailable");
  return Buffer.from(hkdfSync("sha256", secret, "", "sammy:reply-review:v1", 32));
}

function binding({ id, profile, source }: Reference) {
  return Buffer.from([profile, source, id].join("/"));
}

function encrypt(ref: Reference, value: Detail) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), nonce);
  cipher.setAAD(binding(ref));
  const bytes = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), bytes]);
}

function decrypt(ref: Reference, detail: Buffer | null): Detail | undefined {
  if (!detail) return;
  try {
    const cipher = createDecipheriv("aes-256-gcm", key(), detail.subarray(0, 12));
    cipher.setAAD(binding(ref));
    cipher.setAuthTag(detail.subarray(12, 28));
    return JSON.parse(Buffer.concat([cipher.update(detail.subarray(28)), cipher.final()]).toString("utf8"));
  } catch {
    // A rotated key or invalid envelope must never fall back to unverified plaintext.
    return;
  }
}

// Call under the same source lock as the withdrawal. An archive error must
// never roll back the removal or put raw text in an error log.
export async function recordReplyReview(
  client: PoolClient,
  ref: Reference,
  question: string,
  reply: WithdrawnReply,
) {
  await client.query("SAVEPOINT reply_archive");
  try {
    const call = ref.source === "call";
    // A call's removal notice can be persisted at hang-up before the verdict.
    // Consume one verdict even with history off so a retry cannot recreate it.
    const {
      rows: [policy],
    } = await client.query<{ days: number | null }>(
      `SELECT public.sammy_reply_review_days() AS days
       WHERE $1::uuid IS NULL OR public.sammy_claim_speech_review($1)`,
      [call ? ref.id : null],
    );
    if (!policy?.days) return;
    const model = call ? "direct:gpt-live-1.1" : await householdModel(ref.profile, "sammy", client, ref.id);
    let detail: Buffer | undefined;
    try {
      detail = encrypt(ref, { ...reply, question, model, followerVersion });
    } catch {
      console.warn("Reply review content unavailable");
    }
    await client.query(
      `INSERT INTO reply_reviews(id,profile_id,turn_id,message_id,source,verdict,category,detail)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
      [
        ref.id,
        ref.profile,
        call ? null : ref.id,
        call ? ref.id : null,
        ref.source,
        reply.flag.verdict,
        reply.flag.category,
        detail,
      ],
    );
  } catch {
    await client.query("ROLLBACK TO SAVEPOINT reply_archive");
    console.warn("Reply review archive unavailable");
  } finally {
    await client.query("RELEASE SAVEPOINT reply_archive");
  }
}

type Entry = {
  id: string;
  source: Source;
  created_at: Date;
  expires_at: Date;
  category: ReplyFlag["category"];
  verdict: ReplyFlag["verdict"];
  assessment: Assessment | null;
  replaced: boolean;
  pending: boolean;
};
const columns = `r.id,r.source,r.created_at,r.expires_at,r.category,r.verdict,r.assessment,
  coalesce(t.status IN ('pending','running') AND t.deadline>statement_timestamp(),false) AS pending,
  coalesce(t.status='complete' AND t.reply_withdrawn_at IS NULL AND t.answer=t.family_display_answer,false) AS replaced`;
const tables = "FROM reply_reviews r LEFT JOIN turns t ON t.profile_id=r.profile_id AND t.id=r.turn_id";

export async function listReplyReviews(actor: HouseholdActor, profile: string, before?: string) {
  if (actor.role !== "owner" || !uuid.test(profile) || (before && !uuid.test(before))) return [];
  return (
    await scopedDb(profile, actor.userId).query<Entry>(
      `SELECT ${columns} ${tables}
    WHERE r.profile_id=$1 AND ($2::uuid IS NULL OR (r.created_at,r.id) <
      (SELECT created_at,id FROM reply_reviews WHERE id=$2))
    ORDER BY r.created_at DESC,r.id DESC LIMIT 21`,
      [profile, before ?? null],
    )
  ).rows;
}

export async function readReplyReview(actor: HouseholdActor, profile: string, id: string) {
  if (actor.role !== "owner" || !uuid.test(profile) || !uuid.test(id)) return;
  const {
    rows: [row],
  } = await scopedDb(profile, actor.userId).query<
    Entry & { detail: Buffer | null; replacement: string | null }
  >(
    `SELECT ${columns},r.detail,CASE WHEN t.status='complete' AND t.reply_withdrawn_at IS NULL
       AND t.answer=t.family_display_answer THEN t.answer END AS replacement
     ${tables} WHERE r.profile_id=$1 AND r.id=$2`,
    [profile, id],
  );
  if (!row) return;
  return { ...row, detail: decrypt({ profile, id, source: row.source }, row.detail) };
}

export async function assessReply(actor: HouseholdActor, profile: string, id: string, assessment: string) {
  if (
    actor.role !== "owner" ||
    !uuid.test(profile) ||
    !uuid.test(id) ||
    !Object.hasOwn(assessments, assessment)
  )
    return false;
  const result = await scopedDb(profile, actor.userId).query(
    "UPDATE reply_reviews SET assessment=$3 WHERE profile_id=$1 AND id=$2",
    [profile, id, assessment],
  );
  return result.rowCount === 1;
}
