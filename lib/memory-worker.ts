import { setTimeout as delay } from "node:timers/promises";
import type { PoolClient } from "pg";
import { db, transaction } from "./db";
import { setProfileScope } from "./db-scope";
import { householdModels, selectedModel } from "./household-models";
import { InferenceHttpError } from "./family-inference";
import { startWorkerLoop } from "./worker-loop";
import { relatedMemories } from "./memory-store";
import {
  extractMemory,
  memoryEvidence,
  parseChanges,
  reviewMemory,
  type MemoryChange,
  type MemoryInput,
  type MemoryRequest,
} from "./automatic-memory";
import type { MemoryRef } from "./memory-topics";

type Source = MemoryRef & {
  body: string;
  voice_note: boolean;
  call_message_id: string | null;
  created_at: Date;
  memory_attempt: number;
  memory_revision: string;
  identity_revision: number;
  memory_request: MemoryRequest | null;
  valid: boolean;
};
type Batch = {
  profile: string;
  thread: string;
  sources: Source[];
  input: MemoryInput;
  model: string;
  reviewer: string;
};
const services = { extractMemory, reviewMemory };
const maxAttempts = 3;
const failed = "I couldn’t make that memory change. You can check Memory in Settings.";
const sourceTable = (kind: MemoryRef["kind"]) => (kind === "turn" ? "turns" : "device_call_messages");

async function priorMessages(client: PoolClient, profile: string, thread: string, first: Source) {
  // A direct "remember that" can refer to the last approved member message
  // even when automatic learning is disabled. Never use a generated reply.
  const { rows } = await client.query<MemoryRef & { body: string; spoken: boolean }>(
    `
    SELECT s.kind,s.id,s.body,(s.voice_note OR s.kind='speech') AS spoken
    FROM sammy_member_statements s JOIN profiles p ON p.id=s.profile_id
    WHERE s.profile_id=$1 AND s.conversation_id=$2 AND s.context_revision=p.context_revision
      AND (NOT s.project OR p.allow_workspace) AND s.learn
      AND s.created_at>p.memory_edited_at AND ($4 OR s.created_at>p.automatic_memory_after)
      AND s.created_at < $3 AND s.created_at > $3::timestamptz - interval '30 minutes'
    ORDER BY s.created_at DESC,s.id DESC LIMIT 2`,
    [profile, thread, first.created_at, !!first.memory_request],
  );
  return rows.reverse();
}

// Keep both immediate retractions and recent corrections when review is
// delayed. Later words can veto a change but never supply evidence for it.
async function followingMessages(client: PoolClient, profile: string, thread: string, sources: Source[]) {
  const last = sources.at(-1)!;
  // A direct request can use nearby approved context even with automatic learning off.
  const { rows } = await client.query<{ body: string }>(
    `
    WITH candidates AS (
      SELECT id,body,created_at FROM sammy_memory_inputs
      WHERE profile_id=$1 AND conversation_id=$2 AND valid
      UNION ALL
      SELECT s.id,s.body,s.created_at FROM sammy_member_statements s JOIN profiles p ON p.id=s.profile_id
      WHERE $5 AND NOT p.allow_auto_memory AND p.memory_enabled AND p.conversation_mode='managed'
        AND s.profile_id=$1 AND s.conversation_id=$2 AND s.context_revision=p.context_revision
        AND s.learn AND (NOT s.project OR p.allow_workspace)
        AND s.created_at>greatest(p.automatic_memory_after,p.memory_edited_at)
    ), eligible AS (
      SELECT * FROM candidates WHERE id<>ALL($3::uuid[]) AND created_at>$4
        AND created_at<$4::timestamptz+interval '30 minutes'
    )
    SELECT body FROM (
      (SELECT * FROM eligible ORDER BY created_at,id LIMIT 2)
      UNION
      (SELECT * FROM eligible ORDER BY created_at DESC,id DESC LIMIT 2)
    ) selected ORDER BY created_at,id`,
    [profile, thread, sources.map((s) => s.id), last.created_at, !!last.memory_request],
  );
  return rows.map((row) => row.body);
}

