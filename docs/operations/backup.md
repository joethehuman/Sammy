# Back up and restore a household

A usable recovery set includes **PostgreSQL, matching private files, the matching application revision and the original keys**. A database dump alone can recover text and game progress while leaving an image or PDF unavailable.

The [local backup tool](../../scripts/database/backup.ts) uses a local PostgreSQL Unix socket and a directory containing a staged copy of private objects. It never contacts a bucket, reads an application environment file, starts Sammy or replays a queued action. Its output contains private data in plaintext. Use encrypted storage outside the checkout, limit access and apply a retention policy that accounts for deleted profiles, conversation history and review evidence.

**Removed replies are temporary.** The paired backup excludes [owner review records](../household/reviews.md), including original wording and individual feedback. The retention setting, anonymous monthly counts, ordinary conversation history, withdrawal notices and approved replacements are preserved. Even when an older archive contains review records, a paired restore clears those records in the new offline target. Keep previous archives private and expire them under your backup policy.

## What to preserve

| Material | Where it lives |
| --- | --- |
| Users, sessions, household permissions and instructions, chat, profile pictures, review preferences, job state, uploads, generated project files, checkpoints and game saves | PostgreSQL |
| Ready saved images and PDFs, including earlier versions | The private object store under `sammy/<profile-id>/`. Keep the original object names. |
| Application revision, lockfile, migration and grant files, PostgreSQL major version, database login names and recovery procedure | Your release record |
| `BETTER_AUTH_SECRET`, `SAMMY_GOOGLE_DATA_KEY` when configured, and other operator credentials and encryption material | A separately controlled recovery store |

The authentication secret also protects service grants, pairing data, billing connections and review evidence. Recover the original values before attempting to decrypt existing data. Avoid rotating them as part of a routine restore. Reauthorize integrations deliberately if keys were lost or compromised.

## Practice without household data

With the [local database prerequisites](../development/database.md) installed, run

```sh
node --experimental-strip-types scripts/database/rehearse.ts
```

This builds a separate, synthetic household and verifies a paired restore into new targets. It checks both new and legacy backups with synthetic withdrawals and a seven-day review setting. It exercises three object naming patterns with synthetic bytes, a database-backed cartridge and save, a queued job, restricted access and owner recovery. It rejects missing or changed bytes, an unexpected manifest, and attempts to reuse existing destinations. The rehearsal does not upload, download or render media through a hosted provider.

## Authenticate on the private socket

