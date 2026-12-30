import type { PoolClient } from "pg";
import { transaction } from "./db";
import { scopedDb, setProfileScope } from "./db-scope";
import { uuid, type HouseholdActor } from "./household";
import { cleanGuidance, guidanceLimit, reasonLimit, type ActivePreferences } from "./instruction-preferences";

/** Called inside an already authenticated profile transaction, never cached. */
export async function activePreferences(client: PoolClient) {
  const {
    rows: [settings],
  } = await client.query<ActivePreferences>("SELECT * FROM public.sammy_active_instructions()");
  if (!settings) throw new Error("Profile instructions are unavailable.");
  return settings;
}

export type InstructionRevision = {
  revision: number;
  guidance: string;
  explanation: string;
  restoredFrom: number | null;
  createdAt: Date;
  author: string;
};

const pageSize = 20;
export type InstructionPage = { versions: InstructionRevision[]; before: number | null };

function correctScope(actor: HouseholdActor, profile: string | null) {
  return actor.role === "owner" && (profile === null || uuid.test(profile));
}

const historyWhere = "household_id=$1 AND profile_id IS NOT DISTINCT FROM $2::uuid";

/** Send the editor only the active instructions and one undo option. */
export async function editableInstructions(actor: HouseholdActor, profile: string | null) {
  if (!correctScope(actor, profile)) throw new Error("Household admin required");
  const { rows } = await scopedDb("", actor.userId).query<Pick<InstructionRevision, "revision" | "guidance">>(
    `SELECT revision,guidance FROM public.instruction_revisions WHERE ${historyWhere} ORDER BY revision DESC LIMIT 2`,
    [actor.householdId, profile],
  );
  return {
    active: rows[0]?.guidance ?? "",
    version: rows[0]?.revision ?? 0,
    previous: rows[1]?.guidance ?? "",
  };
}

/** Author names, explanations and past instructions stay in the owner area. */
export async function instructionHistory(
  actor: HouseholdActor,
  profile: string | null,
  before?: number,
): Promise<InstructionPage> {
  if (!correctScope(actor, profile)) return { versions: [], before: null };
  const { rows } = await scopedDb("", actor.userId).query<InstructionRevision>(
    `SELECT r.revision,r.guidance,r.explanation,r.restored_from AS "restoredFrom",
       r.created_at AS "createdAt",coalesce(u.name,'Household owner') AS author
     FROM public.instruction_revisions r LEFT JOIN public."user" u ON r.author=u.id
     WHERE ${historyWhere} AND ($3::int IS NULL OR r.revision<$3) ORDER BY revision DESC LIMIT $4`,
    [actor.householdId, profile, before ?? null, pageSize + 1],
  );
  // Ask for one extra row per page. A final page of one must remain visible.
  const versions = rows.slice(0, pageSize);
  return { versions, before: rows.length > pageSize ? versions[pageSize - 1].revision : null };
}

const unavailable = "You need owner access to these instructions.";
const changed =
  "These instructions changed in another tab. Copy your draft, reload and compare it with the latest version.";
export function revisionNumber(input: unknown) {
  if (typeof input !== "string" || !/^(0|[1-9]\d{0,8})$/.test(input)) return;
  return Number(input);
}

export async function saveInstructions(actor: HouseholdActor, profile: string | null, form: FormData) {
  if (!correctScope(actor, profile)) return unavailable;
  const expected = revisionNumber(form.get("version"));
  const restore = form.has("restore") ? revisionNumber(form.get("restore")) : null;
  if (expected === undefined || restore === undefined || (restore !== null && restore >= expected))
    return changed;
  const explanation = cleanGuidance(form.get("explanation") ?? "", reasonLimit, false);
  if (explanation === undefined) return "Use a single line of up to 140 characters to describe this change.";
  const limit = guidanceLimit(profile !== null);
  const draft = cleanGuidance(form.get("guidance"), limit);
  if (restore === null && draft === undefined) return "Use up to " + limit + " characters of plain text.";

  return transaction(async (client) => {
    await setProfileScope(client, "", actor.userId);
    // All saves take this row lock before reading the current revision. The
    // unique index is a second guard against a concurrent append.
    const { rowCount } = await client.query(
      `SELECT h.id FROM households h WHERE h.id=$1 AND public.sammy_admin_of(h.id)
       AND ($2::uuid IS NULL OR EXISTS (SELECT FROM profiles p WHERE p.id=$2 AND p.household_id=h.id))
       FOR UPDATE OF h`,
      [actor.householdId, profile],
    );
    if (!rowCount) return unavailable;
    const target = [actor.householdId, profile];
    const {
      rows: [last],
    } = await client.query<{ revision: number; guidance: string }>(
      `SELECT revision,guidance FROM instruction_revisions WHERE ${historyWhere} ORDER BY revision DESC LIMIT 1`,
      target,
    );
    if (expected !== (last?.revision ?? 0)) return changed;
    let text = draft;
    if (restore === 0) text = "";
    if (restore) {
      const {
        rows: [source],
      } = await client.query<{ guidance: string }>(
        `SELECT guidance FROM instruction_revisions WHERE ${historyWhere} AND revision=$3`,
        [...target, restore],
      );
      text = source?.guidance;
    }
    if (text === undefined) return "This version could not be restored.";
    if (text === (last?.guidance ?? "")) return "These instructions are already active.";
    await client.query(
      `INSERT INTO instruction_revisions(household_id,profile_id,revision,guidance,explanation,restored_from)
       VALUES($1,$2,$3,$4,$5,$6)`,
      [...target, expected + 1, text, explanation, restore],
    );
  });
}