// Lease only finalized source rows. Never hold a connection, profile lock or
// transaction during model calls. A dead worker's lease will expire.
async function claim(): Promise<Batch | undefined> {
  return transaction(async (client) => {
    if (!(await client.query("SELECT pg_try_advisory_xact_lock(42019) AS ready")).rows[0].ready) return;
    const {
      rows: [next],
    } = await client.query("SELECT * FROM public.sammy_due_memory($1)", [
      process.env.SAMMY_AUTO_MEMORY !== "off" && Boolean(process.env.DO_INFERENCE_API_KEY),
    ]);
    if (!next) return;
    const { profile_id: profile, conversation_id: thread, requested } = next;
    await setProfileScope(client, profile);
    await client.query("SET LOCAL lock_timeout='50ms'");
    const { rows: sources } = await client.query<Source>(
      `
      SELECT id,kind,body,voice_note,created_at,memory_attempt,memory_request,memory_revision,call_message_id,valid,
        (SELECT identity_revision FROM profiles WHERE id=$1) AS identity_revision
      FROM sammy_memory_inputs WHERE profile_id=$1 AND conversation_id=$2 AND NOT memory_done
        AND (memory_request IS NOT NULL)=$3 AND coalesce(memory_due,created_at)<=now()
        AND (CASE WHEN $3 THEN valid OR created_at<=now()-interval '2 minutes' ELSE created_at<=now()-interval '12 seconds' END)
      ORDER BY created_at,id LIMIT $4`,
      [profile, thread, requested, requested ? 1 : 5],
    );
    const first = sources[0];
    if (!first) return;
    for (const source of sources) {
      const updated = await client.query(
        `UPDATE ${sourceTable(source.kind)}
        SET memory_due=clock_timestamp()+interval '90 seconds',memory_attempt=memory_attempt+1
        WHERE id=$1 AND memory_attempt=$2 AND NOT memory_done`,
        [source.id, source.memory_attempt],
      );
      if (!updated.rowCount) throw new Error("Source changed");
      source.memory_attempt++;
    }
    const prior = await priorMessages(client, profile, thread, first);
    const messages = [
      ...prior.map((row) => ({ ...row, fresh: false })),
      // A delegated request has a turn for its receipt. Only the approved
      // call message can be opened as evidence from the member's history.
      ...sources.map(({ kind, id, body, voice_note, call_message_id }) => ({
        kind: call_message_id ? ("speech" as const) : kind,
        id: call_message_id ?? id,
        body,
        spoken: !!call_message_id || voice_note || kind === "speech",
        fresh: true,
      })),
    ];
    const request = first.memory_request;
    const facts = await relatedMemories(
      client,
      profile,
      messages.map((m) => m.body).join(" "),
      request?.target,
    );
    const following = await followingMessages(client, profile, thread, sources);
    // Resolve both from one snapshot. An unsupported selection must neither
    // call a default provider nor leave this item blocking the entire queue.
    const models = await householdModels(profile, client);
    const model = selectedModel(models, "memory");
    const reviewer = selectedModel(models, "memoryReview");
    if (!model || !reviewer) {
      for (const source of sources) await finish(client, source, request ? failed : undefined);
      return;
    }
    return { profile, thread, sources, input: { messages, request, facts, following }, model, reviewer };
  });
}

async function applyChange(client: PoolClient, batch: Batch, change: MemoryChange) {
  const { input, profile } = batch;
  const { target, text, terms, topic, operation } = change;
  const source = input.request ? "explicit" : "automatic";
  const evidence = JSON.stringify(memoryEvidence(change, input));
  if (target) {
    const key = [profile, target.id, target.version];
    if (operation === "remove")
      return !!(
        await client.query(
          `
      DELETE FROM family_memories WHERE profile_id=$1 AND id=$2 AND version=$3 AND NOT private_google`,
          key,
        )
      ).rowCount;
    if (operation === "reinforce" && input.request && target.source === "automatic") {
      return !!(
        await client.query(
          `
        UPDATE family_memories SET confirmed_at=clock_timestamp(),updated_at=clock_timestamp(),
          source='explicit',evidence=$4,version=version+1
        WHERE profile_id=$1 AND id=$2 AND version=$3 AND NOT private_google`,
          [...key, evidence],
        )
      ).rowCount;
    }
    if (operation === "reinforce")
      return !!(
        await client.query(
          `
      UPDATE family_memories SET confirmed_at=clock_timestamp()
       WHERE profile_id=$1 AND id=$2 AND version=$3 AND NOT private_google`,
          key,
        )
      ).rowCount;
    return !!(
      await client.query(
        `
      UPDATE family_memories SET text=$4,terms=$5,topic=$6,evidence=$7,source=$8,profile_independent=true,
        version=version+1,legacy_key=NULL,updated_at=clock_timestamp(),confirmed_at=clock_timestamp()
       WHERE profile_id=$1 AND id=$2 AND version=$3 AND NOT private_google
        AND (source='automatic' OR $8='explicit')
        AND NOT EXISTS (SELECT FROM family_memories WHERE profile_id=$1 AND text=$4 AND id<>$2)`,
        [...key, text, terms, topic, evidence, source],
      )
    ).rowCount;
  }
  return !!(
    await client.query(
      `
    INSERT INTO family_memories(profile_id,text,terms,topic,evidence,source,confirmed_at,profile_independent)
     VALUES($1,$2,$3,$4,$5,$6,clock_timestamp(),true) ON CONFLICT(profile_id,text) DO NOTHING`,
      [profile, text, terms, topic, evidence, source],
    )
  ).rowCount;
}

