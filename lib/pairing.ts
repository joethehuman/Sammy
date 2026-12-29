import { installation, enrollmentColumns } from "./installation";
import { createHmac, randomBytes, randomInt } from "node:crypto";
import type { PoolClient } from "pg";
import { scopedDb, setDeviceScope, setPairingProof, setProfileScope } from "./db-scope";
import { transaction } from "./db";
import { lockProfile, uuid } from "./household";
import { voiceTokenHash } from "./voice-turn";

const pairingCode = /^[0-9]{6}$/;
const pollCredential = /^[a-zA-Z0-9_-]{43}$/;

export function devicePairingEnabled() {
  return (
    process.env.DEVICE_PAIRING_ENABLED === "1" &&
    process.env.FAMILY_VOICE_ENABLED === "1" &&
    Boolean(process.env.OPENAI_API_KEY?.trim()) &&
    process.env.SAMMY_LOCAL_DEMO !== "1"
  );
}

function codeHash(code: string) {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret || secret.length < 32) throw new Error("Pairing service is unavailable.");
  return createHmac("sha256", secret).update(`device-pairing-code:${code}`).digest();
}

function deviceToken(pollToken: string, pairingId: string) {
  // The raw polling credential is never persisted. A device can recover a lost
  // claim response with that same credential during the short retry window.
  return createHmac("sha256", Buffer.from(pollToken, "base64url"))
    .update(`device-pairing-voice-token:${pairingId}`)
    .digest("base64url");
}

async function takeQuota(client: PoolClient, operation: "start" | "approve", limit: number) {
  const result = await client.query(
    `INSERT INTO device_pairing_limits AS q (operation, window_start, requests)
     VALUES ($1, clock_timestamp(), 1)
     ON CONFLICT (operation) DO UPDATE SET
       requests = CASE WHEN q.window_start <= clock_timestamp() - interval '1 minute' THEN 1 ELSE q.requests + 1 END,
       window_start = CASE WHEN q.window_start <= clock_timestamp() - interval '1 minute'
         THEN clock_timestamp() ELSE q.window_start END
     WHERE q.window_start <= clock_timestamp() - interval '1 minute' OR q.requests < $2
     RETURNING operation`,
    [operation, limit],
  );
  return result.rowCount === 1;
}

export async function startDevicePairing(previousToken?: string) {
  if (!devicePairingEnabled()) return { status: 503 } as const;
  return transaction(async (client) => {
    // A small household-wide quota bounds anonymous allocation and code churn.
    if (!(await takeQuota(client, "start", 16))) return { status: 429 } as const;
    const pollToken = randomBytes(32).toString("base64url");
    const pollHash = voiceTokenHash(pollToken);
    await setPairingProof(client, "poll_hash", pollHash);
    await client.query("SELECT public.sammy_expire_pairings()");
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const code = String(randomInt(1_000_000)).padStart(6, "0");
      const assigned = await client.query<{ id: string; expires_at: Date }>(
        `INSERT INTO device_pairings (code_hash, poll_hash, previous_token_hash) VALUES ($1,$2,$3)
         ON CONFLICT (code_hash) DO NOTHING RETURNING id, expires_at`,
        [codeHash(code), pollHash, previousToken ? voiceTokenHash(previousToken) : null],
      );
      const pairing = assigned.rows[0];
      if (pairing)
        return { status: 201, id: pairing.id, code, pollToken, expiresAt: pairing.expires_at } as const;
    }
    return { status: 503 } as const;
  });
}

