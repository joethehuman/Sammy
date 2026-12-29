import { hashPassword, verifyPassword } from "better-auth/crypto";
import { setProfileScope } from "./db-scope.ts";
import { transaction } from "./db.ts";

type OwnerProof = { userId: string; currentPassword: string } | { recoveryEmail: string };

export const ownerPasswordMin = 16;
export const ownerPasswordMax = 128;

export async function replaceOwnerPassword(proof: OwnerProof, password: string) {
  if (password.length < ownerPasswordMin || password.length > ownerPasswordMax) return "invalid-length";

  return transaction(async (client) => {
    const web = "userId" in proof;
    if (web) await setProfileScope(client, "", proof.userId);
    const account = await client.query<{ id: string; user_id: string; password: string }>(
      `SELECT a.id, m.user_id, a.password FROM memberships m
       JOIN "user" u ON u.id=m.user_id JOIN account a ON a."userId"=u.id
       WHERE m.role='owner' AND a."providerId"='credential' AND ${web ? "u.id=$1" : "u.email=$1"}
       FOR UPDATE OF a`,
      [web ? proof.userId : proof.recoveryEmail],
    );
    if (account.rowCount !== 1) return "unavailable";
    const credential = account.rows[0];
    if (web && !(await verifyPassword({ hash: credential.password, password: proof.currentPassword }))) {
      return "wrong-password";
    }
    await client.query('UPDATE account SET password=$1, "updatedAt"=now() WHERE id=$2', [
      await hashPassword(password),
      credential.id,
    ]);
    await client.query('DELETE FROM session WHERE "userId"=$1', [credential.user_id]);
    return "changed";
  });
}
