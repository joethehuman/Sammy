# Upgrade and roll back

On DigitalOcean, use the [release commands and checks](digitalocean-lifecycle.md#release-a-new-commit) alongside this guide.

Use a database created by this project. The [local upgrade test](../development/database.md) starts with a populated `001_baseline.sql` fixture and applies the remaining migrations. It cannot import other migration histories. Do not point a new installation at a different household’s database.

## Decide whether to proceed

1. Read the [change log](../../CHANGELOG.md) and [compatibility guide](compatibility.md). Record the running commit, schema, component settings, optional bundles and firmware. Identify permission changes, discarded data and how long the household can be offline. If the change lacks a tested compatibility window, schedule downtime.
2. Keep the working release and configuration available. Prepare a separate checkout of the reviewed revision. Use the [pinned tooling](../start/prerequisites.md). Run these steps before supplying runtime secrets.

```sh
pnpm install --frozen-lockfile
pnpm run check
pnpm run config:docs --check
pnpm run check:database
pnpm build
```

The database check creates its own temporary cluster. Use [task-specific flags](../development/database.md) for affected features. For a worker that executes projects, also prepare the exact [project bundles](projects.md) before starting it. A plain web build leaves them out.

3. Stop new writes, wait for accepted operations to settle and verify any uncertain actions at their destinations. Pause web and workers for an incompatible change. Take a matched [database and private object backup](backup.md), preserve the auth and encryption secrets separately and verify a restore on an isolated destination. Record its trusted manifest checksum outside the archive.
4. Rehearse the new revision against the restored copy with egress and external credentials disabled. Inspect the migration result, grants, profile boundaries, approved versions, saved progress, quiet hours and review policy. A restored job can still have an external effect. Keep rehearsals disconnected.

## Apply one revision

Use the **schema-owner login** for the migration command only. Set `RUNTIME_DB_ROLE` to the service login name. Use the exact installation origin, stable secret and CA. On the [local path](../start/web.md#4-bootstrap-the-owner), define the Bash function there in a private shell, check its database and port, then run `sammy_admin_command migrate`. In a configured migration job use `pnpm run migrate`.

[The runner](../../scripts/migrations.ts) locks the installation, compares applied filenames and SQL digests, compiles authentication changes and runs outstanding migrations, ledger inserts and grants in a transaction. It reapplies grants even when no migration is pending. A changed file or unknown ledger stops the upgrade. Restore the original source and fix errors in a new migration. Avoid editing ledger rows or replaying SQL manually.

On [App Platform](../start/digitalocean.md), check the pre-deploy job’s database and revision separately from web and worker. Wait for migration success and activation. Keep private networking, trusted egress and database access intact. A production app can still be serving its previous code while the job runs. Stop writes ahead of any incompatible change.

1. Restore the **restricted** web and worker configuration. Verify no installer or owner variables remain. Run `pnpm run doctor --database` on each relevant component.
2. Start the reviewed server with `pnpm start`. If web queues are off, start the matching separate worker with `pnpm worker`. Verify its startup record. Confirm HTTP 200 from `/api/ready` and check **Models & tools** as the owner.
3. Verify a member sign-in, existing conversation, saved version and restricted sibling. Confirm the current time zone, memory mode, review window and disconnected services. Keep provider calls disabled until their use is authorized.
4. Reopen access gradually. Check cleanup queues and old application instances before considering the rollout complete. Firmware has its own [compatibility and recovery steps](../../firmware/README.md).

## If something fails

| Failure | Recovery |
| --- | --- |
| New build or isolated rehearsal fails | Keep the running release. Record the first failure and fix it in a new checkout. |
| Migration aborts | Confirm the prior ledger and grants remain intact, including any authentication tables. Keep writes paused until the old release passes readiness. Correct the underlying failure and rehearse again. |
| Migration commits, application fails | Use the earlier code only when it is demonstrated compatible with the new schema, data and grants. The older migrator will reject a newer ledger. Otherwise prepare a forward fix or restore the matched pre-upgrade backup with its original release into a fresh destination. |
| Failure after new writes | Pause all writers. Preserve the new data and reconcile changes before switching. A point-in-time restore can lose new activity or revive old permissions and pending work. Check every uncertain external write separately. |
| Object mismatch, missing encryption key or expired evidence returns | Keep access closed. Follow the [restore checks](backup.md#check-the-restored-installation) and [incident checklist](diagnostics.md#suspected-disclosure). Never connect mismatched storage to the running household. |

After rollback, test readiness, restricted access, the latest revocations and the absence of old review evidence. Record the failed revision and recovery steps privately. Keep only one active set of writers.
