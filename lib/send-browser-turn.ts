import { isAssetRef } from "./asset-reference";
import { canUseAsset, findAsset } from "./revisable-assets";
import { after } from "next/server";
import { directTurnScope } from "./agent-binding";
import { enqueueBrowserTurn, wakeBrowserTurnWorker } from "./browser-turn-worker";
import { transaction } from "./db";
import { scopedDb } from "./db-scope";
import { familyQuestion } from "./family-policy";
import { transcriptDisplays } from "./family-transcript-display";
import { lockProfile, profileMemberId, uuid } from "./household";
import { householdUrl } from "./household-controls";
import { expireProfileTurns, insertManagedTurn } from "./managed-turn";
import { nameConversation } from "./name-conversation";
import { projectInteractionSql, type ProjectTarget } from "./project-interaction";
import { steerBrowserTurn } from "./steer-browser-turn";
import { turnSettled } from "./turn-preview";
import { attachmentError, projectFileSlots } from "./workspace-files";

function field(form: FormData, key: string) {
  const value = form.get(key);
  return typeof value === "string" ? value : "";
}

export type BrowserReceipt = { id: string; conversation: string; status: string; workspace: boolean };
type SendResult = { href: string; accepted?: BrowserReceipt };

export async function sendBrowserTurn(
  form: FormData,
  userId: string,
  profileId: string,
  defer: typeof after = after,
): Promise<SendResult> {
  const id = field(form, "turn");
  const selected = field(form, "conversation");
  const reply = field(form, "steersReply");
  const attempt = field(form, "projectAttempt");
  const question = familyQuestion(field(form, "question"));
  if (
    !uuid.test(id) ||
    (selected && !uuid.test(selected)) ||
    (attempt && (!selected || !uuid.test(attempt))) ||
    ["projectAttempt", "conversation", "turn", "steersReply"].some((key) => form.getAll(key).length > 1) ||
    (reply && (!uuid.test(reply) || !selected || reply === id)) ||
    !question
  ) {
    return { href: householdUrl(profileId, "chat", { conversation: selected, notice: "invalid-question" }) };
  }
  const files = form
    .getAll("files")
    .filter((value): value is File => typeof value !== "string" && Boolean(value.name));
  const workspace = files.length > 0 || field(form, "workspace") === "yes";
  const locationTicket = field(form, "ticket");
  const assetRef = field(form, "assetRef");
  const turn = await transaction(async (client) => {
    const profile = await lockProfile(client, userId, profileId);
    // A lost acknowledgement must resolve to the same accepted turn, even
    // when the schedule or the project changed while the member retried.
    const prior = await client.query<{
      id: string;
      conversation_id: string;
      is_main: boolean;
      status: string;
      workspace_turn: boolean;
    }>(
      `SELECT t.id,t.conversation_id,c.is_main,t.status,t.workspace_turn FROM turns t
       JOIN conversations c ON c.id=t.conversation_id AND c.profile_id=t.profile_id
       WHERE t.profile_id=$1 AND (t.id=$2 OR t.browser_steer_ids @> ARRAY[$2::uuid])`,
      [profileId, id],
    );
    if (prior.rowCount) {
      const row = prior.rows[0];
      if (selected && row.conversation_id !== selected)
        return { profile, conversation: selected, notice: "project-changed" };
      return {
        profile,
        receiptId: row.id,
        conversation: row.conversation_id,
        mainChat: row.is_main,
        status: row.status,
        workspace: row.workspace_turn,
      };
    }
    // An old explicit operation may recover its receipt above. Never
    // reinterpret a read-only request from an old tab as consent to act.
    if (form.has("steersTurn") || form.has("projectAction") || form.has("projectPrompt"))
      return { profile, conversation: selected, notice: "project-reload" };
    if (!profile.chatReady) return { profile, conversation: selected, notice: "chat-setup" };
    if (workspace && !profile.allow_workspace)
      return { profile, conversation: selected, notice: "files-unavailable" };
    if (attachmentError(files)) return { profile, conversation: selected, notice: "invalid-files" };
    if ((await client.query("SELECT public.sammy_quiet_now($1) AS quiet", [profileId])).rows[0].quiet)
      return { profile, conversation: selected, notice: "quiet-hours" };
    const session = directTurnScope(profileId);

    const {
      rows: [thread],
    } = await client.query<{
      id: string;
      archived: boolean;
      is_main: boolean;
      project: ProjectTarget | null;
    }>(
      `SELECT c.id,c.archived,c.is_main,${projectInteractionSql(true)} AS project
      FROM conversations c WHERE c.profile_id=$1 AND (CASE WHEN $2::uuid IS NULL THEN c.is_main ELSE c.id=$2 END)`,
      [profileId, selected || null],
    );
    if (!thread) return { profile, notice: "history-unavailable" };
    const { id: conversation, project } = thread;
    if (attempt && (thread.archived || (project && project.id !== attempt)))
      return { profile, conversation, notice: "project-changed" };
    await expireProfileTurns(client, profileId, true);
    if (reply) {
      if (assetRef || thread.archived) return { profile, conversation, notice: "reply-finished" };
      const revised = await steerBrowserTurn(client, {
        profile: profileId,
        conversation,
        revision: profile.context_revision,
        target: reply,
        id,
        question,
        files,
      });
      if (revised.question)
        return {
          profile,
          conversation,
          mainChat: thread.is_main,
          receiptId: reply,
          submitted: true,
          queued: true,
          revised: revised.question,
          status: "running",
          workspace: revised.workspace,
        };
      // If the answer landed while the member was typing, keep their
      // follow-up as a new message in that same conversation.
      if (
        revised.notice !== "reply-finished" ||
        !(
          await client.query(
            `SELECT FROM turns WHERE id=$1 AND profile_id=$2 AND conversation_id=$3 AND context_revision=$4
          AND origin_turn_id IS NULL AND voice_attempt_id IS NULL AND reply_withdrawn_at IS NULL
          AND status IN ('complete','failed','cancelled')`,
            [reply, profileId, conversation, profile.context_revision],
          )
        ).rowCount
      )
        return { profile, conversation, notice: revised.notice };
    }
    if (assetRef) {
      const asset =
        isAssetRef(assetRef) &&
        (await findAsset(
          client,
          { profileId, revision: profile.context_revision, selectedRef: assetRef },
          assetRef,
        ));
      if (!asset || !canUseAsset(profile, asset.kind))
        return { profile, conversation: selected, notice: "asset-unavailable" };
    }
    if ((assetRef || project?.original) && files.length >= projectFileSlots)
      return { profile, conversation, notice: "original-file-limit" };
    if (project?.answerRoom != null && files.length > project.answerRoom)
      return { profile, conversation, notice: "answer-files-" + project.answerRoom };
    const busy = await client.query(
      "SELECT 1 FROM turns WHERE profile_id=$1 AND origin_turn_id IS NULL AND status IN ('pending','running') LIMIT 1",
      [profileId],
    );
    if (busy.rowCount) return { profile, conversation: selected, notice: "turn-busy" };
    const needsTitle =
      !thread.is_main &&
      (
        await client.query(
          `SELECT 1 FROM conversations c WHERE c.profile_id=$1 AND c.id=$2 AND NOT c.is_main
       AND c.project_title IS NULL AND c.chat_title IS NULL
       AND NOT EXISTS (SELECT FROM turns t WHERE t.profile_id=c.profile_id AND t.conversation_id=c.id)`,
          [profileId, conversation],
        )
      ).rowCount;
    const inserted = await insertManagedTurn(client, {
      id,
      profileId,
      conversationId: conversation,
      revision: profile.context_revision,
      question,
      sessionId: session,
      // Isolate chat from the worker until Sammy actually requests work.
      discussionFor: project?.id,
      locationTicket: profile.use_current_location && uuid.test(locationTicket) ? locationTicket : undefined,
      speakerName: profile.name,
      googleMemberId: profile.allow_google ? await profileMemberId(client, profileId) : undefined,
    });
    if (!inserted) throw new Error("Message could not be saved.");
    if (assetRef) await client.query("UPDATE turns SET asset_ref=$2 WHERE id=$1", [id, assetRef]);
    for (const [position, file] of files.entries()) {
      await client.query(
        "INSERT INTO chat_files(profile_id,turn_id,name,position,content) VALUES($1,$2,$3,$4,$5)",
        [profileId, id, file.name, position, Buffer.from(await file.arrayBuffer())],
      );
    }
    if (workspace) await client.query("UPDATE turns SET workspace_turn=true WHERE id=$1", [id]);
    await enqueueBrowserTurn(client, profileId, id);
    return {
      profile,
      conversation,
      mainChat: thread.is_main,
      needsTitle,
      queued: true,
      submitted: true,
      status: "running",
      workspace,
    };
  });
  if (turn.revised) turnSettled.emit(reply);
  if (turn.submitted) {
    defer(async () => {
      await transcriptDisplays(scopedDb(profileId, userId), profileId, [
        {
          id: turn.receiptId ?? id,
          kind: "question",
          value: turn.revised ?? question,
          display: null,
          memberInput: "typed",
        },
      ]);
    });
  }
  if (turn.needsTitle && turn.conversation) {
    const conversation = turn.conversation;
    defer(() =>
      nameConversation(profileId, conversation, id, question).catch(() =>
        console.warn("Conversation title unavailable"),
      ),
    );
  }
  if (turn.queued) wakeBrowserTurnWorker();
  const href = householdUrl(turn.profile, "chat", {
    conversation: turn.mainChat ? undefined : turn.conversation,
    notice: turn.notice,
  });
  return turn.conversation && turn.status
    ? {
        href,
        accepted: {
          id: turn.receiptId ?? id,
          conversation: turn.conversation,
          status: turn.status,
          workspace: turn.workspace,
        },
      }
    : { href };
}
