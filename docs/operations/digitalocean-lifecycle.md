# Operate an existing DigitalOcean household

Use the [installation guide](../start/digitalocean.md) for a new household. A release changes code. A configuration change can also change the database, keys, models and network access. Decide which action is intended before touching a live app.

## Hand off the installation

Keep a short private record outside Git. Record references to secrets in a secret manager, never their values.

- **Access** — sign-in URL, owner account, password retrieval and [owner recovery](../start/web.md#recovery-and-changes). Preserve the original auth secret. Confirm time zone, household guidance, member controls, enabled services, provider data sharing and the payer for each route.
- **Profile choices** — show the owner [Automatic memory and optional early transcription](../household/controls.md#recommended-profile-settings). Explain the payer, when data leaves the server and how to turn either off. Leave each choice with the owner.
- **Resources** — team, project ID, app ID and region, VPC ID and CIDR, private egress, database ID, region, major version and login names, bucket and region. Record model, router and network permissions for each key. Include both Harness configuration IDs, token scopes and expiry. Some resources and permissions belong to the team.
- **Release** — source repository, branch, exact commit, active deployment ID, last migration, worker build and backup location. Record the successful [live checks](../start/digitalocean.md#7-prove-the-installation-works) with dates, any skipped checks and recovery status. Confirm costs and remaining usage.
- **Cleanup** — after securing the recovery materials, remove the temporary credentials, URLs, drafts, helper key input, console captures and editor backups you created. Remove temporary trusted sources. Check for credential copies in shell history, logs and synced backups. Rotate a disclosed credential. Never include a live spec or raw log in an issue.

## Resume a partial install

Reconfirm the team and exact IDs in the private record. Start from a clean shell with the same reviewed revision. Recover saved values from the secret manager. Keep any active deployment or accepted project intact while checking status.

| Last known step | How to continue |
| --- | --- |
| Creation timed out | Check the team and the project resource list by exact name **and** ID. Resolve duplicates, defaults or unexpected membership with the operator before retrying. |
| Database is online | Check [role separation and trusted sources](managed-postgres.md). Reuse working credentials. Reopen only the approved setup path. Never initialize another household in a populated database. |
| Build or migration failed | Inspect the specific deployment’s first failed step. Verify repository access, VPC region, CA, schema privileges, egress and worker bundles. Retry the corrected release once the prior attempt has stopped. |
| App is active | Compare all source commits and the migration job log. Check readiness and sign-in. Rerunning setup for the same owner preserves the password. A password reset uses a separate recovery command. |
| Project setup stopped | Reuse known-good configuration IDs for the exact model and origin. Check the [existing policies](projects.md#check-both-configurations), keys and scope of the failing operation. Finish the [workbook test](projects.md#workbook-test). |

## Release a new commit

Follow [upgrade and rollback](upgrade.md) first. Record the previous active release and prepare a [matched backup](backup.md). Confirm the reviewed revision is on the app’s tracked branch, no concurrent changes are pending, deploy-on-push remains off and the owner has approved this release. Running jobs and new deploys may incur charges.

In a clean checkout [verify the team and set `do_context`](../start/digitalocean.md#1-check-the-account-and-source). Use `app_id`, `project_id`, `vpc_id`, `app_region`, `source_repo` and `install_name` from the installation record. Load the [filtered app lookup](../start/digitalocean.md#4-deploy-from-the-reviewed-source) for the standard three components. Use Bash with `set -o pipefail` and no tracing. Never print the full response.

```bash
reviewed_sha=$(git rev-parse HEAD)
git status --short
git ls-remote origin refs/heads/main
sammy_app_record | jq -e '.in_progress_deployment==null and .pending_deployment==null'
doctl --context "${do_context:?}" apps list-deployments "$app_id" --format ID,Phase,Created
```

For a **source-only release**, keep the live spec. Confirm `true`, the intended private source, matching commits and no other deployments in progress. [Create a deployment](https://docs.digitalocean.com/reference/doctl/reference/apps/create-deployment/) and save the returned deployment ID.

```bash
test "$(git ls-remote origin refs/heads/main | cut -f1)" = "$reviewed_sha" &&
  deployment_id=$(doctl --context "${do_context:?}" --http-retry-max 0 apps create-deployment "${app_id:?}" --format ID --no-header)
```

For **configuration changes**, use the operator’s current spec for this app. Change only the requested fields, preserve encrypted values and compare the live spec again before submission. [`doctl apps update`](https://docs.digitalocean.com/reference/doctl/reference/apps/update/) can retain the old source. Use `--update-sources` when deploying reviewed code **and** new settings together. Never apply starter YAML to an existing app.

After either release, [verify the attempted deployment](../start/digitalocean.md#verify-each-deployment) including active ID, web, worker, migration, grants, trusted addresses, readiness, saved choices and affected features. Check an existing conversation and saved revision. A response from the previous release cannot qualify a new one.

## Rotate credentials and recover data

- Track [session token expiry](projects.md#rotate-the-session-token). A new helper key or callback needs a new immutable configuration. Finish work on the old mapping before switching the same model. Test the replacement before revoking the old credential unless a leak requires immediate revocation.
- For a changed database, check the pre-deploy owner connection, both restricted runtime connections, matching CA, VPC and trusted egress. Verify the active migration ledger and profile isolation. Keep the original auth and encryption keys for restores.
- For media or model key changes, update web and worker together. Test private object reads and denial, or generation and review with the saved routes. Preserve access to existing private objects. Verify the old key is unused before retiring it.
- A provider database snapshot excludes private media in Spaces. [Rehearse a restore](backup.md) in isolation, with outbound providers disconnected and no workers. Record which files and earlier versions you actually recovered.

## Retire one installation

Deletion removes accounts, history and saved work. Confirm the operator’s deletion scope, current ownership and retention decision. Stop if the IDs, data or activity differ from the authorization. Never delete by prefix, bulk-select team resources, or change the team default.

1. Stop new work. Let accepted operations settle, withdraw Projects, verify [both session cleanups](projects.md#workbook-test) and check other queues and bindings. Save a verified recovery set if the operator wants one.
2. Reconcile `doctl --context "${do_context:?}" projects resources list "$project_id" --format URN` with the recorded app, database and bucket. Verify VPC membership independently. Compare the helper and verifier IDs and the scopes of each key. Preserve anything shared.
3. Retire the exact app. Revoke only its session grant and dedicated model keys, and remove only its two unused configurations. For an installation using OAuth, [disconnect](projects.md#disconnect-project-computers) before removing database access. Review any separately granted repository access with the operator.
4. Confirm object retention and delete only the authorized database. The [limited key](https://docs.digitalocean.com/products/spaces/how-to/manage-access/) can delete objects but cannot destroy the bucket. Revoke the dedicated key after the final object check. Use the control panel to [destroy the dedicated bucket](https://docs.digitalocean.com/products/spaces/how-to/destroy/). Keep the receipt. Avoid creating an all-bucket key to accelerate cleanup.
5. Verify no remaining members before removing the dedicated nondefault VPC. [Delete the nondefault project](https://docs.digitalocean.com/products/projects/how-to/delete/) only when empty. The control panel [schedules destruction at least two weeks out](https://docs.digitalocean.com/products/spaces/how-to/destroy/). While pending, a Standard bucket is unbilled, its name remains reserved and it can block project deletion even after the resource list is empty. On HTTP 412, recheck the exact project, note the destruction date on the Spaces page and retry after DigitalOcean finishes. Reconcile provider receipts, retained backups, resource lists, local secret references and remaining charges. Preserve the access and data of unrelated installations.
