import type { PoolClient } from "pg";

export type SavedArtwork = { id: string; title: string; kind: "pdf" | "image" };

// One media job per direct turn. Its item ID doubles as a stable reference back
// to the originating turn. Older saved items without that link remain in Saved.
export async function conversationArtwork(
  client: PoolClient,
  profile: string,
  turn: { conversation_id: string; context_revision: number },
) {
  const { rows } = await client.query<SavedArtwork>(
    `SELECT i.id,i.title,i.kind FROM family_items i
     JOIN turns t ON t.id=i.id AND t.profile_id=i.profile_id
     WHERE t.profile_id=$1 AND t.conversation_id=$2 AND t.context_revision=$3
       AND t.status='complete' AND NOT t.private_google AND i.status='ready' AND NOT i.private_google
       AND i.origin='generated' AND i.kind IN ('image','pdf')
     ORDER BY t.created_at DESC,t.id DESC LIMIT 8`,
    [profile, turn.conversation_id, turn.context_revision],
  );
  return rows;
}
