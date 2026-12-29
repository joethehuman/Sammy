# Change the database safely

Use PostgreSQL 15 or newer. The application uses security-invoker views and column-specific foreign key actions. Start with a dedicated empty database and two separate logins. Keep the database owner out of the web and worker processes.

## Rehearse a change locally

Install the locked Node dependencies and put the PostgreSQL **server and client tools from the same major version** on your PATH. Run this from the checkout as a non-root user on macOS or Linux.

```sh
node --experimental-strip-types scripts/database/rehearse.ts
```

The script creates an isolated cluster inside a temporary directory. It uses a private Unix socket, disables TCP, generates all credentials and runs the normal setup and migration scripts. Child processes get an explicit environment and reject unexpected fetch requests. No application environment file, cloud account, provider key or existing database is needed.

Append one or more flags for focused checks. Each fixture gets a new database and simulates any external requests.

| Flag | Checks |
| --- | --- |
| `--household` | Settings, daylight-saving transitions, instructions, profile identity, dictation, revoked tools, media and approvals, pairing and profile deletion |
| `--enrollment` | Enroll and remove fictional OAuth grants, reject expired, ambiguous or overbroad grants and restrict changes to the migration account |
| `--isolation` | Profile boundaries, project threads, in-progress amendments, note references and saved artwork |
| `--privacy` | Browser job replay after deleting or disabling memory, changing modes, or switching access off and back on |
| `--continuity` | Concurrent chats and calls across ten years of synthetic history, delayed memory requests and corrections |
| `--retry` | Confirmation of retries in main chat and project threads |
| `--calls` | Device threads, restarts, interrupted calls, reviewed outputs, pagination and profile isolation |
| `--memory` | Profile memory and isolation across channels |
| `--reviews` | Owner-only evidence, feedback, key invalidation, concurrent retention edits, expiry, irreversible deletion and withdrawals with history off |
| `--chat` | Browser readiness, streamed replies and project questions |
| `--projects` | Job handoff, temporary configuration loss, access revocation and single publication |
| `--files` | Asset revisions, project attachments, requested items and game projects |
| `--device-context` | Live permission changes, private drafts, sibling isolation and quiet hours |
| `--voice` | Call attribution, titles and scoped device actions |
| `--google` | Account connection, service choices, approvals and access revocation during work |
| `--saved` | 28 cartridges, 16 independent saves, restoration, branching and access changes during review or transfer |
| `--latency` | Short synthetic trial of chat, note and call timing with a memory worker active. No provider timing is measured. |
| `--history` | Pagination over 1,000 synthetic calls |

The checks cover these cases.

- A failed grant rolls back the authentication schema, application tables and ledger together. Privileged runtime roles, a nonempty unrelated database and older code against a newer ledger are rejected.
- Repeated setup with the same owner preserves the original password. A different owner cannot take over. New households and profiles use UTC with optional integrations off.
- A populated baseline upgrades to the current schema and retains household choices, two profiles and their main chats, a queued turn, project checkpoint, game file, version and saved progress. A queued media request whose permission was already off loses its lease.
- A custom-format backup and three synthetic private media objects restore into new destinations. Its schema and privileges match the independently installed fresh schema after the same dump and restore cycle. Re-running migrations repairs missing table and column grants and removes an excess file permission.
- The restricted role passes [cross-profile read and write denials](../../scripts/check-profile-rls.mjs). Authentication works after restore. Password recovery rejects a different email, clears existing sessions and accepts the new credentials.

The temporary cluster is removed after shutdown. If PostgreSQL fails to stop, the script leaves its data directory intact. A missing executable usually means the server tools are outside PATH. On systems with long socket paths, set `TMPDIR` to a short local directory before running the command.

### Check profile and project isolation

```sh
node --experimental-strip-types scripts/database/rehearse.ts --isolation
```

The launcher creates fictional members and signs them in locally. The normal rehearsal already checks [row policies](../../scripts/check-profile-rls.mjs) after restore. This option repeats the check on a fresh schema and runs four more fixtures. Each fixture receives a separate database, with application queries issued through the restricted login.