export async function approvePairing(userId: string, profileId: string, code: string) {
  if (!uuid.test(profileId) || !pairingCode.test(code)) return "pair-invalid";
  if (!devicePairingEnabled()) return "pair-unavailable";

  return transaction(async (client) => {
    await setProfileScope(client, profileId, userId);
    if (
      !(
        await client.query("SELECT 1 FROM profiles WHERE id=$1 AND public.sammy_admin_of(household_id)", [
          profileId,
        ])
      ).rowCount
    )
      return "pair-unavailable";
    if (!(await lockProfile(client, userId, profileId)).allow_devices) return "pair-unavailable";
    if (!(await takeQuota(client, "approve", 6))) return "pair-unavailable";
    await setPairingProof(client, "code_hash", codeHash(code));
    const result = await client.query(
      `UPDATE device_pairings SET profile_id = $2, approved_by = $3
       WHERE code_hash = $1 AND profile_id IS NULL AND expires_at > clock_timestamp() RETURNING id`,
      [codeHash(code), profileId, userId],
    );
    return result.rowCount === 1 ? "pair-approved" : "pair-invalid";
  });
}

type PairingScope = { profile_id: string | null; approved_by: string | null; live: boolean };

export async function claimDevicePairing(id: string, pollToken: string) {
  if (!devicePairingEnabled()) return { status: 410 } as const;
  if (!uuid.test(id) || !pollCredential.test(pollToken)) return { status: 404 } as const;
  const hash = voiceTokenHash(pollToken);

  return transaction(async (client) => {
    await setPairingProof(client, "poll_hash", hash);
    const scope = await client.query<PairingScope>(
      "SELECT profile_id, approved_by, expires_at > clock_timestamp() AS live FROM device_pairings WHERE id = $1 AND poll_hash = $2",
      [id, hash],
    );
    const pairing = scope.rows[0];
    if (!pairing) return { status: 404 } as const;

    if (!pairing.profile_id) {
      if (!pairing.live) return { status: 410 } as const;
      const poll = await client.query(
        `UPDATE device_pairings SET last_pending_poll_at = clock_timestamp()
         WHERE id = $1 AND profile_id IS NULL AND expires_at > clock_timestamp()
         AND (last_pending_poll_at IS NULL OR last_pending_poll_at <= clock_timestamp() - interval '1 second')`,
        [id],
      );
      // An approval during this read becomes visible on the next request.
      return poll.rowCount === 1 ? ({ status: 202 } as const) : ({ status: 429 } as const);
    }

    const profileId = pairing.profile_id;
    if (!pairing.approved_by) return { status: 410 } as const;
    await setProfileScope(client, profileId, pairing.approved_by);
    // Approval, claim, and revocation all lock the owning profile before its dependent rows.
    const {
      rows: [permissions],
    } = await client.query(
      `SELECT public.sammy_household_models() AS models, ${enrollmentColumns}
       FROM profiles WHERE id=$1 AND public.sammy_admin_of(household_id) AND allow_devices FOR UPDATE`,
      [profileId],
    );
    if (!permissions || !installation(permissions.models, permissions).pairing.ready)
      return { status: 410 } as const;
    const result = await client.query<{
      binding_id: string | null;
      previous_token_hash: Buffer | null;
      allow_location: boolean;
      name: string;
      live: boolean;
      retryable: boolean;
    }>(
      `SELECT p.binding_id, p.previous_token_hash, p.allow_location, f.name, p.expires_at > clock_timestamp() AS live,
         p.claimed_at > clock_timestamp() - interval '2 minutes' AS retryable
       FROM device_pairings p JOIN profiles f ON f.id = p.profile_id
       JOIN memberships m ON m.household_id = f.household_id AND m.user_id = p.approved_by AND m.role = 'owner'
       WHERE f.allow_devices AND p.id = $1 AND p.poll_hash = $2 AND p.profile_id = $3 FOR UPDATE OF p`,
      [id, hash, profileId],
    );
    const current = result.rows[0];
    if (!current) return { status: 410 } as const;

    if (current.binding_id) {
      if (!current.retryable) return { status: 410 } as const;
      const binding = await client.query<{ expires_at: Date }>(
        `SELECT expires_at FROM voice_bindings WHERE id = $1 AND profile_id = $2
         AND revoked_at IS NULL AND expires_at > clock_timestamp()`,
        [current.binding_id, profileId],
      );
      if (!binding.rowCount) return { status: 410 } as const;
      return {
        status: 200,
        profileName: current.name,
        token: deviceToken(pollToken, id),
        expiresAt: binding.rows[0].expires_at,
      } as const;
    }

    if (!current.live) return { status: 410 } as const;
    const conversation = await client.query<{ id: string }>(
      "SELECT id FROM conversations WHERE profile_id=$1 AND is_main",
      [profileId],
    );
    const token = deviceToken(pollToken, id);
    const assigned = await client.query<{ id: string; expires_at: Date }>(
      `INSERT INTO voice_bindings (profile_id, conversation_id, token_hash, allow_location, expires_at)
       VALUES ($1,$2,$3,$4,clock_timestamp() + interval '90 days') RETURNING id, expires_at`,
      [profileId, conversation.rows[0].id, voiceTokenHash(token), current.allow_location],
    );
    const binding = assigned.rows[0];
    await client.query(
      "UPDATE device_pairings SET binding_id = $2, claimed_at = clock_timestamp() WHERE id = $1",
      [id, binding.id],
    );
    if (current.previous_token_hash && (await setDeviceScope(client, current.previous_token_hash))) {
      await client.query(
        "UPDATE voice_bindings SET revoked_at = clock_timestamp() WHERE token_hash = $1 AND revoked_at IS NULL",
        [current.previous_token_hash],
      );
    }
    return { status: 200, profileName: current.name, token, expiresAt: binding.expires_at } as const;
  });
}

