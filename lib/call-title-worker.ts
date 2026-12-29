import { transaction } from "./db";
import { scopedDb, setProfileScope } from "./db-scope";
import { startWorkerLoop } from "./worker-loop";
import { reviewFamilyPublication } from "./family-publication";
import { suggestTitle } from "./name-conversation";
import { callGamePattern, callTitleGuidance, sampleCall, suitableCallTitle, type Excerpt } from "./call-title";

type Claim = { profile: string; id: string; attempt: number };

async function claimCall(): Promise<Claim | undefined> {
  return transaction(async (client) => {
    const {
      rows: [due],
    } = await client.query<{ profile_id: string; call_id: string }>(
      "SELECT * FROM public.sammy_due_call_title()",
    );
    if (!due) return;
    const { profile_id: profile, call_id: id } = due;
    await setProfileScope(client, profile);
    // Two workers can see the same hint. Only the winner may take a sample.
    const {
      rows: [row],
    } = await client.query<{ attempt: number; state: string }>(
      `
      UPDATE device_calls SET
        title_state=CASE WHEN title_attempt>=2 THEN 'failed' ELSE 'naming' END,
        title_attempt=least(2,title_attempt+1),
        title_due=CASE WHEN title_attempt<2 THEN now()+interval '90 seconds' END
      WHERE id=(SELECT id FROM device_calls WHERE profile_id=$1 AND id=$2
        AND ended_at<=now()-interval '15 seconds' AND title_state IN ('waiting','naming')
        AND coalesce(title_due,ended_at)<=now() FOR UPDATE SKIP LOCKED)
      RETURNING title_attempt AS attempt,title_state AS state`,
      [profile, id],
    );
    if (row?.state === "naming") return { profile, id, attempt: row.attempt };
  });
}

const ownsClaim = `c.profile_id=$1 AND c.id=$2 AND c.title_state='naming' AND c.title_attempt=$3
  AND c.title_due>now() AND EXISTS (SELECT FROM sammy_title_calls allowed WHERE allowed.id=c.id)`;

async function source({ profile, id, attempt }: Claim) {
  // Scope and approval precede sampling. Whole-call private data stays out.
  // A streaming draft or unavailable follower verdict isn't an approval.
  const {
    rows: [row],
  } = await scopedDb(profile).query<{
    names: string[];
    pending: boolean;
    expired: boolean;
    excerpts: Excerpt[] | null;
  }>(
    `WITH target AS (
      SELECT c.id,c.profile_id,c.conversation_id,c.ended_at FROM device_calls c WHERE ${ownsClaim}
    ), requests AS MATERIALIZED (
      SELECT r.message_id,r.client_turn_id,r.delivery,t.question,t.family_display_question,t.answer,t.family_display_answer,
        t.status,t.reply_withdrawn_at,t.private_google,t.memory_excluded,t.created_at,t.answered_at,t.id,
        t.status='complete' AND t.reply_withdrawn_at IS NULL AND NOT t.private_google AND NOT t.memory_excluded
          AND t.family_display_question=t.question AND t.family_display_answer=t.answer
          AND (r.message_id IS NULL OR EXISTS (SELECT FROM device_call_messages spoken
            WHERE spoken.id=r.message_id AND spoken.call_id=c.id AND spoken.role='user'
              AND spoken.state='complete' AND spoken.member_display=spoken.body)) AS approved
      FROM target c JOIN sammy_call_requests r ON r.call_id=c.id AND r.profile_id=c.profile_id AND r.conversation_id=c.conversation_id
      JOIN turns t ON t.id=r.turn_id
    ), lines AS (
      SELECT m.id,m.created_at,m.role,CASE WHEN m.role='user' THEN m.member_display ELSE m.body END AS body
      FROM target c JOIN device_call_messages m ON m.call_id=c.id
      WHERE m.state='complete' AND ((m.role='user' AND m.member_display=m.body) OR (m.role='assistant' AND m.reply_approved))
        AND NOT EXISTS (SELECT FROM requests r WHERE (r.message_id=m.id OR r.client_turn_id=m.reply_request_id)
          AND r.approved IS NOT TRUE)
      UNION ALL
      SELECT id,created_at,'request',family_display_question FROM requests WHERE approved AND message_id IS NULL
      UNION ALL
      SELECT id,coalesce(answered_at,created_at),'assistant',family_display_answer FROM requests
        WHERE approved AND delivery IN ('late','unspoken','result')
    ), spread AS (
      SELECT ntile(60) OVER (ORDER BY created_at,id,role) AS bucket,created_at,id,role,
        body,regexp_instr(body,$4,1,1,0,'i') AS game_at
      FROM lines WHERE btrim(body)<>''
    )
    SELECT array_remove(ARRAY[p.name,p.preferred_name],NULL) AS names,
      c.ended_at<now()-interval '3 minutes' AS expired,
      EXISTS (SELECT FROM device_call_messages m WHERE m.call_id=c.id
        AND (m.state='streaming' OR (m.role='user' AND m.state='complete' AND m.member_display IS NULL)))
      OR EXISTS (SELECT FROM voice_attempts a WHERE a.call_id=c.id AND a.state='transcribing' AND a.deadline>now())
      OR EXISTS (SELECT FROM requests WHERE status IN ('pending','running') OR
        (status='complete' AND reply_withdrawn_at IS NULL AND (family_display_question IS NULL OR family_display_answer IS NULL))) AS pending,
      (SELECT json_agg(json_build_object('role',role,'text',text) ORDER BY created_at,id,role)
       FROM (SELECT DISTINCT ON (bucket,role) bucket,created_at,id,role,
               substring(body FROM greatest(1,game_at-64) FOR 200) AS text
             FROM spread ORDER BY bucket,role,(game_at>0) DESC,length(body) DESC,created_at,id) samples) AS excerpts
    FROM target c JOIN profiles p ON p.id=c.profile_id
    WHERE NOT EXISTS (SELECT FROM requests WHERE private_google)`,
    [profile, id, attempt, callGamePattern],
  );
  return row;
}

