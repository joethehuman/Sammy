import { createHash } from "node:crypto";
import type { scopedDb } from "./db-scope";
import { reviewFamilyPublication, reviewMemberTranscript } from "./family-publication";
import { hasFamilyProfanity } from "./family-publication-policy";

export const hiddenMemberMessage = "Message hidden by family controls.";
export const showPendingTyped = () => process.env.SAMMY_SHOW_PENDING_TYPED !== "false";

const fields = {
  callQuestion: {
    table: "device_call_messages",
    source: "body",
    column: "member_display",
    fallback: hiddenMemberMessage,
  },
  question: {
    table: "turns",
    source: "question",
    column: "family_display_question",
    fallback: hiddenMemberMessage,
  },
  answer: {
    table: "turns",
    source: "answer",
    column: "family_display_answer",
    fallback: "Reply hidden by family controls.",
  },
  filename: { table: "chat_files", source: "name", column: "family_display_name", fallback: "Attachment" },
  title: {
    table: "conversations",
    source: "coalesce(target.project_title,target.chat_title)",
    column: "family_display_title",
    fallback: "Chat",
  },
} as const;
export type DisplayField = {
  id: string;
  kind: keyof typeof fields;
  value: string;
  display: string | null;
  memberInput?: "typed" | "spoken";
};
type DisplayDb = ReturnType<typeof scopedDb>;
export type DeferReview = (run: () => Promise<void>) => void;

type DisplayDecision = "allowed" | "declined" | "unavailable";
type Reviewer = (text: string, profile: string) => Promise<DisplayDecision>;

// A single ALLOW covers every word in the batch. If the reviewer declines a
// batch, bisect it to keep unrelated family-friendly messages visible. Skip
// unavailable verdicts in storage so a later visit can recover.
export async function familyTranscriptDecisions(
  values: string[],
  profile: string,
  review: Reviewer = reviewFamilyPublication,
) {
  const results = new Map<string, DisplayDecision>();
  const batches: string[][] = [];
  let batch: string[] = [];
  let length = 0;
  for (const value of new Set(values)) {
    if (hasFamilyProfanity(value) || !value.trim() || value.length > 6000) {
      results.set(value, "declined");
      continue;
    }
    if (batch.length && (length + value.length + 2 > 6000 || batch.length >= 12)) {
      batches.push(batch);
      batch = [];
      length = 0;
    }
    batch.push(value);
    length += value.length + 2;
  }
  if (batch.length) batches.push(batch);
  async function check(items: string[]) {
    const verdict = await review(items.join("\n\n"), profile);
    if (verdict !== "declined" || items.length === 1) {
      for (const item of items) results.set(item, verdict);
    } else {
      const split = Math.ceil(items.length / 2);
      await check(items.slice(0, split));
      await check(items.slice(split));
    }
  }
  // Bound concurrency even when the family opens a full older page.
  for (let i = 0; i < batches.length; i += 3) await Promise.all(batches.slice(i, i + 3).map(check));
  return results;
}

async function saveReviews(db: DisplayDb, profile: string, missing: DisplayField[]) {
  const first = missing[0];
  const verdicts = first.memberInput
    ? new Map([[first.value, await reviewMemberTranscript(first.value, profile)]])
    : await familyTranscriptDecisions(
        missing.map((input) => input.value),
        profile,
      );
  for (const [kind, field] of Object.entries(fields)) {
    const updates = missing
      .filter(
        (input) => input.kind === kind && ["allowed", "declined"].includes(verdicts.get(input.value) ?? ""),
      )
      .map(({ id, value, memberInput }) => ({
        id,
        value,
        approved: memberInput === "typed" && verdicts.get(value) === "allowed",
        display: verdicts.get(value) === "allowed" ? value : field.fallback,
      }));
    if (!updates.length) continue;
    const scope =
      kind === "callQuestion"
        ? "target.role='user' AND target.state IN ('complete','interrupted') AND EXISTS (SELECT FROM device_calls c WHERE c.id=target.call_id AND c.profile_id=$1)"
        : "target.profile_id=$1";
    await db.query(
      `UPDATE ${field.table} AS target SET ${field.column}=r.display
      ${kind === "question" ? ", typed_question_approved=r.approved" : ""}
      FROM jsonb_to_recordset($2::jsonb) AS r(id uuid,value text,display text,approved boolean)
      WHERE ${scope} AND target.id=r.id AND ${field.source}=r.value AND target.${field.column} IS NULL`,
      [profile, JSON.stringify(updates)],
    );
  }
  return verdicts;
}

