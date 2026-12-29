import { headers } from "next/headers";
import { scopedDb } from "../../../../lib/db-scope";
import { householdActor } from "../../../../lib/household";
import { reviewDisclosure } from "../../../../lib/review-retention";

export async function ReviewArchiveNotice() {
  const request = await headers();
  const actor = request.has("cookie") && (await householdActor(request));
  const policy = actor
    ? (
        await scopedDb("", actor.userId).query<{ reply_review_days: number }>(
          "SELECT reply_review_days FROM households WHERE id=$1",
          [actor.householdId],
        )
      ).rows[0]
    : undefined;
  return (
    <p>
      {reviewDisclosure(policy?.reply_review_days)} This setting does not change the safety checks or ordinary
      conversation history. Sammy’s backup tool leaves review records out. Other snapshots may retain copies.
    </p>
  );
}
