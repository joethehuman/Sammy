import { Pool, type PoolClient } from "pg";

const connectionString = process.env.DATABASE_URL;
const ca = process.env.DATABASE_CA;
if (connectionString && ca) {
  const { searchParams } = new URL(connectionString);
  for (const override of ["sslmode", "sslcert", "sslkey", "sslrootcert", "ssl"]) {
    if (searchParams.has(override)) throw new Error("Use DATABASE_CA without URL SSL parameters.");
  }
}

export const databasePoolOptions = { connectionString, ssl: ca ? { ca, rejectUnauthorized: true } : undefined };
// App Platform reaches the database through a VPC NAT that silently expires
// idle connections after a few minutes. Keepalives keep pooled sockets alive,
// and every wait is bounded so a dead socket fails instead of hanging.
export const runtimePoolOptions = {
  ...databasePoolOptions,
  keepAlive: true,
  keepAliveInitialDelayMillis: 10_000,
  connectionTimeoutMillis: 5_000,
  idleTimeoutMillis: 30_000,
  statement_timeout: 30_000,
  query_timeout: 35_000,
  idle_in_transaction_session_timeout: 60_000,
};
export const db = new Pool(runtimePoolOptions);
// An idle client can lose its socket. Without a listener the pool's error event
// would crash the process; the pool discards that client and opens a new one.
db.on("error", () => console.warn("Database pool discarded a broken idle connection"));

export function databaseConfigured() {
  return Boolean(connectionString || (process.env.PGHOST && process.env.PGDATABASE));
}

export async function transaction<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  let broken = false;
  try {
    await client.query("BEGIN");
    const result = await run(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {
      broken = true;
    });
    throw error;
  } finally {
    client.release(broken);
  }
}