async function defer(client: PoolClient, source: Source, seconds: number) {
  await client.query(
    `UPDATE ${sourceTable(source.kind)}
     SET memory_due=clock_timestamp()+make_interval(secs=>$3)
     WHERE id=$1 AND memory_attempt=$2 AND NOT memory_done AND memory_due>now()`,
    [source.id, source.memory_attempt, seconds],
  );
}

async function finish(client: PoolClient, source: Source, receipt?: string) {
  if (receipt) {
    return (
      await client.query(
        `UPDATE turns SET memory_request=NULL,memory_done=true,memory_due=NULL,
       answer=$3,family_display_answer=$3,tool_outcomes=tool_outcomes||jsonb_build_array(jsonb_build_object('tool','memory','outcome',$3::text))
       WHERE id=$1 AND memory_attempt=$2 AND NOT memory_done AND memory_due>now() AND memory_request IS NOT NULL
         AND reply_withdrawn_at IS NULL AND NOT private_google AND status='complete'`,
        [source.id, source.memory_attempt, receipt],
      )
    ).rowCount;
  } else {
    return (
      await client.query(
        `UPDATE ${sourceTable(source.kind)} SET memory_done=true,memory_due=NULL
       WHERE id=$1 AND memory_attempt=$2 AND NOT memory_done AND memory_due>now()`,
        [source.id, source.memory_attempt],
      )
    ).rowCount;
  }
}

async function commit(batch: Batch, changes: MemoryChange[], retry: boolean) {
  return transaction(async (client) => {
    const { profile, thread, sources, input } = batch;
    await setProfileScope(client, profile);
    await client.query("SET LOCAL lock_timeout='50ms'");
    // Most messages produce no memory. They never need a profile lock.
    if (!changes.length) {
      for (const s of sources) {
        if (retry && s.memory_attempt < maxAttempts) await defer(client, s, 20 * s.memory_attempt);
        else await finish(client, s, input.request ? failed : undefined);
      }
      return 0;
    }
    const { rows } = await client.query<Source>(
      `
      SELECT id,kind,body,memory_attempt,memory_request,call_message_id,valid FROM sammy_memory_inputs
        WHERE profile_id=$1 AND conversation_id=$2 AND id=ANY($3::uuid[]) AND NOT memory_done AND memory_due>now()`,
      [profile, thread, sources.map((s) => s.id)],
    );
    const unchanged = sources.every((s) =>
      rows.some(
        (r) =>
          r.id === s.id &&
          r.kind === s.kind &&
          r.call_message_id === s.call_message_id &&
          r.valid &&
          r.memory_attempt === s.memory_attempt &&
          r.body === s.body &&
          JSON.stringify(r.memory_request) === JSON.stringify(s.memory_request),
      ),
    );
    // Recheck every supporting message, including short-term context.
    const prior = input.messages.filter((m) => !m.fresh);
    const old = prior.length ? await priorMessages(client, profile, thread, sources[0]) : [];
    const newer = await followingMessages(client, profile, thread, sources);
    const stale =
      JSON.stringify(newer) !== JSON.stringify(input.following) ||
      !unchanged ||
      prior.some((m, i) => m.id !== old[i]?.id || m.body !== old[i].body);
    // Do all discovery before this lock. A busy interactive turn wins.
    // Retry only this short transaction, never pay for the decision again
    // because a foreground action held the lock for a few milliseconds.
    const current = stale
      ? undefined
      : (
          await client.query("SELECT memory_revision FROM profiles WHERE id=$1 FOR NO KEY UPDATE SKIP LOCKED", [
            profile,
          ])
        ).rows[0];
    if (!stale && !current) return;
    if (stale || current.memory_revision !== sources[0].memory_revision) {
      for (const s of sources) {
        if (s.memory_attempt < maxAttempts) await defer(client, s, 3);
        else await finish(client, s, input.request ? failed : undefined);
      }
      return 0;
    }
    let saved = 0;
    for (const change of changes) if (await applyChange(client, batch, change)) saved++;
    const receipt = !saved
      ? failed
      : input.request?.operation === "remove"
        ? "I removed that from memory. Your chats are still there."
        : "I’ll remember that.";
    for (const s of sources) {
      // A lost lease rolls back the fact and receipt together.
      if (!(await finish(client, s, input.request ? receipt : undefined)))
        throw new Error("Memory lease changed");
    }
    return saved;
  });
}

