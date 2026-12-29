// Create a private Unix-socket cluster. Never inherit an application connection,
// operator password, provider key, Node preload, pg_service or .env file.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { suites, fixtureFile } from "../test-index.mjs";
import { compareSchemas, fingerprint } from "./compare.ts";

const fixtures = new Set(
  process.argv.slice(2).flatMap((flag) => {
    const names = suites.get(flag);
    if (!names) throw new Error("Available checks include " + [...suites.keys()].join(", ") + ".");
    return names;
  }),
);

const root = fileURLToPath(new URL("../../", import.meta.url));
const work = mkdtempSync(join(tmpdir(), "sammy-db-"));
const data = join(work, "data"),
  previous = join(work, "previous");
const random = () => randomBytes(32).toString("hex");
const email = "owner@example.test",
  password = random();
const schemaOwner = "audit_owner",
  runtime = "audit_runtime";
const env = {
  NODE_ENV: "test" as const,
  PATH: process.env.PATH,
  LC_ALL: "C",
  HOME: work,
  TMPDIR: work,
  PGHOST: work,
  PGPORT: "5432",
  PGUSER: "postgres",
  PGDATABASE: "postgres",
  BETTER_AUTH_URL: "http://127.0.0.1",
  BETTER_AUTH_SECRET: random(),
};
function run(cmd: string, args: string[], settings: Record<string, string> = {}, cwd = root) {
  return execFileSync(cmd, args, {
    cwd,
    env: { ...env, ...settings },
    stdio: "pipe",
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
  }).trim();
}

function sql(database: string, query: string, user = schemaOwner) {
  return run("psql", ["-XqAt", "-v", "ON_ERROR_STOP=1", "-U", user, "-d", database, "-c", query]);
}
function app(
  script: string,
  database: string,
  user: string,
  settings: Record<string, string> = {},
  cwd = root,
) {
  const url = new URL("postgresql://" + user + "@localhost/" + database);
  url.searchParams.set("host", work);
  return run(
    process.execPath,
    [
      "--import",
      join(root, "scripts/fixtures/reject-unmocked-fetch.cjs"),
      "--experimental-strip-types",
      "scripts/" + script,
    ],
    {
      PGDATABASE: database,
      PGUSER: user,
      DATABASE_URL: url.toString(),
      ...settings,
    },
    cwd,
  );
}
function migrate(database: string, role = runtime, cwd = root) {
  return app("migrate.ts", database, schemaOwner, { RUNTIME_DB_ROLE: role }, cwd);
}
function setup(database: string, cwd = root, owner = email, secret = password) {
  return app(
    "setup.ts",
    database,
    schemaOwner,
    { RUNTIME_DB_ROLE: runtime, OWNER_EMAIL: owner, OWNER_PASSWORD: secret },
    cwd,
  );
}
function schema(database: string) {
  return run("pg_dump", ["-U", schemaOwner, "-d", database, "--schema-only", "--no-tablespaces"]);
}

// Stage only the public baseline and its matching grants. This exercises the
// normal migration runner without exposing an option to skip files on a live DB.
function stageBaseline() {
  mkdirSync(previous);
  for (const dir of ["scripts", "db", "infra"]) mkdirSync(join(previous, dir));
  for (const dir of ["lib", "node_modules"]) symlinkSync(join(root, dir), join(previous, dir), "dir");
  for (const file of [
    "package.json",
    "scripts/setup.ts",
    "scripts/owner-secret.ts",
    "scripts/migrations.ts",
    "scripts/migrate.ts",
    "db/001_baseline.sql",
    "infra/runtime-grants.sql",
  ]) {
    copyFileSync(join(root, file), join(previous, file));
  }
}

function expectFailure(invoke: () => string, message: RegExp) {
  assert.throws(invoke, (error: { stderr?: string }) => message.test(error.stderr ?? ""));
}

