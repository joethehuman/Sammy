import { createHash, randomUUID } from "node:crypto";
import { transaction } from "./db";
import { directTurnScope } from "./agent-binding";
import { familyToolsAvailable } from "./family-context";
import { readProjectDataset } from "./project-tools";
import { applyFamilyDecision } from "./family-broker";
import { familySafeText } from "./family-policy";
import { ImageGenerationError, reviewedWebPhoto } from "./family-media";
import { objectValue } from "./google-gateway";
import { googleApprovalReceipt } from "./google-approval-card";
import { nativeProjectState, recordNativeSubmission } from "./native-project-result";
import { captureCheckpoint, replaceGameSources } from "./project-checkpoint";
import { gameReleaseSources, inheritSourcePermissions, saveProjectDraft } from "./project-draft";
import { projectIllustration } from "./workspace-illustration";
import { sandboxExec, uploadFile } from "./workspace-sandbox";
import { isGameRom, validResultName, workspaceLimit } from "./workspace-files";

const string = { type: "string" };
const object = { type: "object" };
const strings = { type: "array", items: string };
const saveRequest = {
  type: "string",
  maxLength: 500,
  description:
    "Quote the member’s words requesting this separate Saved item. For the project file itself use submit_result.",
};
const tool = (
  name: string,
  description: string,
  properties: Record<string, object>,
  required: string[] = [],
) => ({
  name,
  description,
  inputSchema: { type: "object", properties, required, additionalProperties: false },
});

export const nativeProjectTools = [
  tool("search", "Find public sources using a short anonymous query.", { query: string }, ["query"]),
  tool("read", "Read a public HTTPS page from the assignment or search results.", { url: string }, ["url"]),
  tool(
    "dataset",
    "Fetch a documented public CSV, TSV, or JSON dataset into the project workspace.",
    { url: string },
    ["url"],
  ),
  tool(
    "generate_image",
    "Create original reviewed artwork in the project workspace. Returns the file path.",
    { prompt: string },
    ["prompt"],
  ),
  tool("find_image", "Find a licensed public image. Returns the file path and credit.", { prompt: string }, [
    "prompt",
  ]),
  tool(
    "note",
    "Save an explicitly requested separate note using a previous reply or complete Markdown.",
    { title: string, text: string, replyId: string, excerpt: string, saveRequest },
    ["saveRequest"],
  ),
  tool(
    "recipe",
    "Save a separately requested recipe note. Put yield and time in description and group add-ins by variation.",
    {
      title: string,
      description: string,
      ingredients: strings,
      steps: strings,
      saveRequest,
      variations: {
        type: "array",
        items: {
          type: "object",
          properties: { name: string, ingredients: strings },
          required: ["name", "ingredients"],
          additionalProperties: false,
        },
      },
    },
    ["title", "ingredients", "steps", "saveRequest"],
  ),
  tool(
    "pdf",
    "Save an additional simple PDF only when explicitly requested alongside the project result.",
    { title: string, text: string, prompt: string, saveRequest },
    ["title", "text", "saveRequest"],
  ),
  tool("weather", "Look up a forecast for a specified city.", { city: string }),
  tool("location", "Resolve the location the active profile has made available.", {}),
  tool(
    "google_action",
    "Submit an enabled Google Workspace action. Include the complete content when creating a Doc, Sheet, or Slides deck.",
    { tool: string, arguments: object },
    ["tool", "arguments"],
  ),
  tool("google_result", "Read a result the member has approved for this conversation.", { actionId: string }, [
    "actionId",
  ]),
  tool(
    "game_release_sources",
    "List this game project's published versions. Supply its version number to replace the current editable game with that complete source when the member wants to start from an earlier release.",
    { version: { type: "integer", minimum: 1 } },
  ),
  tool(
    "submit_result",
    "Submit a file for review and delivery, or set the specific question the member needs to answer. Use the actual file basename in /workspace/files.",
    { file: string, summary: string, keep: strings, needsInput: { type: "boolean" } },
    ["summary"],
  ),
];

type Capability = { profileId: string; turnId: string; sessionId: string };
const formatHint =
  "Use a supported file basename in /workspace/files: txt, md, json, csv, tsv, xlsx, png, pdf, gb, or gbc.";