Use Bash in the matching checkout with the PostgreSQL tools on `PATH`. These examples use [the dedicated local cluster](../start/prerequisites.md#3-create-a-dedicated-local-cluster). The source socket is `$HOME/.local/share/sammy` on port `55432`. If your cluster predates the two local SCRAM rules, follow [the peer authentication instructions](../start/prerequisites.md#startup-and-ownership-problems) first.

Paste this function into your private terminal. It accepts a socket directory, a login, a database and a command. The password prompt is hidden. A temporary [PostgreSQL password file](https://www.postgresql.org/docs/15/libpq-pgpass.html) matches only that socket, port, database and login. The shell removes the owner-only file on exit. If the machine loses power, check the private socket directory for a leftover `.sammy-pass.*` file before reuse.

```bash
sammy_socket() (
  set +x
  set -eu
  umask 077
  unset DATABASE_URL DATABASE_CA PGPASSWORD PGSERVICE PGSERVICEFILE PGHOSTADDR
  export PGHOST="$1" PGUSER="$2" PGDATABASE="$3" PGPORT=55432
  shift 3
  PGPASSFILE="$(mktemp "$PGHOST/.sammy-pass.XXXXXXXX")"
  export PGPASSFILE
  trap 'rm -f "$PGPASSFILE"' EXIT
  trap 'exit 1' HUP INT TERM
  IFS= read -r -s -p "Database password for $PGUSER: " password
  printf '\n'
  {
    printf '%s' "$PGHOST" | sed 's/[:\\]/\\&/g'
    printf ':%s:%s:%s:' "$PGPORT" "$PGDATABASE" "$PGUSER"
    printf '%s\n' "$password" | sed 's/[:\\]/\\&/g'
  } > "$PGPASSFILE"
  unset password
  "$@"
)
```

The pinned Node PostgreSQL driver may print a deprecation warning about its built-in `pgpass` support. Check for a successful command and the expected receipt. Treat an authentication error or missing receipt as a failed backup.

## Make a local backup

1. Stop incoming writes and pause web, worker, device and cleanup processes. Let in-flight work settle. Keep them paused through staging and capture. Leave PostgreSQL running.
2. Set `recovery` to a private location **outside the repository**. The example uses a new directory in your home folder. Use encrypted storage and retain an independent copy away from the source machine.
3. Stage a read-only snapshot of your private media at `$recovery/staged/sammy/…` with the original keys. For a household without private media, leave the staging directory empty.

```bash
umask 077
recovery="$HOME/sammy-recovery"
mkdir -m 700 "$recovery"
mkdir -m 700 "$recovery/staged"
```

Capture the database and media into a new directory. Choose a fresh archive name for each backup. Enter the **sammy_owner database password** when prompted.

```bash
sammy_socket "$HOME/.local/share/sammy" sammy_owner sammy \
  node --experimental-strip-types scripts/database/backup.ts save \
  sammy "$recovery/staged" "$recovery/household-01"
```

The tool exports a repeatable-read snapshot, passes that snapshot to `pg_dump` and pairs the dump with the ready image and PDF keys from that same database state. It follows both explicit keys and the fallback filenames used by [the media reader](../../lib/family-media-storage.ts). Unreferenced objects, unfinished uploads and objects awaiting deletion are excluded. It checks profile and file-type boundaries and refuses symbolic links in the object tree.

The new directory contains `database.dump`, `objects/` and `manifest.json`. The manifest records the migration ledger, owner login name, file keys and SHA-256 checksums. It is written last. Keep the printed **manifest SHA-256** in your trusted release record, separately from the archive. A checksum stored beside a file cannot establish where the file came from. Never restore an archive from an untrusted source.

Verify the recovery set before resuming the source installation. Set `SAMMY_BACKUP_SHA256` to the previously recorded checksum to compare the manifest as well as the data. The verify command needs no database.

```sh
export SAMMY_BACKUP_SHA256='paste-the-recorded-64-character-checksum'
node --experimental-strip-types scripts/database/backup.ts verify "$recovery/household-01"
```

## Restore into isolation

Use a new private PostgreSQL cluster. Keep web, workers, devices and outbound actions disconnected. In a new terminal, set `recovery` to the archive’s parent directory, restore the trusted `SAMMY_BACKUP_SHA256` value and paste the [socket helper](#authenticate-on-the-private-socket) again.

Paste only the [new-cluster function](../start/prerequisites.md#initialize-a-new-cluster) into Bash. The empty second argument below disables TCP. The restore cluster has its own socket directory on the same port as the source. Create the same two login names with new passwords and save them separately. Leave both the destination database and recovered files directory **absent**.

```bash
restore_pg="$HOME/.local/share/sammy-restore"
sammy_new_cluster "$restore_pg" ""
```

Use the account that ran `initdb` to create the new database through peer authentication. In this example that is `id -un`. Only `createdb` uses the administrator. Enter the new cluster’s **sammy_owner database password** for the restore.

```bash
sammy_socket "$restore_pg" sammy_owner sammy_rehearsal \
  env SAMMY_DATABASE_CREATOR="$(id -un)" \
  node --experimental-strip-types scripts/database/backup.ts restore \
  "$recovery/household-01" sammy_rehearsal "$recovery/recovered-files"
```

The tool validates the archive, creates a fresh database from `template0`, restores with the original migration owner and clears any temporary review records from older backups. It compares the restored migration ledger and file inventory with the manifest, then copies and verifies each private file. A failure can leave a partial **new** target. Keep it isolated, investigate the error and retry with new names.

## Check the restored installation

Supply the original `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL` privately in this shell. Keep `OWNER_EMAIL`, `OWNER_PASSWORD` and `RUNTIME_DB_ROLE` unset. The commands below bypass `.env.local` and use the socket helper to avoid an accidental connection to the source database.

```bash
sammy_socket "$restore_pg" sammy_owner sammy_rehearsal \
  env RUNTIME_DB_ROLE=sammy_web node --experimental-strip-types scripts/migrate.ts
sammy_socket "$restore_pg" sammy_web sammy_rehearsal \
  node --import tsx scripts/doctor.ts --database
```

Check **Restricted database and schema**. The doctor reports missing default chat credentials without requiring them for a restore check. It makes no live model calls. At the end of a rehearsal, stop only the isolated cluster with `pg_ctl -D "$restore_pg/data" -m fast -w stop`. Protect the restored data like the original.

## Before returning to service

- Use the matching application revision and original keys. Verify household access, profile isolation, main chats, instructions, saved versions, files, project checkpoints and game progress. Recover an owner password using [the private recovery command](../start/web.md) if needed.
- Reconcile deletions, expired review records, lost devices, revoked credentials, household restrictions and account changes since the backup. Check queued jobs, pending approvals and work with uncertain outcomes before enabling workers. A restore can bring back an old session or a request that already changed an external account.
- For hosted media, place the recovered `sammy/` tree into a **new private bucket** using the same keys. Keep objects private with `Cache-Control: private, no-store` and content types `application/pdf` or `image/webp`. Verify access through the application and isolate the previous bucket. The local tool does not transfer objects or change bucket policies.
- Resume connectivity only after those checks. Keep the prior release and its matched recovery set available. Reverting an incompatible migration requires restoring that set together.

## Manual and hosted snapshots

For a new DigitalOcean installation, check backup dates with `doctl --context "${do_context:?}" databases backups "${db_id:?}"` using the [verified login](../start/digitalocean.md#1-check-the-account-and-source). The first automatic backup can predate the migrations and owner. Compare its timestamp with the records you intend to recover.

A logical restore of a recent dump can verify a real household in isolation. Use PostgreSQL client tools matching the server major version, a private connection or a temporary [trusted address](managed-postgres.md#trust-only-the-app), and a new offline target with no workers or provider credentials. Close temporary access immediately after capture and recheck the original trusted sources. Verify a known reviewed conversation, household preferences, a file’s checksum, its checkpoint and any matching private objects. Record which recovery path you exercised. Provider point-in-time recovery requires a separate test.

**If a manual restore says schema `public` already exists**, stop and check the target. A custom-format dump limited to `--schema=public` can include a command to create the schema that a fresh database already has. On a new, isolated target, confirm the schema is empty and the migration role can create objects in it. Use [`pg_restore --list`](https://www.postgresql.org/docs/15/app-pgrestore.html) to make a private copy of the archive inventory. Omit only the `SCHEMA - public` entry and its `COMMENT - SCHEMA public` entry if present. Keep the tables, functions, policies and data. Pass the edited inventory to `pg_restore --use-list` with `--single-transaction`. Never drop the source schema. Reapply runtime grants and [check the restored installation](#check-the-restored-installation).

Full PostgreSQL snapshots, separate dumps and point-in-time recovery can contain temporary reviews that have since expired or been deleted. Set an access and expiry policy for those copies. For manual logical backups, add `--exclude-table-data=public.reply_reviews` to `pg_dump`. A snapshot cannot reveal decisions made after its capture.

Before letting anyone sign in to a **new isolated manual or hosted restore**, verify the target database and run the following only on that target, as the schema owner. This permanently clears any restored owner review records and their individual feedback. Leave the source installation and all other tables untouched. Run the release’s migrations in isolation before checking the setting.

```sql
TRUNCATE TABLE ONLY public.reply_reviews;
SELECT count(*) FROM public.reply_reviews;
SELECT reply_review_days FROM public.households;
```

Expect zero reviews. Confirm the restored setting against the latest household preference before starting service, including after a paired restore. A snapshot from before configurable retention upgrades to 90 days. If the current choice cannot be confirmed, keep review history off until the owner chooses. Reconcile other later deletions and revocations separately.

For managed PostgreSQL, use the provider's private backup and restore workflow plus a time-matched private object snapshot. On DigitalOcean, verify [both connection roles and trusted egress](digitalocean-lifecycle.md#rotate-credentials-and-recover-data) after a restore. A trusted independent local restore can then be rehearsed with these tools. Check transfer, storage and compute charges before using hosted resources. No hosted restore has been verified by the local rehearsal.
