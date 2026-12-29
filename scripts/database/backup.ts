// Local database + staged private media only. This tool never contacts an
// object store, reads an application environment file or starts a worker.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  constants,
  copyFileSync,
  createReadStream,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";

type Pair = {
  format: 1;
  created: string;
  owner: string;
  migrations: string[];
  database: string;
  objects: { key: string; sha256: string }[];
};

const root = realpathSync(fileURLToPath(new URL("../../", import.meta.url)));
const { PGHOST, PGPORT = "5432", PGUSER, PGPASSFILE, SAMMY_DATABASE_CREATOR } = process.env;
const uuid = "[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}";
const mediaKey = new RegExp("^sammy/" + uuid + "/" + uuid + "(-" + uuid + ")?[.](webp|pdf)$");
const databaseName = /^[a-z_][a-z0-9_]{0,62}$/;
class BackupError extends Error {}
function check(value: unknown, message: string): asserts value {
  if (!value) throw new BackupError(message);
}

function postgres(database: string) {
  check(
    PGHOST?.startsWith("/") && !/[,\r\n]/.test(PGHOST) && statSync(PGHOST).isDirectory(),
    "Set PGHOST to a local PostgreSQL Unix socket directory.",
  );
  check(
    PGUSER && /^\d{1,5}$/.test(PGPORT) && Number(PGPORT) > 0 && Number(PGPORT) <= 65535,
    "Set PGUSER to the schema owner and check PGPORT.",
  );
  check(databaseName.test(database), "Use a simple lowercase database name.");
  return new Client({
    host: PGHOST,
    port: Number(PGPORT),
    database,
    user: PGUSER,
    ssl: false,
    connectionTimeoutMillis: 5000,
  });
}

function tool(name: string, args: string[], user = PGUSER) {
  // Pass libpq an explicit local environment. No URL, password or auth key
  // is included in the arguments or forwarded from the application.
  try {
    execFileSync(name, ["--no-password", ...args], {
      stdio: "pipe",
      env: {
        NODE_ENV: "production",
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        PGHOST,
        PGPORT,
        PGUSER: user,
        PGPASSFILE,
      },
    });
  } catch {
    throw new BackupError(
      name + " failed. Check the local PostgreSQL tools, roles, authentication and free space.",
    );
  }
}

function newDirectory(destination: string) {
  const path = resolve(destination);
  const parent = realpathSync(dirname(path));
  check(parent !== root && !parent.startsWith(root + sep), "Store private data outside the checkout.");
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch {
    throw new BackupError("The output directory must be new and its parent writable.");
  }
}

function regularFile(base: string, filename: string) {
  let path = base;
  try {
    for (const part of filename.split("/")) {
      check(lstatSync(path).isDirectory(), "Refusing a link or non-directory in the object tree.");
      path = join(path, part);
    }
    check(lstatSync(path).isFile(), "Refusing a link or special file.");
    return path;
  } catch (error) {
    if (error instanceof BackupError) throw error;
    throw new BackupError("A required file is missing or unreadable. Check the staged snapshot.");
  }
}

async function digest(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function copyObject(source: string, destination: string, key: string) {
  check(mediaKey.test(key), "Invalid media key.");
  const file = regularFile(source, key),
    output = join(destination, key);
  check(lstatSync(file).size > 0, "An empty private object cannot be restored.");
  mkdirSync(dirname(output), { recursive: true, mode: 0o700 });
  copyFileSync(file, output, constants.COPYFILE_EXCL);
  chmodSync(output, 0o600);
  return digest(output);
}

async function inventory(client: Client) {
  const {
    rows: [owner],
  } = await client.query(`
    SELECT r.rolname AS name FROM pg_class c JOIN pg_roles r ON r.oid=c.relowner
    WHERE c.oid='public.sammy_migrations'::regclass AND r.rolname=current_user
      AND NOT r.rolsuper AND NOT r.rolbypassrls`);
  check(owner, "Use the migration owner of the dedicated Sammy database.");
  const history = await client.query<{ name: string }>(
    "SELECT name FROM public.sammy_migrations ORDER BY name",
  );
  const migrations = history.rows.map((row) => row.name);
  check(migrations[0] === "001_baseline.sql", "Unrecognized migration history.");

  // Match family-media-storage.ts, including records without an explicit key.
  const items = await client.query<{
    profile_id: string;
    id: string;
    kind: "image" | "pdf";
    media_object_key: string | null;
  }>(`
    SELECT profile_id,id,kind,media_object_key FROM public.family_items
    WHERE status='ready' AND kind IN ('image','pdf')`);
  const keys = new Set<string>();
  for (const item of items.rows) {
    const prefix = "sammy/" + item.profile_id + "/",
      extension = item.kind === "pdf" ? ".pdf" : ".webp";
    const key = item.media_object_key ?? prefix + item.id + extension;
    check(
      mediaKey.test(key) && key.startsWith(prefix) && key.endsWith(extension),
      "A media key does not match its owning profile or content type.",
    );
    keys.add(key);
  }
  return { owner: owner.name as string, migrations, keys: [...keys].sort() };
}

async function save(database: string, source: string, archive: string) {
  console.log(
    "This backup excludes removed-reply review records and individual feedback. The household retention setting is preserved.",
  );
  const client = postgres(database);
  check(lstatSync(source).isDirectory(), "Stage the private objects in a local directory.");
  await client.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const { owner, migrations, keys } = await inventory(client);
    const {
      rows: [row],
    } = await client.query("SELECT pg_export_snapshot() AS snapshot");
    newDirectory(archive);
    const dump = join(archive, "database.dump");
    tool("pg_dump", [
      "--format=custom",
      "--exclude-table-data=public.reply_reviews",
      "--snapshot=" + row.snapshot,
      "--file",
      dump,
      "--dbname",
      database,
    ]);
    await client.query("COMMIT");
    const pair: Pair = {
      format: 1,
      created: new Date().toISOString(),
      owner,
      migrations,
      database: await digest(dump),
      objects: [],
    };
    const objects = join(archive, "objects");
    mkdirSync(objects, { mode: 0o700 });
    for (const key of keys) pair.objects.push({ key, sha256: await copyObject(source, objects, key) });
    // A directory without a complete manifest is never accepted for restore.
    writeFileSync(join(archive, "manifest.json"), JSON.stringify(pair, null, 2) + "\n", { flag: "wx" });
  } finally {
    await client.end();
  }
}