export async function runNativeProjectTool(
  capability: Capability,
  name: string,
  args: Record<string, unknown>,
) {
  const { profileId, turnId, sessionId: computer } = capability;
  const scope = { profileId, id: turnId, sessionId: directTurnScope(profileId) };
  const state = await transaction(async (client) => {
    const current = await nativeProjectState(client, scope, computer);
    if (!current) return;
    const available = await familyToolsAvailable(client, scope.profileId, current.turn);
    return { ...current, available };
  });
  if (!state) return { error: "This project run is no longer accepting tools." };
  const { key, consumed, private_google, available } = state;
  if (private_google && !["google_action", "google_result", "submit_result"].includes(name))
    return { error: "Use private Google data only in your reply or another approved Google action." };

  const sameRun = async () =>
    (await transaction((client) => nativeProjectState(client, scope, computer)))?.key === key;
  if (name === "game_release_sources") {
    const version = args.version;
    if (version !== undefined && (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1))
      return { error: "Supply a published version number starting at 1." };
    const unavailable = { error: "This game release is unavailable for the current project and permissions." };
    const result = await transaction(async (client) => {
      const current = await nativeProjectState(client, scope, computer);
      if (current?.key !== key || current.private_google || current.turn.requested_output !== "gbc") return;
      const turn = current.turn;
      const params = [
        profileId,
        turn.conversation_id,
        turn.context_revision,
        turn.allow_web,
        turn.allow_images,
      ];
      if (version === undefined)
        return { releases: (await client.query(gameReleaseSources(false), params)).rows };
      return (
        await client.query<{ id: string; project_checkpoint: Buffer }>(gameReleaseSources(true), [
          ...params,
          version,
        ])
      ).rows[0];
    });
    if (!result) return unavailable;
    if ("releases" in result) return result;
    const archive = "game-release-" + result.id + ".zip";
    // Stage the immutable archive before holding any row lock across the guest swap.
    await uploadFile(computer, archive, result.project_checkpoint);
    return transaction(async (client) => {
      const current = await nativeProjectState(client, scope, computer);
      if (current?.key !== key || current.private_google || current.turn.requested_output !== "gbc")
        return unavailable;
      const turn = current.turn;
      const sameRelease = await client.query(
        `SELECT id FROM (${gameReleaseSources(true)}) permitted WHERE id=$7`,
        [
          profileId,
          turn.conversation_id,
          turn.context_revision,
          turn.allow_web,
          turn.allow_images,
          version,
          result.id,
        ],
      );
      if (!sameRelease.rowCount) return unavailable;
      await inheritSourcePermissions(client, scope, result.id);
      await replaceGameSources(computer, archive);
      // A previous submission can refer to the displaced source tree.
      await client.query(
        "UPDATE workspace_jobs SET game_source_turn=$2,native_submission=NULL WHERE turn_id=$1 AND profile_id=$3",
        [turnId, result.id, profileId],
      );
      return { path: "/workspace/files/game", version };
    });
  }
  if (name === "submit_result") {
    const { file, summary, keep, needsInput } = args;
    if (state.turn.requested_output === "code" && !needsInput)
      return {
        error:
          "Deliver source directly in the final project reply, one language-labeled fence per file. The code reader groups them automatically.",
      };
    if (
      !familySafeText(summary, 3000) ||
      (needsInput !== undefined && (needsInput !== true || file !== undefined || !summary.includes("?"))) ||
      (keep !== undefined &&
        (!Array.isArray(keep) ||
          keep.length > 32 ||
          keep.some((path) => typeof path !== "string" || path.length > 220)))
    )
      return { error: "Supply a short summary or a specific question." };
    if (file !== undefined) {
      if (!validResultName(file)) return { error: formatHint };
      if (private_google) return { error: "Use the permitted Google action or reply in the conversation." };
      const checked = await sandboxExec(computer, [
        "python3",
        "-I",
        "-c",
        "import os,stat,sys; s=os.lstat(sys.argv[1]); sys.exit(0 if stat.S_ISREG(s.st_mode) and 0<s.st_size<=int(sys.argv[2]) else 1)",
        "files/" + file,
        String(workspaceLimit),
      ]);
      if (checked.code)
        return { error: "The file is missing, empty, or over 6 MB. Verify it and submit it again." };
    } else if (needsInput !== true) {
      return { error: "For an answer without a file, reply normally." };
    }
    const accepted = await transaction(async (client) => {
      const current = await nativeProjectState(client, scope, computer);
      if (current?.key !== key || (file !== undefined && current.private_google)) return false;
      return recordNativeSubmission(client, scope, key, {
        answer: summary.trim(),
        output: typeof file === "string" ? file : undefined,
        keep: keep as string[] | undefined,
        needsInput: needsInput === true,
      });
    });
    if (!accepted) return { error: "Your submission is no longer current." };
    if (typeof file === "string") {
      // Save while the helper is still running and the file is known to exist.
      await captureCheckpoint(computer, (keep as string[] | undefined) ?? [], file, isGameRom(file))
        .then(({ bytes }) => saveProjectDraft(scope, bytes, { session: computer, key }))
        .catch(() => undefined);
    }
    return { message: "Submitted. Sammy will verify and deliver the result." };
  }

  if (name === "dataset") {
    if (!state.turn.allow_web || !familySafeText(args.url, 2000))
      return { error: "Public data lookup is unavailable." };
    const data = await readProjectDataset(scope, args.url);
    if (!data || !(await sameRun())) return { error: "Use a documented public CSV, TSV, or JSON source." };
    const path =
      "dataset-" + createHash("sha256").update(args.url).digest("hex").slice(0, 16) + "." + data.extension;
    await uploadFile(computer, "files/" + path, data.bytes);
    return { path, bytes: data.bytes.length };
  }
  if (!Object.hasOwn(available.tools, name)) return { error: "This tool is unavailable for this request." };
  if (name === "generate_image" || name === "find_image") {
    if (!familySafeText(args.prompt, name === "generate_image" ? 1200 : 400))
      return { error: "Supply a short visual description." };
    if (name === "generate_image") {
      let bytes: Buffer | undefined;
      try {
        bytes = await projectIllustration(scope, args.prompt, { session: computer, key });
      } catch (error) {
        if (error instanceof ImageGenerationError)
          return {
            error: error.message + " Do not repeat this request. Explain the limitation to the member.",
          };
        throw error;
      }
      if (!bytes || !(await sameRun())) return { error: "Your project instructions changed." };
      const path =
        "illustration-" + createHash("sha256").update(args.prompt).digest("hex").slice(0, 16) + ".png";
      await uploadFile(computer, "files/" + path, bytes);
      return { path };
    }
    const allowed = await transaction(async (client) => {
      const current = await nativeProjectState(client, scope, computer);
      if (current?.key !== key || current.private_google || !current.turn.allow_web) return false;
      await client.query("UPDATE turns SET checkpoint_web=true WHERE id=$1 AND profile_id=$2", [
        turnId,
        profileId,
      ]);
      return true;
    });
    if (!allowed) return { error: "Web images are unavailable." };
    const photo = await reviewedWebPhoto(args.prompt, profileId, scope.id);
    if (!(await sameRun())) return { error: "Your project instructions changed." };
    const path = "photo-" + randomUUID() + ".webp";
    await uploadFile(computer, "files/" + path, photo.bytes);
    return { path, credit: photo.credit, url: photo.url };
  }
  const response = await applyFamilyDecision(
    scope,
    ["search", "read", "weather", "location"].includes(name) ? "research" : "project_tool",
    { ...args, kind: name },
    undefined,
    undefined,
    consumed,
  );
  if (!response.ok) return { error: "This action could not be completed for the current request." };
  const result = objectValue(await response.json()) ?? {};
  if ((name === "google_result" || name === "google_action") && result.privateGoogle === true) {
    const accepted = await transaction(async (client) => {
      if ((await nativeProjectState(client, scope, computer))?.key !== key) return false;
      const links = Array.isArray(result.googleFileLinks)
        ? result.googleFileLinks.filter((value): value is string => typeof value === "string").slice(0, 10)
        : [];
      await client.query(
        `UPDATE workspace_jobs SET native_private_google=true,
         native_google_links=(SELECT coalesce(jsonb_agg(DISTINCT link),'[]'::jsonb)
           FROM jsonb_array_elements(native_google_links||$3::jsonb) link)
         WHERE turn_id=$1 AND profile_id=$2`,
        [turnId, profileId, JSON.stringify(links)],
      );

      return true;
    });
    if (!accepted) return { error: "This Google result no longer belongs to the current request." };
  }
  const approval = typeof result.googleChatApproval === "string" ? result.googleChatApproval : undefined;
  if (name === "google_action" && approval) {
    await transaction(async (client) => {
      if ((await nativeProjectState(client, scope, computer))?.key !== key) return;
      await recordNativeSubmission(client, scope, key, {
        needsInput: true,
        googleApproval: approval,
        answer: googleApprovalReceipt(approval),
      });
    });
  }
  return result;
}
