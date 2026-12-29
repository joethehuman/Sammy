import type { PoolClient } from "pg";

// Operators set conservative per-call reservations for their own provider plans.
// Reservations survive a crash and include attempts which end without a result.
export async function reserveProjectSpend(client: PoolClient, turn: string, capability: "web" | "image") {
  const budget = process.env.SAMMY_PROJECT_BUDGET_USD;
  if (!budget?.trim()) return true;
  const cost =
    capability === "web" ? process.env.SAMMY_PROJECT_WEB_CALL_USD : process.env.SAMMY_PROJECT_IMAGE_CALL_USD;
  const amount = Number(cost);
  const limit = Number(budget);
  if (!cost?.trim() || !Number.isFinite(amount) || amount < 0 || !Number.isFinite(limit) || limit < 0)
    return false;
  return !!(
    await client.query(
      "UPDATE turns SET project_reserved_usd=project_reserved_usd+$2 WHERE id=$1 AND project_reserved_usd+$2<=$3",
      [turn, amount, limit],
    )
  ).rowCount;
}
