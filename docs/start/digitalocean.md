# Host a new household on DigitalOcean

Use [the disposable demo](demo.md) for a free evaluation. This optional path creates **billable infrastructure and an internet-facing HTTPS sign-in page**. A private source repository and a database VPC still leave web ingress reachable. Decide who should be able to reach it before provisioning. Public account registration stays disabled.

The [base app spec](../../infra/app.example.yaml) runs one web process, including its background queues, and a migration job before each deployment. The example web size lists at $10/month. A separate worker adds $25/month. A single-node managed PostgreSQL cluster starts at $15/month and lacks high availability. Allow extra for jobs, traffic, backups, inference and any optional services. Check [App Platform pricing](https://docs.digitalocean.com/products/app-platform/details/pricing/), [PostgreSQL pricing](https://docs.digitalocean.com/products/databases/postgresql/details/pricing/) and [inference rates](https://docs.digitalocean.com/products/inference/details/pricing/) before proceeding.

## 1. Prepare the release

Use a **new app** and an empty database. Never apply these example files over a running app. Use a trusted terminal and [authorize only your reviewed source](https://docs.digitalocean.com/products/app-platform/how-to/create-apps/). Check your active `doctl` account and team. Leave credential values out of source control, command history, build logs and support tickets. Start with [Node and pnpm](prerequisites.md#1-node-and-pnpm) at the exact reviewed commit. Install development dependencies before introducing secrets.

```sh
pnpm install --frozen-lockfile
reviewed_sha=$(git rev-parse HEAD)
umask 077
private_dir=$(mktemp -d "${TMPDIR:-/tmp}/sammy-host.XXXXXXXX")
draft="$private_dir/app.yaml"
cp infra/app.example.yaml "$draft"
```

Edit `"$draft"` locally, outside your checkout. For a separate worker, [add the worker block](#optional-separate-worker) before replacing example values.

1. In each component replace `OWNER/REPOSITORY` with a repository you control. Grant App Platform access only to the reviewed source. Keep `deploy_on_push: false` throughout. Confirm the intended revision on the release branch before starting each manual deployment.
2. Choose an app name, region and matching VPC UUID. The example region `nyc` uses a VPC in `nyc1`. Plan a private path to PostgreSQL for both the app and a trusted administration terminal. See [App Platform VPC](https://docs.digitalocean.com/products/app-platform/how-to/enable-vpc/).
3. Run a local [schema-only check](https://docs.digitalocean.com/reference/doctl/reference/apps/spec/validate/) with a current `doctl`. Check the private draft **before adding secrets**. Successful validation confirms the file shape. Source access, available sizes, buildpack behavior, network access and credentials still require verification.

```sh
node scripts/hosting.mjs draft "$draft"
doctl apps spec validate --schema-only "$draft" >/dev/null
```

The [starter checker](../../scripts/hosting.mjs) reads your draft locally. It checks source agreement, disabled automatic deploys, empty secret fields, the migration job, queue ownership, runtime scopes and ingress. It covers the suggested topology. Never print a filled secret file in a shared terminal.

The [Node.js buildpack](https://docs.digitalocean.com/products/app-platform/reference/buildpacks/nodejs/) reads `package.json` and `pnpm-lock.yaml`. Verify the build log uses [the supported Node and pnpm versions](prerequisites.md#1-node-and-pnpm). The buildpack runs the build script before pruning development dependencies. Leave the web build command blank to avoid a second build. The basic web build needs no household credentials or project downloads. Launch the custom server in the template so the application owns its HTTP routes and optional WebSockets.

## 2. Create the database and set component variables

Provision dedicated PostgreSQL 15+ [users and a database](https://docs.digitalocean.com/products/databases/postgresql/how-to/manage-users-and-databases/) with [the two Sammy roles](prerequisites.md#database-roles). The migration login needs `CREATE` on `public` and must own the objects it creates. The runtime login needs no administrative roles, schema creation privileges or membership in the migration role. Use direct database connections for migrations.

Choose the private database hostname and port. Percent-encode credentials in each `DATABASE_URL`. Put the [database CA certificate](https://docs.digitalocean.com/products/databases/postgresql/how-to/connect/) into `DATABASE_CA` as multiline PEM and remove SSL query parameters such as `sslmode` from both URLs. Keep certificate verification enabled.

Generate `BETTER_AUTH_SECRET` once with `openssl rand -hex 32` in a private terminal. Store it separately with your [recovery materials](../operations/backup.md). Apply the [environment variables](https://docs.digitalocean.com/products/app-platform/how-to/use-environment-variables/) at **component scope, runtime only**. Use encrypted secret fields for credentials and certificates. Review which team members can deploy code or open a runtime console.

| Component | Database login | Other settings |
| --- | --- | --- |
| `web` | `sammy_web` | Stable auth secret, CA and `BETTER_AUTH_URL`. Keep `SAMMY_BIND_HOST=0.0.0.0` behind HTTPS and `SAMMY_DO_INGRESS=1` only behind App Platform ingress. |
| `migrate` | `sammy_owner` | Same CA, auth origin and secret for Better Auth. Set `RUNTIME_DB_ROLE=sammy_web`. No model keys. |
| Optional `worker` | `sammy_web` | Same CA, auth origin, secret and applicable service settings as web. No public port. |

The template uses `${APP_URL}` for the primary HTTPS origin. Verify its resolved value or set one explicit HTTPS origin everywhere, without a path. Leave `DO_INFERENCE_API_KEY` out until ready for billable chat and review. Remove unused empty secret entries if the platform requires a value.

## 3. Create the new app and allow private traffic

Use a trusted editor with autosave, history and remote synchronization disabled. Add a `value` under each required `type: SECRET` in the private draft. Use a quoted string for a URL or secret and a YAML literal block for the CA. Keep `scope: RUN_TIME`. Use the same auth secret and CA on every component and a distinct database login for migrations.

**The next command creates a billable app.** Confirm the name, region, team, VPC, source permissions and that the selected branch still points at `$reviewed_sha`. Keep the branch stable during setup. Avoid upserts. Save the [new app ID](https://docs.digitalocean.com/reference/doctl/reference/apps/create/) privately. If creation times out or returns no ID, look up the app before retrying.

```sh
app_id=$(doctl apps create --spec "$draft" --format ID --no-header)
```

Confirm the ID identifies your new app. Set `vpc_id` to the exact UUID from your draft. Inspect the [app record](https://docs.digitalocean.com/reference/doctl/reference/apps/get/) without printing its environment. The local filter prints only addresses in [the selected VPC](https://github.com/digitalocean/godo/blob/main/apps.gen.go). If they are missing, wait for provisioning and inspect the app’s networking settings.

```sh
doctl apps get "$app_id" --format ID,Spec.Name,DefaultIngress,ActiveDeployment.ID
doctl apps get "$app_id" --output json | node scripts/hosting.mjs egress "$vpc_id"
```

Add **each returned VPC egress IP** and the private administration path to the new database’s [trusted sources](https://docs.digitalocean.com/products/databases/postgresql/how-to/secure/). Retain other required rules. Keep the database private. Never open a wide network range to work around startup.

The first migration can fail while waiting for access. Check [deployment history](https://docs.digitalocean.com/reference/doctl/reference/apps/list-deployments/).

```sh
doctl apps list-deployments "$app_id" --format ID,Phase,Created
```

If the deployment failed, confirm the cause in the migration log, correct the access rule, check the source branch again and [retry that app](https://docs.digitalocean.com/reference/doctl/reference/apps/create-deployment/) with `doctl apps create-deployment "$app_id"`. A retry can incur another job charge. Do not retry a running or successful deployment.

Securely retain the required recovery material in your secret manager. Remove the temporary plaintext draft and editor backups. With the original shell variables still set, `rm -f -- "$draft"` and `rmdir "$private_dir"` remove that file and its empty directory. Deleting a file may leave copies in snapshots.

## 4. Verify each deployment

Set `deployment_id` to the attempted release ID. Verify it is the current **active** ID before accepting success. An older active app can still respond during a failed rollout. Run these in the same clean checkout. Append `--worker` to the final Node command if using the separate worker.

```sh
doctl apps get "$app_id" --format ID,ActiveDeployment.ID,InProgressDeployment.ID
doctl apps logs "$app_id" migrate --deployment "$deployment_id" --type deploy
doctl apps get-deployment "$app_id" "$deployment_id" --output json |
  node scripts/hosting.mjs deployment "$reviewed_sha"
```

Review the [private job log](https://docs.digitalocean.com/reference/doctl/reference/apps/logs/) for `Sammy database migrations applied through`, the last filename in [db/](../../db/) and `Runtime grants applied.` Confirm the pre-deploy step succeeded. The local filter checks the [deployment phase](https://docs.digitalocean.com/reference/doctl/reference/apps/get-deployment/) and source revisions for web, migration and any expected worker. If a hash is missing, verify it in the build and deployment details before proceeding.

In the web runtime run `node --import tsx scripts/doctor.ts --database`. Check **Node.js**, **Web settings** and **Restricted database and schema**. Add `--require-default-chat` to also require the default chat and review credentials. The doctor uses default models and makes no model requests. Check saved routes as the owner in **Household → Connections**.

From a trusted client, set `BETTER_AUTH_URL` to the HTTPS origin and run `curl -fsS "$BETTER_AUTH_URL/api/ready"`. Expect HTTP 200. If it fails, check private connectivity, TLS, login separation and grants. Never substitute the schema-owner login into web. Readiness cannot establish provider access or reply quality.

Before upgrading, [verify a backup and recovery plan](../operations/backup.md). Stop a failed rollout and resolve the failing step. Reverting application code alone leaves any applied schema changes in place.

## 5. Bootstrap one owner

The [pre-deployment job](https://docs.digitalocean.com/products/app-platform/how-to/manage-jobs/) applies the schema and runtime grants. To create the first account, run setup once from the trusted administration terminal with the same reviewed source, [Node and pnpm](prerequisites.md#1-node-and-pnpm) and a clean environment. Use the final HTTPS origin once known.

1. Run `pnpm install --frozen-lockfile` before injecting secrets. Check that no unrelated `.env.local` is present.
2. For this command alone, supply the migration job’s variables plus `OWNER_EMAIL`. Leave `OWNER_PASSWORD` unset and run `pnpm run setup`. Enter a unique 16–128 character **app password** at the hidden prompt. Repeating it for the same owner preserves the password.
3. Close the administrative shell. Keep both owner account variables out of every deployed component. For a lost password, repeat the trusted setup environment and use `pnpm run recover-owner` to replace the password and sign out existing owner sessions.

Check sign-in, time zone, profile permissions and [a fictional chat after enabling paid inference](web.md#6-enable-real-chat-deliberately). For a temporary trial, record the cost, revoke test credentials and bindings, remove test resources, and check for remaining storage, backups and charges.

## Private inference DNS

For a [VPC-restricted inference key](https://docs.digitalocean.com/products/inference/how-to/manage-model-access-keys/), select the same VPC as the app. App Platform can reach a private database while still using public DNS for inference. In that case even a correctly scoped key can return HTTP 403.

1. Find the [VPC-local resolver](https://docs.digitalocean.com/products/networking/vpc/how-to/use-local-dns-resolver/). For example, a VPC with range `192.168.4.0/24` uses `192.168.4.254`. Use the actual resolver for your network.
2. Set `DO_INFERENCE_VPC_DNS` to its private IPv4 address at runtime on web and any worker. Keep the original HTTPS endpoint and certificate checks. Only DigitalOcean inference uses this resolver. Lookup failures stop the request. Omit the setting to use system DNS.
3. Check the [allowed models](../operations/providers.md#use-a-restricted-digitalocean-key) and test the answering and review jobs. Verify the worker separately. A project computer runs outside this app and has its own network and model credentials.

## Optional separate worker

Append the top-level [worker block](../../infra/worker.example.yaml) to the private draft, update its source and settings, then set `SAMMY_WEB_WORKERS=off` on **web only** in the same release. Validate the combined draft. Confirm `worker_started` appears after the worker passes its own database check. Browser turns still run on web. If you remove the worker, switch web queues back on.

For [Projects](../operations/projects.md), enable the extra bundle build on the process that runs background work and configure both runtime components. Additional integrations are listed in the [configuration reference](../operations/configuration.md).