export async function listOwnerVoiceBindings(userId: string, profileId: string) {
  const result = await scopedDb(profileId, userId).query<{
    id: string;
    conversation_id: string;
    expires_at: Date;
    revoked_at: Date | null;
    label: string | null;
    last_used_at: Date | null;
  }>(
    `SELECT b.id, b.conversation_id, b.expires_at, b.revoked_at, b.label, b.last_used_at
     FROM voice_bindings b JOIN profiles p ON p.id = b.profile_id
     JOIN memberships m ON m.household_id = p.household_id
     WHERE b.profile_id = $1 AND m.user_id = $2 AND m.role = 'owner'
     ORDER BY b.expires_at DESC LIMIT 50`,
    [profileId, userId],
  );
  return result.rows;
}

export async function revokeOwnerVoiceBinding(userId: string, bindingId: string) {
  if (!uuid.test(bindingId)) return false;
  return transaction(async (client) => {
    await setProfileScope(client, "", userId);
    await client.query("SELECT set_config('sammy.lookup_binding',$1,true)", [bindingId]);
    const scope = await client.query<{ profile_id: string }>(
      `SELECT b.profile_id FROM voice_bindings b JOIN profiles p ON p.id = b.profile_id
       JOIN memberships m ON m.household_id = p.household_id
       WHERE b.id = $1 AND m.user_id = $2 AND m.role = 'owner'`,
      [bindingId, userId],
    );
    if (!scope.rowCount) return null;
    const profileId = scope.rows[0].profile_id;
    await lockProfile(client, userId, profileId);
    const binding = await client.query(
      `UPDATE voice_bindings SET revoked_at = COALESCE(revoked_at, clock_timestamp())
       WHERE id = $1 AND profile_id = $2 RETURNING id`,
      [bindingId, profileId],
    );
    if (!binding.rowCount) return null;
    await client.query(
      "UPDATE voice_attempts SET state = 'cancelled' WHERE binding_id = $1 AND state IN ('transcribing','dispatched')",
      [bindingId],
    );
    await client.query(
      `UPDATE turns t SET status = 'cancelled' FROM voice_attempts a
       WHERE t.voice_attempt_id = a.id AND a.binding_id = $1 AND t.profile_id = $2
       AND t.status IN ('pending','running')`,
      [bindingId, profileId],
    );
    return true;
  });
}