async function finish(
  { profile, id, attempt }: Claim,
  state: "ready" | "skipped" | "retry" | "settling",
  title?: string,
) {
  const settling = state === "settling";
  const next = settling ? "waiting" : state === "retry" ? (attempt >= 2 ? "failed" : "waiting") : state;
  await scopedDb(profile).query(
    `UPDATE device_calls c SET
      display_title=CASE WHEN $4='ready' AND EXISTS (SELECT FROM sammy_title_calls WHERE id=c.id) THEN $5 END,
      title_state=CASE WHEN $4='ready' AND NOT EXISTS (SELECT FROM sammy_title_calls WHERE id=c.id) THEN 'invalid' ELSE $4 END,
      title_due=CASE WHEN $4='waiting' THEN now()+CASE WHEN $6 THEN interval '15 seconds' ELSE interval '1 minute' END END,
      title_attempt=title_attempt-CASE WHEN $6 THEN 1 ELSE 0 END
    WHERE c.profile_id=$1 AND c.id=$2 AND c.title_state='naming' AND c.title_attempt=$3 AND c.title_due>now()`,
    [profile, id, attempt, next, title ?? null, settling],
  );
}

// No transaction or call lock is held over either provider request. A crash
// leaves a short lease, not a second job. Never store the model's draft.
export async function nameNextCall(signal?: AbortSignal) {
  if (signal?.aborted) return;
  const claim = await claimCall();
  if (!claim) return;
  const { profile, id, attempt } = claim;
  try {
    const input = await source(claim);
    if (!input) return await finish(claim, "skipped");
    if (input.pending) return await finish(claim, input.expired ? "skipped" : "settling");
    const excerpts = sampleCall(input.excerpts ?? []);
    if (!excerpts.length) return await finish(claim, "skipped");
    const title = await suggestTitle(profile, callTitleGuidance, { excerpts }, undefined, signal);
    if (!title || !suitableCallTitle(title, excerpts, input.names)) return await finish(claim, "skipped");
    if (
      !(await scopedDb(profile).query(`SELECT FROM device_calls c WHERE ${ownsClaim}`, [profile, id, attempt]))
        .rowCount
    )
      return;
    const verdict = await reviewFamilyPublication(title, profile, signal);
    if (verdict === "allowed") return await finish(claim, "ready", title);
    await finish(claim, verdict === "unavailable" ? "retry" : "skipped");
  } catch {
    await finish(claim, "retry");
  }
}

export const startCallTitleWorker = () => startWorkerLoop(nameNextCall, 5000, "Call naming deferred", 5000);
