import { workspaceWorkerScope } from "./project-worker-lease";
import { reserveProjectSpend } from "./project-budget";
import { createHash } from "node:crypto";
import { transaction } from "./db";
import { liveTurn, restrictPdfImages, type Scope } from "./family-context";
import { profileToolAvailability } from "./family-content";
import { appropriateToSave } from "./family-inference";
import { nativeProjectState } from "./native-project-result";
import { ImageGenerationError, reviewedIllustration } from "./family-media";
import { workspaceLimit } from "./workspace-files";
import { projectImageLimit } from "./tool-choice";

export async function projectIllustration(scope: Scope, brief: string, step: { session: string; key: string }) {
  const key = createHash("sha256").update(brief).digest("hex");
  const args = [scope.id, scope.profileId, key];
  // nativeProjectState locks the turn. Prompt review can outlast a
  // correction, so repeat the checks before reserving, outside inference.
  const inspect = (reserve: boolean, epoch?: number) =>
    transaction(async (client) => {
      const current = await nativeProjectState(client, scope, step.session);
      if (current?.key !== step.key || current.private_google) return;
      if (reserve && epoch !== current.turn.access_epoch) throw new ImageGenerationError("disabled");
      if (
        !current.turn.allow_images ||
        restrictPdfImages(current.turn) ||
        !profileToolAvailability(current.turn.services).images
      )
        throw new ImageGenerationError("disabled");
      const {
        rows: [cached],
      } = await client.query(
        `SELECT illustrations->>$3 AS image,
         EXISTS (SELECT FROM jsonb_each_text(illustrations) WHERE value IS NULL) AS pending
       FROM workspace_jobs WHERE turn_id=$1 AND profile_id=$2`,
        args,
      );
      if (cached?.image) return { image: Buffer.from(cached.image, "base64") };
      // A null slot may represent a lost response. A paraphrase is not
      // proof that a different drawing is intended. Reuse completed work.
      if (cached?.pending) throw new ImageGenerationError("unconfirmed");
      if (reserve) {
        if (!(await reserveProjectSpend(client, scope.id, "image")))
          throw new Error("Project spending limit reached");
        const held = await client.query(
          `UPDATE workspace_jobs SET illustrations=jsonb_set(illustrations,ARRAY[$3::text],'null')
         WHERE turn_id=$1 AND profile_id=$2 AND (SELECT count(*) FROM jsonb_object_keys(illustrations))<$4`,
          [...args, projectImageLimit],
        );
        if (!held.rowCount) throw new Error("Illustration budget exhausted");
      }
      return { question: current.turn.question, epoch: current.turn.access_epoch };
    });
  const initial = await inspect(false);
  if (!initial || initial.image) return initial?.image;
  if (
    !(await appropriateToSave(
      { question: initial.question, artifact: { kind: "project illustration", prompt: brief } },
      undefined,
      scope.profileId,
      undefined,
      scope.id,
    ))
  )
    throw new ImageGenerationError("review");
  const reservation = await inspect(true, initial.epoch);
  if (!reservation || reservation.image) return reservation?.image;
  const image = await reviewedIllustration(brief, scope.profileId, scope.id);
  if (image.length > workspaceLimit) throw new Error("Illustration too large");
  await transaction(async (client) => {
    const turn = await liveTurn(client, scope);
    if (!turn?.allow_workspace || !turn.allow_images || turn.access_epoch !== initial.epoch)
      throw new Error("Workspace turn expired");
    await client.query(workspaceWorkerScope);
    const saved = await client.query(
      "UPDATE workspace_jobs SET illustrations=jsonb_set(illustrations,ARRAY[$3::text],to_jsonb($4::text)) WHERE turn_id=$1 AND profile_id=$2",
      [scope.id, scope.profileId, key, image.toString("base64")],
    );
    if (!saved.rowCount) throw new Error("Workspace turn expired");
  });
  return image;
}