- A sibling cannot read another profile’s files or saved items. A renamed profile retains its earlier addresses. A transaction cannot leave a profile selected for the next request.
- [Project threads](../../scripts/check-sammy-threads.ts) preserve attachments across retries and enforce spending limits. An [amendment during a job](../../scripts/check-project-conversation.ts) blocks the earlier submission, reaches the next worker step and produces one reviewed file and one main-chat update.
- [Note references](../../scripts/eval-note-references.ts) preserve the selected excerpt and reject stale, ambiguous, deleted or foreign references. [Saved artwork](../../scripts/eval-saved-artwork.ts) reuses exact image and PDF bytes without another generation. Disabling image access blocks the handoff before a storage read, cancels an accepted request and protects artwork from retries. An ordinary upload with matching bytes keeps its original permissions.

Chat decisions, reviews, the project computer and object storage use local responses. The assertions cover application behavior with those responses. They do not grade a model or contact a hosted provider.

### Check revocation during a request

```sh
node --experimental-strip-types scripts/database/rehearse.ts --household --saved
```

- [Tool access](../../scripts/check-tool-access.ts) checks permissions when a member selects a file, when Sammy reads it and when the result returns. Turning off web access stops online work while a local lookup or ordinary forecast can continue.
- [Version access](../../scripts/check-version-access.ts) changes a profile during title review, a private download and an upload. Turning access back on cannot complete the old request. A staged upload remains eligible for cleanup. A fresh restore succeeds with the project helper offline, provided the member still has permission and the required bytes are available.

## How the schema is built

| File | Responsibility |
| --- | --- |
| [Migration runner](../../scripts/migrations.ts) | Checks roles and history, serializes installers with an advisory lock, compiles the installed Better Auth schema and applies it in the same transaction as the application DDL and grants. |
| [001 baseline](../../db/001_baseline.sql) | Defines application tables, relationships, read models, worker functions, triggers and row-level security. The sections follow feature boundaries. |
| [002 household settings](../../db/002_household.sql) | Preserves existing settings during an upgrade, makes optional access opt-in for new installations and adds owner-managed instructions and profile controls. |
| [003 pending work](../../db/003_pending_work.sql) | Cancels media and project approvals when the relevant permission is withdrawn. Requires an owner to approve device pairing. |
| [004 tool access](../../db/004_tool_access.sql) | Identifies actual web use independently of the shared lookup counter. Cancels work that lost a required grant. |
| [005 browser privacy](../../db/005_browser_privacy.sql) | Records which permissions a saved browser decision or tool result used. Prevents a worker from replaying restricted content. |
| [006 device context](../../db/006_device_context.sql) | Ends affected live calls on permission loss or memory edits and invalidates stale voice work. Keeps completed history and independent projects. |
| [007 history deletion](../../db/007_history_deletion.sql) | Indexes incoming references to turns so deleting a long conversation avoids repeated table scans. |
| [008 review retention](../../db/008_review_retention.sql) | Sets new review windows to 30 days and preserves 90 on upgrade. Owner reductions remove older records and cap remaining lifetimes. Row policies hide expired evidence before cleanup. |
| [009 note transcription](../../db/009_note_transcription.sql) | Requires a separate profile opt-in for streaming a handheld note to the transcription provider. Revocation advances the profile’s streaming revision. |
| [010 artwork inputs](../../db/010_artwork_inputs.sql) | Tracks image permission on copies of saved artwork attached to projects. Preserves the distinction between these files and ordinary uploads during retries, clarifications and later work. |
| [011 Google consent](../../db/011_google_consent.sql) | Replaces older pending consent attempts with a single profile-scoped reference. Cancels previously queued private reads that cannot be tied to current consent. |
| [012 Quiet hours](../../db/012_quiet_boundaries.sql) | Finds the next real time quiet hours change, including skipped and repeated hours. |
| [013 Location preferences](../../db/013_location_preferences.sql) | Prevents stale saves and rejects cached responses after a location opt-out or a home city change. |
| [014 Profile identity](../../db/014_profile_identity.sql) | Pauses older or hand-edited facts after profile changes. Invalidates out-of-date learning, browser decisions and call context. |
| [015 Chat review](../../db/015_reviewed_chat.sql) | Records positive typed question and final streamed reply checks without saving additional content. A visible fallback, refusal, outage or later edit cannot complete the setup checklist. |
| [Baseline permissions](../../infra/runtime-grants.sql) and [settings permissions](../../infra/settings-grants.sql) | Reapply the restricted login's table, column and function privileges on every run. Apply all current migrations before granting the settings and review privileges. |
| [Runtime scope](../../lib/db-scope.ts) and [readiness](../../server/readiness.ts) | Check effective permissions under the actual service login. Each request sets the verified actor or device profile for one transaction. |