export async function processMemory(signal: AbortSignal, api = services) {
  if (signal.aborted || db.waitingCount > 0) return;
  const batch = await claim();
  if (!batch) return;
  const { input, profile, sources, model, reviewer } = batch;
  const started = performance.now();
  const expired = sources.some((s) => s.memory_attempt > maxAttempts);
  const missing =
    input.request?.target &&
    !input.facts.some((f) => f.id === input.request?.target && f.version === input.request.version);
  let changes: MemoryChange[] = [];
  let stage = "extract";
  let retry = false;
  if (process.env.DO_INFERENCE_API_KEY && !expired && !missing && sources.every((s) => s.valid)) {
    try {
      const proposed = parseChanges(await api.extractMemory(profile, model, input, signal), input);
      if (proposed.length) {
        // An edit during extraction can retire the source before a second
        // provider sees it. Commit checks the revision again under lock.
        const more = await transaction(async (client) => {
          await setProfileScope(client, profile);
          const allowed = await client.query(
            "SELECT FROM profiles WHERE id=$1 AND memory_enabled AND identity_revision=$2",
            [profile, sources[0].identity_revision],
          );
          if (!allowed.rowCount) return;
          // New synonyms can surface records missed by the original wording.
          if (input.facts.length < 60 || !proposed.some((change) => change.operation === "add")) return [];
          return relatedMemories(client, profile, proposed.map((c) => c.text + " " + c.terms).join(" "));
        });
        if (more) {
          const shown = new Set(input.facts.map((f) => f.id));
          input.facts.push(...more.filter((f) => !shown.has(f.id)).slice(0, 12));
          stage = "review";
          changes = await api.reviewMemory(profile, reviewer, input, proposed, signal);
        }
      }
    } catch (error) {
      if (signal.aborted) return;
      const status = error instanceof InferenceHttpError ? error.status : undefined;
      // A rejected credential or malformed request won't improve with a
      // replay. Reserve the retry budget for temporary transport failures.
      retry = status === undefined || status >= 500 || [408, 409, 425, 429].includes(status);
      console.warn(
        JSON.stringify({
          event: retry ? "memory_deferred" : "memory_failed",
          stage,
          model: stage === "review" ? reviewer : model,
          provider: "digitalocean",
          route: "DO_INFERENCE_API_KEY",
          status,
        }),
      );
    }
  }
  if (signal.aborted) return;
  for (const wait of [0, 30, 80, 200]) {
    if (wait) await delay(wait, undefined, { signal });
    const result = await commit(batch, changes, retry);
    if (result !== undefined) {
      console.info(
        JSON.stringify({
          event: "memory_batch",
          mode: input.request ? "explicit" : "automatic",
          stage,
          messages: sources.length,
          approved: changes.length,
          written: result,
          retry,
          elapsedMs: Math.round(performance.now() - started),
          oldestMessageAgeMs: Math.max(0, Date.now() - sources[0].created_at.getTime()),
        }),
      );
      return result;
    }
  }
  // Still busy. Let the persisted lease expire for a later worker.
  return 0;
}

export function startMemoryWorker() {
  // At most one extraction or review request at once per worker process.
  return startWorkerLoop(
    async (signal) => {
      await processMemory(signal);
    },
    3000,
    "Memory processing deferred",
    3000,
  );
}