function runFixture(name: string, restored?: string) {
  const database = restored ?? "check_" + random().slice(0, 12);
  if (!restored) {
    run("createdb", ["-O", schemaOwner, database]);
    migrate(database);
  }
  const file = fixtureFile(name);
  const result = run(
    process.execPath,
    [
      "--import",
      "./scripts/fixtures/reject-unmocked-fetch.cjs",
      "--import",
      "tsx",
      "scripts/" + file,
      ...(name === "memory-latency" ? ["--pairs=2", "--history=100", "--mode=active"] : []),
    ],
    {
      PGUSER: runtime,
      PGDATABASE: database,
      SAMMY_TEST_DB_OWNER: schemaOwner,
      SAMMY_TEST_SIGNUP: "1",
      ...(name.startsWith("google-") && { SAMMY_GOOGLE_FIXTURE: "1" }),
    },
  );
  const summaries = result
    .split("\n")
    .filter((line) => line.startsWith("Passed ") || /^# (pass|fail) \d+/.test(line));
  if (name === "memory-latency") {
    for (const row of result.split("\n").filter((line) => line.startsWith('{"result":"timing"')))
      console.log(name, row);
    return;
  }
  console.log(name, summaries.length ? summaries.join("\n") : result.split("\n").at(-1));
}

function pairedRestore() {
  const staged = join(work, "staged"),
    archive = join(work, "backup"),
    restored = join(work, "media");
  const profile = sql("upgrade", "SELECT id FROM profiles ORDER BY id LIMIT 1");
  const pdf = randomUUID(),
    image = randomUUID(),
    copy = randomUUID();
  const prefix = "sammy/" + profile + "/";
  const keys = [
    prefix + pdf + ".pdf",
    prefix + image + "-" + randomUUID() + ".webp",
    prefix + randomUUID() + ".pdf",
  ];
  const bytes = keys.map(() => randomBytes(128));
  mkdirSync(join(staged, prefix), { recursive: true });
  sql(
    "upgrade",
    `INSERT INTO family_items (id,profile_id,kind,title,media_object_key) VALUES
    ('${pdf}', '${profile}', 'pdf', 'Generated PDF', NULL),
    ('${image}', '${profile}', 'image', 'Artwork', '${keys[1]}'),
    ('${copy}', '${profile}', 'pdf', 'Copied PDF', '${keys[2]}')`,
  );
  let checksum: string | undefined;
  const backup = (...args: string[]) =>
    run(process.execPath, ["--experimental-strip-types", "scripts/database/backup.ts", ...args], {
      PGUSER: schemaOwner,
      SAMMY_DATABASE_CREATOR: "postgres",
      ...(checksum && { SAMMY_BACKUP_SHA256: checksum }),
    });
  expectFailure(() => backup("save", "upgrade", staged, join(work, "incomplete")), /missing or unreadable/);
  for (const key of keys) symlinkSync(join(staged, "another-file"), join(staged, key));
  expectFailure(() => backup("save", "upgrade", staged, join(work, "linked")), /Refusing a link/);
  for (const key of keys) rmSync(join(staged, key));
  keys.forEach((key, i) => writeFileSync(join(staged, key), bytes[i]));
  writeFileSync(join(staged, prefix, "unrelated.txt"), "Excluded");
  const receipt = backup("save", "upgrade", staged, archive);
  assert.match(receipt, /excludes removed-reply review records/);
  assert.equal(sql("upgrade", "SELECT count(*) FROM reply_reviews"), "1");
  checksum = "wrong";
  expectFailure(() => backup("verify", archive), /trusted checksum/);
  checksum = receipt.match(/[a-f0-9]{64}$/)?.[0];
  assert.ok(checksum);
  expectFailure(() => backup("save", "upgrade", staged, archive), /must be new/);
  expectFailure(() => backup("restore", archive, "restored", staged), /must be new/);
  expectFailure(() => backup("restore", archive, "fresh", join(work, "collision")), /createdb failed/);
  const object = join(archive, "objects", keys[1]);
  const dump = join(archive, "database.dump");
  const dataEntry = /TABLE DATA public reply_reviews\b/;
  assert.doesNotMatch(run("pg_restore", ["--list", dump]), dataEntry);
  const length = readFileSync(dump).length;
  appendFileSync(dump, "damaged");
  expectFailure(() => backup("verify", archive), /Database archive checksum mismatch/);
  truncateSync(dump, length);
  appendFileSync(object, "damaged");
  expectFailure(() => backup("restore", archive, "restored", restored), /checksum mismatch/);
  writeFileSync(object, bytes[1]);
  assert.equal(sql("postgres", "SELECT count(*) FROM pg_database WHERE datname='restored'", "postgres"), "0");
  assert.equal(existsSync(restored), false);
  backup("verify", archive);
  backup("restore", archive, "restored", restored);
  keys.forEach((key, i) => assert.deepEqual(readFileSync(join(restored, key)), bytes[i]));
  assert.equal(existsSync(join(restored, prefix, "unrelated.txt")), false);
  assert.equal(sql("restored", "SELECT count(*) FROM family_items WHERE status='ready'"), "3");
  // Simulate a previous backup tool that included review rows, exclusively
  // inside this synthetic cluster. Exercise the same verified restore path.
  const legacy = join(work, "previous-backup");
  cpSync(archive, legacy, { recursive: true });
  const legacyDump = join(legacy, "database.dump"),
    manifest = join(legacy, "manifest.json");
  run("pg_dump", ["-U", schemaOwner, "-d", "upgrade", "-Fc", "-f", legacyDump]);
  assert.match(run("pg_restore", ["--list", legacyDump]), dataEntry);
  const hash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
  const pair = JSON.parse(readFileSync(manifest, "utf8"));
  writeFileSync(manifest, JSON.stringify({ ...pair, database: hash(legacyDump) }));
  checksum = hash(manifest);
  backup("restore", legacy, "older_archive", join(work, "previous-media"));
  for (const database of ["restored", "older_archive"]) {
    assert.equal(sql(database, "SELECT count(*) FROM reply_reviews"), "0");
    assert.equal(sql(database, "SELECT reply_review_days FROM households"), "7");
    assert.equal(
      sql(
        database,
        "SELECT count(*) FROM turns WHERE answer='Response removed.' AND reply_withdrawn_at IS NOT NULL",
      ),
      "2",
    );
  }
  console.log(
    "Both backup formats preserved the 7-day setting and withdrawals without restoring archived replies.",
  );
  console.log(
    "Matched three private objects. Rejected missing files, changed bytes and destination collisions.",
  );
}

function exercise() {
  sql("postgres", "CREATE ROLE audit_owner LOGIN; CREATE ROLE audit_runtime LOGIN", "postgres");
  for (const database of ["fresh", "upgrade", "reference"]) {
    run("createdb", ["-O", schemaOwner, database]);
    sql(database, "REVOKE CREATE ON SCHEMA public FROM PUBLIC");
  }

  // A failed grant must roll back even Better Auth and the migration ledger.
  stageBaseline();
  const grants = "infra/runtime-grants.sql";
  appendFileSync(join(previous, grants), "\nSELECT 1/0;\n");
  expectFailure(() => migrate("upgrade", runtime, previous), /migration failed/i);
  assert.equal(sql("upgrade", "SELECT count(*) FROM pg_tables WHERE schemaname='public'"), "0");
  copyFileSync(join(root, grants), join(previous, grants));
  expectFailure(() => migrate("upgrade", schemaOwner), /restricted login/);
  expectFailure(() => migrate("upgrade", "postgres"), /restricted login/);
  sql("upgrade", "CREATE TABLE unrelated (id int)");
  expectFailure(() => migrate("upgrade"), /empty Sammy database/);
  sql("upgrade", "DROP TABLE unrelated");
  console.log("Rejected privileged runtime roles and a foreign schema. Failed DDL rolled back.");

  setup("fresh");
  setup("fresh", root, email, random());
  expectFailure(() => setup("fresh", root, "other@example.test"), /already has a household/);
  assert.equal(sql("fresh", "SELECT count(*) FROM memberships WHERE role='owner'"), "1");
  assert.equal(sql("fresh", "SELECT count(*) FROM profiles"), "0");
  assert.equal(sql("fresh", "SELECT reply_review_days FROM households"), "30");
  assert.equal(
    sql(
      "fresh",
      `SELECT time_zone='UTC' AND NOT (allow_web OR allow_images OR allow_workspace
    OR allow_location OR allow_weather OR allow_google OR allow_devices OR allow_dictation) FROM households`,
    ),
    "t",
  );
  app("database/credentials.ts", "fresh", runtime, { TEST_PASSWORD: password });
  sql("fresh", "INSERT INTO profiles(household_id,name) SELECT id,'New user' FROM households");
  assert.equal(
    sql(
      "fresh",
      `SELECT time_zone='UTC' AND NOT (memory_enabled OR allow_auto_memory OR
    allow_web OR allow_images OR allow_workspace OR allow_location OR allow_weather OR allow_google
    OR allow_devices OR allow_dictation) FROM profiles`,
    ),
    "t",
  );

  setup("upgrade", previous);
  const first = "db/001_baseline.sql";
  const sourceDigest = createHash("sha256")
    .update(readFileSync(join(root, first)))
    .digest("hex");
  assert.equal(sql("upgrade", "SELECT source_sha256 FROM sammy_migrations"), sourceDigest);
  appendFileSync(join(previous, first), "\n-- unreviewed change\n");
  expectFailure(() => migrate("upgrade", runtime, previous), /applied migration changed/);
  copyFileSync(join(root, first), join(previous, first));
  migrate("upgrade", runtime, previous);
  console.log("An edited migration failed before any upgrade. The original file passed.");
  console.log("Baseline schema SHA-256", fingerprint(schema("upgrade")));
  sql(
    "upgrade",
    `
    UPDATE households SET time_zone='Europe/London', allow_web=false;
    INSERT INTO profiles(household_id, name) SELECT id, 'Robin' FROM households;
    INSERT INTO profiles(household_id, name) SELECT id, 'Comet' FROM households;
    INSERT INTO family_memories(profile_id, text, source)
      SELECT id, 'I enjoy lifting kites.', 'edited' FROM profiles;
    INSERT INTO family_items(profile_id,kind,title,status,origin,job_input,lease_token,lease_until)
      SELECT id,'image','Disabled lookup','pending','web','Example',gen_random_uuid(),now()+interval '1 minute'
        FROM profiles LIMIT 1;
    INSERT INTO conversations(profile_id, project_title) SELECT id, 'Example game' FROM profiles LIMIT 1;
    INSERT INTO turns(id,profile_id,conversation_id,context_revision,question,status,answer,
      workspace_turn,project_checkpoint,project_checkpoint_status,answered_at)
      SELECT gen_random_uuid(),profile_id,id,0,'Example game','complete','Ready',true,
        decode('61726368697665','hex'),'complete',now() FROM conversations WHERE project_title IS NOT NULL;
    INSERT INTO chat_files(profile_id,turn_id,name,content,output,family_preview_approved,game_ram,game_save_revision)
      SELECT profile_id,id,'example.gbc',decode('abcd','hex'),true,true,decode('112233','hex'),1 FROM turns;
    INSERT INTO turns(id,profile_id,conversation_id,context_revision,question,status)
      SELECT gen_random_uuid(),profile_id,id,0,'Pending question','pending' FROM conversations WHERE is_main LIMIT 1;
    INSERT INTO browser_turn_jobs(profile_id, turn_id) SELECT profile_id,id FROM turns WHERE status='pending';
    INSERT INTO turns(id,profile_id,conversation_id,context_revision,question,status,answer,answered_at,reply_withdrawn_at)
      SELECT gen_random_uuid(),profile_id,id,0,'Removed example','complete','Response removed.',now(),now()
        FROM conversations WHERE is_main;
    INSERT INTO reply_reviews(id,profile_id,turn_id,source,verdict,category,detail,created_at)
      SELECT id,profile_id,id,'web','declined','intensity',decode(repeat('aa',32),'hex'),
        now() - CASE WHEN row_number() OVER (ORDER BY id)=1 THEN interval '42 days' ELSE interval '1 day' END
        FROM turns WHERE question='Removed example';`,
  );
  const sample = `SELECT jsonb_build_array(f.id, f.content, f.game_ram, f.game_save_revision, t.project_checkpoint,
      (SELECT count(*) FROM saved_versions), (SELECT turn_id FROM browser_turn_jobs))
    FROM chat_files f JOIN turns t ON t.id=f.turn_id WHERE f.name='example.gbc'`;
  const saved = sql("upgrade", sample);
  assert.equal(sql("upgrade", "SELECT count(*) FROM saved_versions"), "1");
  // Same name and bytes, different grants. Only the original selected
  // by this project at position zero has a proven saved-image link.
  sql(
    "upgrade",
    `
    INSERT INTO turns(id,profile_id,conversation_id,context_revision,question,status,answer,answered_at)
      SELECT gen_random_uuid(),profile_id,id,0,'Picture upload','complete','Ready',now()
        FROM conversations WHERE is_main AND profile_id IN (SELECT profile_id FROM chat_files);
    INSERT INTO chat_files(profile_id,turn_id,name,content)
      SELECT profile_id,id,'guide.webp',decode('0123','hex') FROM turns WHERE question='Picture upload';
    INSERT INTO turns(id,profile_id,conversation_id,context_revision,question,status,answer,answered_at,
        workspace_turn,origin_turn_id,asset_ref)
      SELECT gen_random_uuid(),f.profile_id,c.id,0,'Project copies','complete','Ready',now(),
        true,f.turn_id,'file:'||f.id FROM chat_files f JOIN conversations c ON c.profile_id=f.profile_id
        WHERE f.name='guide.webp' AND c.project_title IS NOT NULL;
    INSERT INTO chat_files(profile_id,turn_id,name,content,position)
      SELECT profile_id,id,'guide.webp',decode('0123','hex'),slot FROM turns CROSS JOIN generate_series(0,1) slot
        WHERE question='Project copies';`,
  );
  // Legacy jobs have no cached_access column yet. Keep the unrelated
  // queue entry, but stop a decision built while saved facts were available.
  sql(
    "upgrade",
    `
    INSERT INTO turns(id,profile_id,conversation_id,context_revision,question,status)
      SELECT gen_random_uuid(),profile_id,id,0,'Retired snapshot','running' FROM conversations
      WHERE is_main AND profile_id NOT IN (SELECT profile_id FROM browser_turn_jobs) LIMIT 1;
    INSERT INTO browser_turn_jobs(profile_id,turn_id,context)
      SELECT profile_id,id,'{"context":{"facts":[{"text":"Old fact"}]}}' FROM turns WHERE question='Retired snapshot';
    UPDATE profiles SET memory_enabled=false WHERE id IN
      (SELECT profile_id FROM turns WHERE question='Retired snapshot');`,
  );
  migrate("upgrade");
  migrate("upgrade");
  assert.equal(
    sql(
      "upgrade",
      "SELECT count(*) FROM family_memories WHERE NOT profile_independent AND identity_revision=0",
    ),
    "2",
  );
  assert.equal(sql("upgrade", "SELECT count(*) FROM sammy_recall_memories"), "1");
  assert.equal(sql("upgrade", "SELECT reply_review_days FROM households"), "90");
  assert.equal(
    sql("upgrade", "SELECT count(*) FROM reply_reviews WHERE expires_at=created_at+interval '2160 hours'"),
    "2",
  );
  sql("upgrade", "UPDATE households SET reply_review_days=7");
  assert.equal(
    sql("upgrade", "SELECT count(*) FROM reply_reviews WHERE expires_at=created_at+interval '168 hours'"),
    "1",
  );
  assert.equal(sql("upgrade", "SELECT status FROM turns WHERE question='Retired snapshot'"), "cancelled");
  const artwork = `SELECT count(*)=3 AND count(*) FILTER (WHERE requires_images)=1 AND
      bool_or(requires_images AND checkpoint_images AND position=0 AND t.question='Project copies')
    FROM chat_files f JOIN turns t ON t.id=f.turn_id WHERE f.name='guide.webp'`;
  assert.equal(sql("upgrade", artwork), "t");
  assert.equal(sql("upgrade", sample), saved);
  assert.equal(
    sql(
      "upgrade",
      `SELECT status='failed' AND media_failure='cancelled' AND job_input IS NULL
    AND lease_token IS NULL AND lease_until IS NULL FROM family_items WHERE title='Disabled lookup'`,
    ),
    "t",
  );
  assert.equal(
    sql(
      "upgrade",
      `SELECT count(*) FROM profiles p JOIN households h ON h.id=p.household_id
    WHERE h.time_zone='Europe/London' AND p.allow_images AND p.allow_workspace AND NOT p.allow_web
      AND NOT p.allow_google AND NOT p.allow_devices`,
    ),
    "2",
  );
  compareSchemas(schema("fresh"), schema("upgrade"));
  expectFailure(() => migrate("upgrade", runtime, previous), /history does not match/);
  console.log("Fresh and upgraded schemas match. Profiles, queued work, version, file and game save survived.");

  // PostgreSQL may flatten a BETWEEN or row comparison when re-reading its
  // own DDL. Round-trip the independent fresh schema through the same tools.
  const reference = join(work, "fresh.dump");
  run("pg_dump", ["-U", schemaOwner, "-d", "fresh", "--schema-only", "-Fc", "-f", reference]);
  run("pg_restore", ["-U", schemaOwner, "-d", "reference", "--single-transaction", "--no-owner", reference]);
  pairedRestore();
  compareSchemas(schema("reference"), schema("restored"));
  assert.equal(sql("restored", sample), sql("upgrade", sample));
  assert.equal(sql("restored", artwork), "t");
  assert.equal(sql("restored", "SELECT count(*) FROM conversations WHERE is_main"), "2");
  sql(
    "restored",
    `REVOKE INSERT ON saved_versions FROM audit_runtime;
    REVOKE SELECT ON sammy_recall_memories FROM audit_runtime;
    GRANT UPDATE(identity_revision) ON profiles TO audit_runtime;
    REVOKE UPDATE(age_band,google_consent_id) ON profiles FROM audit_runtime;
    GRANT UPDATE (guidance) ON instruction_revisions TO audit_runtime;
    GRANT UPDATE (family_preview_approved) ON chat_files TO audit_runtime`,
  );
  migrate("restored");
  assert.equal(
    sql(
      "restored",
      `SELECT NOT has_column_privilege('audit_runtime','instruction_revisions','guidance','UPDATE')
    AND has_column_privilege('audit_runtime','instruction_revisions','guidance','INSERT')
    AND has_column_privilege('audit_runtime','profiles','google_consent_id','UPDATE')
    AND NOT has_column_privilege('audit_runtime','profiles','identity_revision','UPDATE')
    AND has_table_privilege('audit_runtime','sammy_recall_memories','SELECT')
    AND has_function_privilege('audit_runtime','sammy_claim_speech_review(uuid)','EXECUTE')`,
    ),
    "t",
  );
  compareSchemas(schema("reference"), schema("restored"));
  runFixture("profile-rls", "restored");
  app("database/credentials.ts", "restored", runtime, { TEST_PASSWORD: password });
  const replacement = random();
  app("database/credentials.ts", "restored", schemaOwner, { TEST_REPLACEMENT: replacement });
  app("database/credentials.ts", "restored", runtime, { TEST_PASSWORD: replacement });
  console.log(
    "Restored the backup and repaired grants. Owner recovery revoked sessions and the new password worked.",
  );
  for (const name of fixtures) runFixture(name);
}

try {
  if (/[,'\\\r\n]/.test(work)) throw new Error("Use a simple local TMPDIR for the Unix socket.");
  if (Buffer.byteLength(join(work, ".s.PGSQL.5432")) >= 104)
    throw new Error("Set TMPDIR to a shorter directory.");
  run("initdb", [
    "-D",
    data,
    "-U",
    "postgres",
    "--encoding=UTF8",
    "--no-locale",
    "--auth-local=trust",
    "--auth-host=reject",
  ]);
  appendFileSync(
    join(data, "postgresql.conf"),
    `
listen_addresses = ''
unix_socket_directories = '${work}'
unix_socket_permissions = 0700
`,
  );
  run("pg_ctl", ["-w", "-D", data, "-l", join(work, "postgres.log"), "start"]);
  try {
    exercise();
  } finally {
    run("pg_ctl", ["-w", "-D", data, "-m", "fast", "stop"]);
  }
} finally {
  // Keep an active cluster intact if a shutdown or startup command timed out.
  if (!existsSync(join(data, "postmaster.pid"))) rmSync(work, { recursive: true, force: true });
}