Run `pnpm run setup` for a new household. For an upgrade run `pnpm run migrate` as the migration owner with the intended `RUNTIME_DB_ROLE`. Both commands apply **all** migrations. Applying 001 manually skips the auth planner, the ledger, the grants and later defaults.

Handheld notes send audio to the self-hosted server during recording. By default, the server sends a file to OpenAI for transcription after the member releases the button. Streaming audio to OpenAI during recording requires both the operator’s `SAMMY_NOTE_TRANSCRIPTION=live` setting and the owner’s `stream_notes` choice for that profile.

Migration 010 identifies saved artwork by explicit references. A snapshot without a link cannot establish its origin. A member can upload a file with the same name and bytes as saved artwork. Use a clean installation for household data.

The owner connection must use `public` as its default schema, have CREATE there and own the existing ledger. Setup requires a separate runtime login. It rejects superuser, BYPASSRLS, CREATEDB, CREATEROLE, replication, CREATE on `public`, and membership in the migration role, `pg_read_all_data` or `pg_write_all_data`.

Prefer a dedicated runtime login with no role memberships. If a hosting provider assigns other roles, review their effective grants and any roles the login can assume. Setup does not audit every provider role. If the runtime login inherits CREATE through PUBLIC, have the database administrator revoke that privilege on the dedicated database. Never give the service login permission to bypass row policies to resolve a readiness failure.

## Add a migration

1. Add the next contiguous `NNN_description.sql` under [db](../../db/). Use lowercase letters, digits and underscores. The ledger records the complete filename and a SHA-256 digest of its bytes. Use UTF-8 and LF endings. The runner rejects a missing, reordered or altered applied file before planning any new DDL. Treat released migrations as immutable. Correct mistakes with a new file.
2. Write transactional SQL. Keep existing rows readable and decide separately how new rows should default. Plan backfills and the order in which workers can adopt the change. Avoid network requests inside migrations.
3. Cover every profile-owned relation with row policies and the necessary composite foreign keys. Qualify object names, pin the search path of privileged functions and revoke default execution from PUBLIC before granting specific entry points. For read models, prefer security-invoker views.
4. Add the narrowest required grants to the applicable grants file. If a new file depends on a later schema, load it after that migration in the runner. Keep the baseline grants runnable against 001. Update the runtime scope checks and readiness query for essential capabilities.
5. Add a populated upgrade case and a denial case. Run the rehearsal and the focused tests for the feature. Test missing grants and a second migration run. A query made as the table owner cannot demonstrate that a household boundary holds.

## Compare two schema dumps

Use two synthetic databases created with the same PostgreSQL major version, role names and authentication dependencies. Export both with `pg_dump --schema-only --no-tablespaces`. Keep ownership and grants in the outputs. Compare an upgraded database to a fresh install with the following command.

```sh
node --experimental-strip-types scripts/database/compare.ts upgraded.sql fresh.sql
```

Investigate differences in column defaults, generated expressions, indexes, views, search paths, functions, triggers, row policies and grants before accepting a migration. A clean install does not import an unrelated migration history.

## Recovery boundaries

The [backup and restore guide](../operations/backup.md) covers local, staged private media and the database, plus the keys, role setup and checks needed before restarting a restored service. The rehearsal uses synthetic file bytes and never accesses a hosted bucket.