// Multiple tabs/refreshes share ongoing checks. Keys contain hashes; the database
// owns the reviewed display copies and deletes them with the source record.
const running = new Map<string, Promise<Map<string, DisplayDecision>>>();
const retryAfter = new Map<string, number>();

async function checkGroup(db: DisplayDb, profile: string, group: DisplayField[]) {
  const key = createHash("sha256")
    .update(JSON.stringify([profile, group.map((f) => [f.kind, f.id, f.value, f.memberInput])]))
    .digest("hex");
  if (retryAfter.has(key)) return;
  const prior = running.get(key);
  if (prior) return prior;
  const task = saveReviews(db, profile, group)
    .then((result) => {
      if ([...result.values()].includes("unavailable")) retryAfter.set(key, Date.now() + 60_000);
      return result;
    })
    .finally(() => running.delete(key));
  running.set(key, task);
  return task;
}

// Route rendering can be speculative. Only committed history requests schedule reviews.
export const displayOnly: DeferReview = () => {};

export async function transcriptDisplays(
  db: DisplayDb,
  profile: string,
  candidates: DisplayField[],
  defer?: DeferReview,
) {
  const missing = candidates.filter((input) => input.display === null);
  const results = new Map<string, DisplayDecision>();
  const now = Date.now();
  for (const [key, until] of retryAfter) if (until <= now) retryAfter.delete(key);
  if (missing.length) {
    // A member's words get their own verdict. The submission and any open
    // history readers share that check regardless of the rest of the page.
    const groups = missing.filter((field) => field.memberInput).map((field) => [field]);
    const publication = missing.filter((field) => !field.memberInput);
    if (publication.length) groups.push(publication);
    const run = async () => {
      for (let i = 0; i < groups.length; i += 3)
        await Promise.all(
          groups.slice(i, i + 3).map(async (group) => {
            const checked = await checkGroup(db, profile, group);
            for (const field of group)
              results.set(field.kind + field.id, checked?.get(field.value) ?? "unavailable");
          }),
        );
    };
    if (defer) defer(run);
    else await run();
  }
  const copies = new Map(
    candidates.map((input) => {
      const id = input.kind + input.id;
      const verdict = results.get(id);
      let pending = fields[input.kind].fallback as string;
      if (input.kind === "question" || input.kind === "callQuestion") {
        if (input.memberInput === "typed") pending = showPendingTyped() ? input.value : "Checking message…";
        else if (input.memberInput === "spoken" && process.env.SAMMY_SHOW_PENDING_SPOKEN !== "false")
          pending = input.value;
        else pending = "";
      }
      return [
        id,
        input.display ??
          (verdict === "allowed"
            ? input.value
            : verdict === "declined"
              ? fields[input.kind].fallback
              : pending),
      ];
    }),
  );
  const pending = new Set(
    missing
      .filter((field) => {
        const verdict = results.get(field.kind + field.id);
        return verdict === undefined || verdict === "unavailable";
      })
      .map((field) => field.kind + field.id),
  );
  return {
    pending: pending.size > 0,
    isPending: (kind: DisplayField["kind"], id: string) => pending.has(kind + id),
    get: (kind: DisplayField["kind"], id: string) => copies.get(kind + id),
  };
}