async function verify(archive: string, expected?: string) {
  const manifest = readFileSync(regularFile(archive, "manifest.json"));
  const checksum = createHash("sha256").update(manifest).digest("hex");
  if (expected !== undefined) check(checksum === expected, "The manifest does not match the trusted checksum.");
  const pair = JSON.parse(manifest.toString("utf8")) as Pair;
  check(
    pair?.format === 1 &&
      Array.isArray(pair.migrations) &&
      pair.migrations[0] === "001_baseline.sql" &&
      Array.isArray(pair.objects) &&
      typeof pair.owner === "string",
    "Invalid backup manifest.",
  );
  check(
    (await digest(regularFile(archive, "database.dump"))) === pair.database,
    "Database archive checksum mismatch.",
  );
  const seen = new Set<string>();
  for (const entry of pair.objects) {
    check(
      typeof entry?.key === "string" && mediaKey.test(entry.key) && !seen.has(entry.key),
      "Invalid media inventory.",
    );
    seen.add(entry.key);
    const file = regularFile(archive, "objects/" + entry.key);
    check((await digest(file)) === entry.sha256, "Private object checksum mismatch.");
  }
  console.log("Verified database and", seen.size, "private objects. Manifest SHA-256", checksum);
  return pair;
}

async function restore(archive: string, database: string, destination: string) {
  console.log(
    "A restored database starts with empty removed-reply review history, including when restoring an older backup.",
  );
  const pair = await verify(archive, process.env.SAMMY_BACKUP_SHA256);
  check(pair.owner === PGUSER, "Restore as the original migration owner.");
  const client = postgres(database);
  // Exclusive directory creation and createdb both fail if the name exists.
  // Never pass --clean, drop a database or remove a destination on failure.
  newDirectory(destination);
  tool("createdb", ["--template=template0", "--owner", pair.owner, database], SAMMY_DATABASE_CREATOR);
  tool("pg_restore", [
    "--single-transaction",
    "--no-owner",
    "--dbname",
    database,
    join(archive, "database.dump"),
  ]);
  await client.connect();
  try {
    // A legacy snapshot cannot reflect later expirations or owner deletions.
    // Only this newly created offline target is touched. Preserve the source
    // turns, approved replacements, household choice and anonymous totals.
    await client.query("TRUNCATE TABLE ONLY public.reply_reviews");
    const { migrations, keys } = await inventory(client);
    check(
      JSON.stringify(migrations) === JSON.stringify(pair.migrations) &&
        JSON.stringify(keys) === JSON.stringify(pair.objects.map((entry) => entry.key)),
      "Restored database and private object manifest do not match.",
    );
  } finally {
    await client.end();
  }
  for (const entry of pair.objects) {
    const hash = await copyObject(join(archive, "objects"), destination, entry.key);
    check(hash === entry.sha256, "Restored object checksum mismatch.");
  }
  console.log("Restored into new local targets. Keep workers offline until recovery checks are complete.");
}

process.umask(0o077);
const args = process.argv.slice(2);
try {
  if (args[0] === "save" && args.length === 4) {
    await save(args[1], args[2], args[3]);
    await verify(args[3]);
  } else if (args[0] === "verify" && args.length === 2) {
    await verify(args[1], process.env.SAMMY_BACKUP_SHA256);
  } else if (args[0] === "restore" && args.length === 4) {
    await restore(args[1], args[2], args[3]);
  } else {
    throw new BackupError(
      "Use save DATABASE STAGED_OBJECTS NEW_ARCHIVE, verify ARCHIVE, or restore ARCHIVE NEW_DATABASE NEW_OBJECTS.",
    );
  }
} catch (error) {
  console.error(
    error instanceof BackupError
      ? error.message
      : "Backup operation failed. Check local paths, database access and archive format.",
  );
  process.exitCode = 1;
}
