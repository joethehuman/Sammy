import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { transaction } from "./db.ts";

export type SenderGrant = {
  clientId: string;
  refreshToken: string;
  accessToken: string;
  expiresAt: number;
};

type GrantUse = "workspace" | "gateway";
export const grantTable = { workspace: "workspace_grant", gateway: "action_gateway_grant" } as const;

function encryptionKey(use: GrantUse) {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret || secret.length < 32) throw new Error("Harness sender key unavailable.");
  return Buffer.from(hkdfSync("sha256", secret, "", `sammy:harness-${use}:v1`, 32));
}

export function sealGrant(grant: SenderGrant, use: GrantUse) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(use), nonce);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(grant), "utf8"), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]);
}

function openGrant(sealed: Buffer, use: GrantUse): SenderGrant {
  const decrypt = createDecipheriv("aes-256-gcm", encryptionKey(use), sealed.subarray(0, 12));
  decrypt.setAuthTag(sealed.subarray(12, 28));
  return JSON.parse(Buffer.concat([decrypt.update(sealed.subarray(28)), decrypt.final()]).toString("utf8"));
}

export function senderScope(scope: unknown, use: GrantUse) {
  if (typeof scope !== "string") return false;
  if (use === "gateway") {
    const scopes = scope.trim().split(/\s+/);
    return (
      scopes.includes("action_gateway:execute") &&
      scopes.every((s) => s === "action_gateway:execute" || s === "action_gateway:read")
    );
  }
  const expected = ["create", "manage", "operate", "read"];
  return (
    scope.trim().split(/\s+/).sort().join(" ") === expected.map((s) => `agent_harness_session:${s}`).join(" ")
  );
}

export async function senderToken(rejected: string | undefined, use: GrantUse) {
  if (use === "gateway" && process.env.ACTION_GATEWAY_MODE !== "oauth") {
    if (!process.env.ACTION_GATEWAY_TOKEN) throw new Error("Search needs setup.");
    return process.env.ACTION_GATEWAY_TOKEN;
  }
  if (use === "workspace" && process.env.SAMMY_WORKSPACE_AUTH !== "oauth") {
    if (!process.env.SAMMY_WORKSPACE_TOKEN) throw new Error("Workspace credential unavailable.");
    return process.env.SAMMY_WORKSPACE_TOKEN;
  }
  const table = grantTable[use];
  // Serialize refreshes across replicas. A successful exchange can invalidate the old grant.
  return transaction(async (client) => {
    const row = await client.query<{ sealed: Buffer }>(
      `SELECT sealed FROM ${table} WHERE singleton FOR UPDATE`,
    );
    if (!row.rows[0]) throw new Error("Harness sender needs enrollment.");
    const grant = openGrant(row.rows[0].sealed, use);
    if (grant.accessToken !== rejected && grant.expiresAt > Date.now() + 90_000) return grant.accessToken;
    const response = await fetch("https://cloud.digitalocean.com/v1/oauth/token", {
      method: "POST",
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(5_000),
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: grant.clientId,
        refresh_token: grant.refreshToken,
      }),
    });
    if (!response.ok) throw new Error("Harness sender renewal unavailable.");
    const next = await response.json();
    if (
      typeof next.access_token !== "string" ||
      !Number.isFinite(next.expires_in) ||
      next.expires_in <= 0 ||
      (next.scope !== undefined && !senderScope(next.scope, use)) ||
      (next.refresh_token !== undefined && typeof next.refresh_token !== "string")
    ) {
      throw new Error("Invalid Harness sender renewal.");
    }
    grant.accessToken = next.access_token;
    grant.refreshToken = next.refresh_token ?? grant.refreshToken;
    grant.expiresAt = Date.now() + next.expires_in * 1_000;
    await client.query(`UPDATE ${table} SET sealed = $1 WHERE singleton`, [sealGrant(grant, use)]);
    return grant.accessToken;
  });
}
