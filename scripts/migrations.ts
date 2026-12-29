import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { getMigrations } from "better-auth/db/migration";
import type { PoolClient } from "pg";
import { getAuth } from "../lib/auth.ts";
import { databaseConfigured, transaction } from "../lib/db.ts";

// Only these messages are safe to show in setup logs. A driver error can contain
// connection details, query parameters, or the contents of a rejected row.
export class MigrationError extends Error {}

const directory = new URL("../db/", import.meta.url);

async function checkRoles(client: PoolClient, runtime: string) {
  const {
    rows: [roles],
  } = await client.query<{
    supported: boolean;
    canMigrate: boolean;
    restricted: boolean;
    identifier: string;
  }>(
    `
    SELECT current_setting('server_version_num')::int >= 150000 AS supported,
      current_schema() = 'public' AND has_schema_privilege('public', 'CREATE') AS "canMigrate",
      r.rolcanlogin AND NOT (r.rolsuper OR r.rolbypassrls OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication
        OR has_schema_privilege(r.oid, 'public', 'CREATE')
        OR pg_has_role(r.oid, current_user, 'MEMBER')
        OR pg_has_role(r.oid, 'pg_read_all_data', 'MEMBER')
        OR pg_has_role(r.oid, 'pg_write_all_data', 'MEMBER')) AS restricted,
      quote_ident(r.rolname) AS identifier
    FROM pg_roles r WHERE r.rolname::text = $1`,
    [runtime],
  );
  if (!roles) throw new MigrationError("Create a separate PostgreSQL login for RUNTIME_DB_ROLE first.");
  if (!roles.supported) throw new MigrationError("Use PostgreSQL 15 or newer.");
  if (!roles.canMigrate)
    throw new MigrationError("The migration login needs CREATE on its default schema, public.");
  if (!roles.restricted)
    throw new MigrationError("RUNTIME_DB_ROLE must be a separate, restricted login without CREATE on public.");
  return roles.identifier;
}

type Migration = { name: string; sql: string; digest: string };

async function appliedCount(client: PoolClient, files: Migration[]) {
  const {
    rows: [entry],
  } = await client.query(`
    SELECT pg_get_userbyid(relowner) = current_user AS owned FROM pg_class
    WHERE oid = to_regclass('public.sammy_migrations') AND relkind = 'r'`);
  if (!entry) {
    const { rowCount } = await client.query(`
      SELECT FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace
        AND c.relkind IN ('r','p','v','m','f','S')
        AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid = 'pg_class'::regclass
          AND d.objid = c.oid AND d.deptype = 'e') LIMIT 1`);
    if (rowCount) throw new MigrationError("First setup requires an empty Sammy database.");
    await client.query(
      "CREATE TABLE public.sammy_migrations (name text PRIMARY KEY, source_sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    return 0;
  }
  if (!entry.owned) throw new MigrationError("Connect as the owner of the Sammy schema.");
  const { rows } = await client.query<{ name: string; source_sha256: string }>(
    "SELECT name,source_sha256 FROM public.sammy_migrations ORDER BY name",
  );
  if (!rows.length || rows.some(({ name }, i) => files[i]?.name !== name)) {
    throw new MigrationError(
      "Migration history does not match this release. Check the database and source version.",
    );
  }
  const changed = rows.find((row, i) => row.source_sha256 !== files[i].digest);
  if (changed)
    throw new MigrationError(
      `An applied migration changed (${changed.name}). Restore the original file and put changes in a new migration.`,
    );
  return rows.length;
}

export async function migrate() {
  const runtime = process.env.RUNTIME_DB_ROLE;
  if (!databaseConfigured()) throw new MigrationError("Configure a migration database connection first.");
  if (!runtime) throw new MigrationError("Set RUNTIME_DB_ROLE to a separate, restricted PostgreSQL login.");
  const files = (await readdir(directory)).filter((name) => name.endsWith(".sql")).sort();
  if (
    files[0] !== "001_baseline.sql" ||
    files.some((name, i) => !/^\d{3}_[a-z0-9_]+\.sql$/.test(name) || Number(name.slice(0, 3)) !== i + 1)
  ) {
    throw new MigrationError(
      "Expected a complete sequence of numbered SQL migrations starting at 001_baseline.sql.",
    );
  }

  // Hash the same bytes we execute. Never reread a file after the history check.
  const migrations = await Promise.all(
    files.map(async (name) => {
      const content = await readFile(new URL(name, directory));
      return {
        name,
        sql: new TextDecoder("utf-8", { fatal: true }).decode(content),
        digest: createHash("sha256").update(content).digest("hex"),
      };
    }),
  );
  return transaction(async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(42018)");
    const identifier = await checkRoles(client, runtime);
    const applied = await appliedCount(client, migrations);
    // Better Auth plans against the committed schema using its own pool connection.
    // Execute the generated SQL here so an error also rolls back the auth tables.
    const auth = await getMigrations(getAuth().options);
    if (auth.schemaProblems.length)
      throw new MigrationError("Better Auth found an incompatible database schema.");
    await client.query(await auth.compileMigrations());
    for (const { name, sql, digest } of migrations.slice(applied)) {
      await client.query(sql);
      await client.query("INSERT INTO public.sammy_migrations(name,source_sha256) VALUES ($1,$2)", [
        name,
        digest,
      ]);
    }

    // Reapply grants on every run to repair missing permissions after a restore.
    const grants = ["runtime-grants.sql"];
    if (files.includes("002_household.sql")) grants.push("settings-grants.sql");
    for (const name of grants) {
      const sql = await readFile(new URL("../infra/" + name, import.meta.url), "utf8");
      // quote_ident handles SQL identifiers. A callback keeps dollar signs literal.
      await client.query(sql.replaceAll(':"runtime_role"', () => identifier));
    }
    return files.at(-1)!;
  });
}
