# Deploy Sammy on DigitalOcean

Follow this guide from a clean checkout to a new, single-household deployment. The standard path includes a web service, background worker, pre-deploy migration, managed PostgreSQL, private Spaces, reviewed chat, memory and **Projects & files**. It uses DigitalOcean Inference for DeepSeek and Harness Runtime for the project helper and a separate verifier. No other AI account, device or domain is required.

[Prepare](#1-check-the-account-and-source) → [Create resources](#2-create-an-isolated-project-and-network) → [Set up credentials](#3-prepare-the-database-and-keys) → [Deploy](#4-deploy-from-the-reviewed-source) → [Create the owner](#5-create-the-owner-and-restrict-the-database) → [Connect Projects](#6-connect-projects) → [Test and hand over](#7-prove-the-installation-works).

**For an existing installation**, use [operations and upgrades](../operations/digitalocean-lifecycle.md). Never apply these templates over a running app. For a free local evaluation see [the demo](demo.md).

## 1. Check the account and source

Confirm these decisions with the operator. Reuse approvals they have already given.

- **Account and cost.** Confirm the team, region, source, permitted use of [provider data](../household/privacy.md) and budget. At example list rates the web service is $10/month, worker $25, single-node PostgreSQL from $15 and Spaces Standard from $5. That is about $55/month before jobs, traffic, larger plans, inference and both project computers. A single-node database lacks high availability. Check [prices and spending limits](../operations/providers.md#estimate-the-cost) before creating resources or testing. Do not start an unapproved paid route.
- **Access.** Confirm a funded team with [session updates, available sandbox capacity](../operations/projects.md#1-check-eligibility-and-prepare-the-worker) and access to both [DeepSeek models](../operations/providers.md#digitalocean-open-models). An operator needs project, VPC, database, app, storage and Harness configuration access. The running app gets separate limited credentials. A DigitalOcean project groups resources. It does not isolate team-wide access.
- **Exposure.** Confirm an internet-facing HTTPS sign-in page, public information pages, readiness and authenticated endpoints, including the Projects callback. Public registration stays off. Keep PostgreSQL restricted. Do not add real household information during verification.
- **Source.** Use a GitHub repository the operator controls and [grant App Platform access](https://docs.digitalocean.com/products/app-platform/how-to/create-apps/) to just that repository. Preserve other grants. Keep automatic deploys off. Never publish a private fork to fix access.

### Prepare your own repository

If you already control the repository and its `main` branch contains the reviewed commit, continue to [check your tools](#check-your-tools). Otherwise, create an **empty** GitHub repository under your account. Choose private visibility for a household copy. Leave out the initial README, license and gitignore. Use the following commands in a fresh directory, replacing `OWNER/REPOSITORY` with that empty repository.

```bash
git clone --origin upstream --branch v0.1.2 https://github.com/joethehuman/Sammy.git
cd Sammy
git switch -c main
git remote add origin https://github.com/OWNER/REPOSITORY.git
git remote -v
git rev-parse HEAD
```

Check that `origin` points to your new empty repository and `upstream` points to the original project. Compare the full commit ID with the [published release](https://github.com/joethehuman/Sammy/releases/tag/v0.1.2). Push only the reviewed source.

The commands above pin [0.1.2](https://github.com/joethehuman/Sammy/tree/v0.1.2/docs). Use that checkout’s guides for its screen names. On main, **Models & tools** combines Models, Connections and household tool switches. **Settings** includes custom instructions.

```bash
git push --set-upstream origin main
```

If GitHub refuses to create the included checks workflow, use a GitHub sign-in authorized to write workflows in your copy. Do not force a push. Keep [installation records](../operations/digitalocean-lifecycle.md), credentials and backups outside Git even in a private repository. Check the Actions settings and included runner minutes before opening pull requests in a private copy. Grant App Platform access to **your copy**. Later, review a new release before updating `main` and follow [the upgrade guide](../operations/upgrade.md).

### Check your tools

Use Bash from the repo root, [Node and pnpm](prerequisites.md#1-node-and-pnpm), Git, a recent authenticated [doctl](https://docs.digitalocean.com/reference/doctl/how-to/install/), jq, curl 7.76 or newer, OpenSSL and Python 3. Start a clean shell without `.env.local`, inherited app settings or DigitalOcean token overrides. Keep tracing and verbose HTTP logging off. For an offline recovery test, install [PostgreSQL tools](prerequisites.md#2-postgresql-tools) matching the major version you provision.

Run [`doctl auth list`](https://docs.digitalocean.com/reference/doctl/reference/auth/list/) and set `do_context` to the operator-approved login. The commands below specify this context on every request, including database token reads. This leaves the machine’s default login unchanged. If the account check returns 401, confirm or renew that login with the operator. Only use the authorized login.

```bash
set +x
set -o pipefail
umask 077
do_context=YOUR_AUTHORIZED_CONTEXT
doctl --context "${do_context:?}" account get -o json |
  jq -e 'if type=="array" then .[0] else . end | {team:.team.name,status}'
```

Check that the name matches the intended team and its status is `active`. Confirm the same team in the control panel before creating keys or storage. Keep this Bash session for the following guides.

```bash
doctl --context "${do_context:?}" harness-runtime config create --help
git status --short
reviewed_sha=$(git rev-parse HEAD)
git ls-remote origin refs/heads/main
pnpm install --frozen-lockfile
pnpm run check:offline setup models
private_dir=$(mktemp -d "${TMPDIR:-/tmp}/sammy.XXXXXXXX")
```

Stop on errors. Confirm a clean tree and matching full hashes for local HEAD and remote `main`. Keep this branch stable during deployment. Run installation commands before supplying secrets. Use a private, nonsynced directory outside the checkout for transient files, ideally on encrypted storage. Prefer a secret manager and short-lived pipes. Keep secret values out of command arguments, source, transcripts, logs and terminal output.

Keep a private record of the **team, region, name, reviewed commit and returned IDs** as each step succeeds. If a create times out, look up the exact name and verify ownership before retrying. Never guess by list position or use an upsert. If interrupted, [resume from the recorded state](../operations/digitalocean-lifecycle.md#resume-a-partial-install).

## 2. Create an isolated project and network

Choose an unused name and an [App Platform region and VPC datacenter pair](https://docs.digitalocean.com/products/app-platform/how-to/enable-vpc/). For example, `nyc` uses `nyc1` and `ric` uses `ric1`. Confirm the database plan, Spaces and app are available there. Sample values below are for a new staging install. Set `source_repo` to the GitHub owner and repository from the previous step.

```bash
source_repo=OWNER/REPOSITORY
install_name="sammy-$(openssl rand -hex 4)"
app_region=nyc
region=nyc1
db_name="$install_name-pg"
bucket="$install_name-media"
doctl --context "${do_context:?}" apps list-regions
doctl --context "${do_context:?}" databases options regions --engine pg
doctl --context "${do_context:?}" vpcs list -o json |
  jq -r --arg r "${region:?}" 'any(.[]; .region==$r and .default==true)'
```

**First use of a datacenter.** The last check prints whether the selected region has a default network. If it prints `false`, confirm in the control panel. [DigitalOcean makes the first VPC in a region its default](https://docs.digitalocean.com/reference/api/reference/vpcs/). With the team owner’s agreement, create a permanent regional default first or choose a region with one. Keep the default separate from the dedicated Sammy network so teardown can leave shared infrastructure alone.

The following [creates a project](https://docs.digitalocean.com/reference/doctl/reference/projects/create/) and a [dedicated VPC](https://docs.digitalocean.com/reference/doctl/reference/vpcs/create/). Keep all existing resources in their original locations.

```bash
project_id=$(doctl --context "${do_context:?}" --http-retry-max 0 projects create --name "$install_name" \
  --purpose "Household application" --environment Staging --format ID --no-header)
doctl --context "${do_context:?}" projects get "${project_id:?}" -o json | jq -e --arg id "$project_id" --arg name "$install_name" '
  if type=="array" then .[0] else . end | .id==$id and .name==$name and .is_default==false'
```

Require `true` before continuing. A VPC is a team resource, tracked separately from the project.

```bash
doctl --context "${do_context:?}" --http-retry-max 0 vpcs create --name "$install_name-net" --region "$region" \
  -o json > "$private_dir/network.json"
vpc_id=$(jq -er 'if type=="array" then .[0] else . end | .id' "$private_dir/network.json")
vpc_cidr=$(doctl --context "${do_context:?}" vpcs get "${vpc_id:?}" -o json | jq -er \
  --arg id "$vpc_id" --arg name "$install_name-net" --arg region "$region" '
  if type=="array" then .[0] else . end |
  select(.id==$id and .name==$name and .region==$region and .default!=true) | .ip_range')
```

Require a nonempty CIDR for this dedicated network. If it became the regional default, leave it intact. Verify it with the operator, choose a second unique VPC name for both commands in this block and repeat only this network step. Preserve the project ID.

### Private inference DNS

A key restricted to the app VPC needs the [VPC-local resolver](https://docs.digitalocean.com/products/networking/vpc/how-to/use-local-dns-resolver/). App Platform can reach the private database yet return HTTP 403 from inference through public DNS. Calculate the resolver from the actual range.

```bash
resolver=$(python3 -c 'import ipaddress,sys; print(ipaddress.IPv4Network(sys.argv[1])[-2])' "${vpc_cidr:?}")
```

The draft below supplies `DO_INFERENCE_VPC_DNS` only to web and worker. The endpoint and TLS hostname stay unchanged. Lookup errors stop the request. The helper has its own credential and network.

## 3. Prepare the database and keys

1. Use a fixed approved public IPv4 for a temporary setup window or a trusted machine inside the dedicated VPC. Follow [managed PostgreSQL](../operations/managed-postgres.md#create-the-cluster) through **Check the roles** in this shell. Keep `db_id`, the approved administration path and the resulting files for setup. Use the private database host for every deployed component. The migration job owns the schema. Web and worker use `sammy_web`, which has restricted grants and row security.
2. In the control panel, [create a Standard Spaces bucket](https://docs.digitalocean.com/products/spaces/how-to/create/) named `$bucket` in the chosen region **and the newly created project**. Leave listing restricted, objects private and CDN off. Use [a limited key](https://docs.digitalocean.com/products/spaces/how-to/manage-access/) with **Read/Write/Delete** for objects in this bucket alone. Creating the bucket in the control panel avoids issuing a team-wide S3 key. Keep the key ID and secret in the operator’s secret manager. Confirm the bucket region slug before using it below.
3. Create the [Flash key](../operations/providers.md#digitalocean-open-models) in the control panel for this VPC. Keep the Pro helper key separate. Use a different name for each installation and role.
4. Generate `BETTER_AUTH_SECRET` once, store it with the [recovery material](../operations/backup.md) and reuse the same value across all components and future releases.

**Agent handoff.** DigitalOcean creates [model access keys](https://docs.digitalocean.com/products/inference/how-to/manage-model-access-keys/) in the control panel and shows each secret once. If the agent cannot use that panel securely, give the operator the team, key names, exact models, [router restrictions](../operations/providers.md#digitalocean-open-models), VPC choices and secret-manager destinations. Ask for confirmation when the entries are ready. Never ask for the values in chat or substitute a full-access token.

Before dismissing a one-time secret, confirm the expected entry exists in the secret manager without printing it. If transfer fails and the value is lost, check for consumers and revoke only the unused key you just created before replacing it.

The example below reads single-line secrets from files. Have your secret manager write `flash.key`, `spaces.id` and `spaces.key` under `$private_dir` with mode 600. Use `openssl rand -hex 32 > "$private_dir/auth.key"` only once for this new household. Preserve the original outside the temporary directory. Keep the helper key, session token, database administrator and owner sign-in credentials out of these four files.

## 4. Deploy from the reviewed source

### Optional separate worker

The full deployment uses the [worker](../../infra/worker.example.yaml) with project bundles alongside [web and migrations](../../infra/app.example.yaml). Web still handles browser turns. Only the worker runs background queues. The [Node buildpack](https://docs.digitalocean.com/products/app-platform/reference/buildpacks/nodejs/) builds the site before pruning development dependencies, so leave the web build command blank. For a smaller installation, the web template alone runs both queues and browser turns. Follow [the in-process build instructions](../operations/projects.md#1-check-eligibility-and-prepare-the-worker) if using Projects without a worker.

Prepare a credential-free draft. This example converts the templates to JSON to keep strings like `"off"` intact through different YAML parsers.

```bash
draft="$private_dir/draft.json"
node --input-type=module - "$source_repo" "$install_name" "$app_region" "$vpc_id" "$resolver" "$region" "$bucket" <<'NODE' > "$draft"
import { readFileSync } from 'node:fs'
import { parse } from 'yaml'
const [repo, name, region, id, dns, bucketRegion, bucket] = process.argv.slice(2)
const read = part => parse(readFileSync('infra/' + part + '.example.yaml', 'utf8'))
const spec = { ...read('app'), ...read('worker'), name, region, vpc: {id} }
const [web] = spec.services, [worker] = spec.workers
for (const c of [web, worker, ...spec.jobs]) c.github.repo = repo
web.envs.find(e => e.key === 'SAMMY_WEB_WORKERS').value = 'off'
worker.build_command = 'node scripts/build-computer-bundles.mjs'
for (const c of [web, worker]) {
  for (const [key, value] of Object.entries({
    DO_INFERENCE_MODELS: 'deepseek-v4.1-flash', DO_INFERENCE_VPC_DNS: dns,
    SPACES_REGION: bucketRegion,
    SPACES_BUCKET: bucket
  })) c.envs.push({key, value, scope:'RUN_TIME'})
  for (const key of ['SPACES_ACCESS_KEY_ID','SPACES_SECRET_ACCESS_KEY'])
    c.envs.push({key, type:'SECRET', scope:'RUN_TIME'})
}
console.log(JSON.stringify(spec))
NODE
node scripts/hosting.mjs draft "$draft"
doctl --context "${do_context:?}" apps spec validate --schema-only "$draft" >/dev/null
```

Check the [draft](../../scripts/hosting.mjs) and [local schema](https://docs.digitalocean.com/reference/doctl/reference/apps/spec/validate/) before injecting credentials. Require the separate worker result. Confirm every source, VPC, region, bucket name and resolver, plus the worker’s bundle command. Keep `SAMMY_DO_INGRESS=1` and the public listener only behind App Platform ingress. Use the following filter to fill this draft with **runtime-only** component credentials. Do not display its output.

```bash
jq -e --rawfile web "$private_dir/sammy_web.url" --rawfile owner "$private_dir/sammy_owner.url" \
  --rawfile ca "$private_dir/ca.pem" --rawfile secret "$private_dir/auth.key" \
  --rawfile flash "$private_dir/flash.key" --rawfile sid "$private_dir/spaces.id" \
  --rawfile skey "$private_dir/spaces.key" '
  def value: if type=="string" then sub("[\r\n]+$";"") else "" end |
    if length>0 then . else error("missing credential") end;
  def fill($db):
    {DATABASE_URL:$db, DATABASE_CA:$ca, BETTER_AUTH_SECRET:$secret,
     DO_INFERENCE_API_KEY:$flash, SPACES_ACCESS_KEY_ID:$sid, SPACES_SECRET_ACCESS_KEY:$skey} as $values |
    .envs |= map(if .type=="SECRET" then .value=($values[.key]|value) else . end);
  .jobs[] |= fill($owner) | .services[] |= fill($web) | .workers[] |= fill($web)
' "$draft" > "$private_dir/create.json"
```

Confirm the migration login appears only on `migrate`. Web and worker must both use the restricted login. Only the migration job sets `RUNTIME_DB_ROLE=sammy_web`. Review [secret handling](https://docs.digitalocean.com/products/app-platform/how-to/use-environment-variables/). Avoid diagnostic commands that echo a populated spec. The following [creates a billable app](https://docs.digitalocean.com/reference/doctl/reference/apps/create/). Omitting `--project-id` would target the default project.

```bash
test "$(git ls-remote origin refs/heads/main | cut -f1)" = "$reviewed_sha" &&
  app_id=$(doctl --context "${do_context:?}" --http-retry-max 0 apps create --project-id "${project_id:?}" \
    --spec "$private_dir/create.json" --format ID --no-header)
```

Record `app_id`. Delete the populated draft after preserving recovery secrets. Wait for the app’s private egress addresses. Filter the app record before displaying anything. Stop if the project, source, region or VPC differs. Rerun only these reads while provisioning.

```bash
sammy_app_record() {
  doctl --context "${do_context:?}" apps get "${app_id:?}" -o json | jq -e \
    --arg a "$app_id" --arg p "$project_id" --arg v "$vpc_id" --arg r "$app_region" \
    --arg src "$source_repo" --arg name "$install_name" '
    if type=="array" then .[0] else . end |
    select(.id==$a and .project_id==$p and .vpc.id==$v and .spec.region==$r and
      .spec.name==$name and ([.spec.services[],.spec.jobs[],.spec.workers[]] |
      length==3 and all(.github.repo==$src and .github.branch=="main" and
      (.github.deploy_on_push!=true))))'
}
sammy_app_record | node scripts/hosting.mjs egress "$vpc_id" > "$private_dir/egress.txt"
BETTER_AUTH_URL=$(sammy_app_record | jq -er '.default_ingress | select(startswith("https://")) | rtrimstr("/")')
doctl --context "${do_context:?}" projects resources list "$project_id" --format URN
```

Never run `sammy_app_record` unfiltered. Confirm exactly `do:app:$app_id`, `do:dbaas:$db_id` and `do:space:$bucket`. Check the resolved `${APP_URL}` matches `BETTER_AUTH_URL` on all components. Use that exact origin without a path for owner setup and project tools.

### Verify each deployment

Use these checks now and after every change. An older revision can still answer during a failed rollout. Select the exact attempted deployment from the history and set `deployment_id`. Expect it to finish as `ACTIVE` and become the current release.

```bash
doctl --context "${do_context:?}" apps list-deployments "$app_id" --format ID,Phase,Created
sammy_app_record | jq -e --arg release "${deployment_id:?}" '
  .active_deployment.id==$release and .in_progress_deployment==null and .pending_deployment==null'
doctl --context "${do_context:?}" apps get-deployment "$app_id" "$deployment_id" -o json |
  node scripts/hosting.mjs deployment "$reviewed_sha" --worker
doctl --context "${do_context:?}" apps logs "$app_id" migrate --deployment "$deployment_id" --type deploy |
  grep -E 'Sammy database migrations applied through|Runtime grants applied'
curl -fsS "${BETTER_AUTH_URL:?}/api/ready"
```

Require `true`, matching web, worker and migration commits, a successful pre-deploy job through the last [migration](../../db/), runtime grants and HTTP 200 with `{"status":"ready"}`. Confirm `worker_started` in worker logs for this deployment.

From a private interactive terminal, [open the deployed web console](https://docs.digitalocean.com/reference/doctl/reference/apps/console/). Run the same check again with `component=worker`. Never print the environment.

```bash
component=web
doctl --context "${do_context:?}" apps console "${app_id:?}" "${component:?}" --deployment "${deployment_id:?}"
```

**Inside that console**, run `node --import tsx scripts/doctor.ts --database`, then `exit`. Require **OK** for Web settings, Node.js and Restricted database and schema on both services. Never substitute owner credentials to repair readiness.

- In the separate-worker layout, **Missing project bundles here** on web is expected once Projects is connected. It is a deployment error on the worker.
- The doctor reports catalog defaults. For the restricted Flash key, check the [saved choices](../operations/providers.md#digitalocean-open-models) and live requests before drawing conclusions from a default model warning.

If a migration failed, inspect that job’s private logs, verify TLS, roles and network rules, and fix the cause. Retry only a confirmed failed release with no pending deployment, using the [release procedure](../operations/digitalocean-lifecycle.md#release-a-new-commit). A retry can incur charges.

## 5. Create the owner and restrict the database

Use the same terminal and the [administration window](../operations/managed-postgres.md#open-a-setup-window) from step 3. Set `OWNER_EMAIL` to the operator’s chosen address. The setup program prompts privately for a unique 16–128 character **household password**. For an unattended run inject `OWNER_PASSWORD` from the operator’s secret store inside this subshell in place of `unset`. Keep both owner variables out of deployed services.

```bash
(
  export OWNER_EMAIL="${OWNER_EMAIL:?}" BETTER_AUTH_URL="${BETTER_AUTH_URL:?}"
  unset OWNER_PASSWORD
  export DATABASE_URL="$(cat "$private_dir/setup.url")" DATABASE_CA="$(cat "$private_dir/ca.pem")"
  export RUNTIME_DB_ROLE=sammy_web BETTER_AUTH_SECRET="$(cat "$private_dir/auth.key")"
  sammy_pg_window pnpm run setup
)
sammy_pg_initial_rules
```

Require a successful owner receipt. Repeating setup for the same address preserves its password. If another owner exists, check the destination. Now [trust only the app](../operations/managed-postgres.md#trust-only-the-app) using `egress.txt`. Confirm there is no remaining setup IP or subnet rule and check readiness again. Remove transient database URLs when no longer needed. Keep [recovery secrets](../operations/backup.md) separately.

Sign in as owner at `$BETTER_AUTH_URL/sign-in`. Confirm the time zone in **Settings**. Check [custom instructions](../household/sammy.md), [parental controls](../household/controls.md) and [review behavior](../household/reviews.md). In **Overview**, create two fictional members. Choose **On request** memory for the first and **Off** for the second. Keep Projects off for the second member. Before sending any message, select [Flash for the eight app-side roles](../operations/providers.md#digitalocean-open-models). Keep image generation off. Choose the helper in step 6. [Verify a reviewed exchange](../operations/providers.md#first-real-answer) using the saved choices.

## 6. Connect Projects

Now the final HTTPS hostname exists. Follow [Projects steps 1–3](../operations/projects.md#1-check-eligibility-and-prepare-the-worker) in this shell, using the separate **Pro** key and the two new configuration IDs. Choose the session token or renewable OAuth. For the token example below, have the secret manager supply the dedicated expiring token in `$private_dir/session.key` with mode 600. Verify its exact scopes and the operator’s approval of team-wide session access. Leave unrelated credentials absent.

Make a single change to the **live spec** for this new app. Use the saved IDs, preserve encrypted values and keep the migration job free of all model and session credentials. The example rejects pre-existing project settings. For OAuth, use the [enrollment method](../operations/projects.md#3-authorize-session-operations) and omit the token field and file.

```bash
sammy_app_record | jq -e 'select(.in_progress_deployment==null and .pending_deployment==null) |
  .spec' > "$private_dir/live.json"
jq -e --arg h "${helper_id:?}" --arg v "${verifier_id:?}" --rawfile token "$private_dir/session.key" '
  def runtime($k;$v): {key:$k,value:$v,scope:"RUN_TIME",type:"GENERAL"};
  def connect: .envs += [
    runtime("SAMMY_WORKSPACE_AUTH";"token"),
    runtime("SAMMY_WORKSPACE_CONFIG_ID";$v),
    runtime("SAMMY_MANAGED_MODEL_CONFIGS";({project:{"deepseek-v4-pro-0813":$h}}|tojson)),
    (runtime("SAMMY_WORKSPACE_TOKEN";($token|sub("[\r\n]+$";""))) | .type="SECRET")];
  select($h!=$v and ($token|length)>0) |
  select(all(.services[].envs[],.workers[].envs[],.jobs[].envs[];
    (.key|test("^SAMMY_(WORKSPACE_|MANAGED_MODEL_CONFIGS)")|not) and
    (.type!="SECRET" or (.scope=="RUN_TIME" and (.value|startswith("EV[")))))) |
  .services[] |= connect | .workers[] |= connect
' "$private_dir/live.json" > "$private_dir/connected.json"
doctl --context "${do_context:?}" apps spec validate --schema-only "$private_dir/connected.json" >/dev/null 2>&1
```

Require a successful schema check. Inspect only a redacted copy on failure. Verify no concurrent changes and no unrelated edits. Stop on a mismatch. Use [`--update-sources`](https://docs.digitalocean.com/reference/doctl/reference/apps/update/) when updating configuration and source together. A configuration-only update may retain older code. Keep `live.json` and `connected.json` private, then remove both after verifying the deployment. The following deploys the spec and reviewed branch.

```bash
test "$(git ls-remote origin refs/heads/main | cut -f1)" = "$reviewed_sha" &&
  sammy_app_record | jq -e 'select(.in_progress_deployment==null and .pending_deployment==null) |
    .spec' | cmp - "$private_dir/live.json" &&
  doctl --context "${do_context:?}" --http-retry-max 0 apps update "$app_id" --spec "$private_dir/connected.json" \
    --update-sources --format ID --no-header
```

Repeat [deployment verification](#verify-each-deployment) with the new release ID. Check the private egress list still matches PostgreSQL and verify both [configuration policies](../operations/projects.md#check-both-configurations). Confirm all [nine model roles](../operations/providers.md#digitalocean-open-models) in **Models & tools → Models** and check **Connection details** as owner.

## 7. Prove the installation works

Use approved, invented inputs. Metered checks use the selected accounts. A successful build or health response alone leaves all model access untested.

| Check | Required evidence |
| --- | --- |
| Access | Owner and two member logins work. Signed-out visits to household pages require login. Signup stays closed. One member cannot read the other’s conversation. |
| Chat and memory | A streamed answer, both question and answer reviews on that exchange, a useful follow-up, one explicitly requested [memory](../household/memory.md) visible only for the permitted member. Check household and provider activity for Flash. |
| Controls | Save a fictional instruction, edit it and save again. Use the previous text as a draft, then save it to restore the first version. Temporarily set [quiet hours](../household/controls.md) for one member. Confirm a new message is blocked for that member while the other can use chat. Restore the requested settings. |
| Projects | Perform the [workbook test](../operations/projects.md#workbook-test). Check actual cells, Pro helper, independent verifier, Flash approval, one saved result, denied access, revocation and both session cleanups. Test [preview review](../operations/projects.md#preview-review) with a one-page PDF and inspect the rendered page. |
| Storage | Upload a disposable private marker using the scoped key. Verify authenticated bytes match, anonymous object reads and bucket listings are denied, then delete the marker and check absence. Generated project downloads live in PostgreSQL and do not prove Spaces works. |
| Recovery | Check [backup dates and coverage](../operations/backup.md#manual-and-hosted-snapshots) against the first household records. Test restoration to an isolated destination before relying on real household data. Report which checks ran and what remains unverified. |

Show the owner [the recommended profile settings](../household/controls.md#recommended-profile-settings). This setup supports **Automatic memory** with the DigitalOcean models already configured. Explain background processing and costs, then let the owner choose for each profile. If approved, [check a natural example](../household/memory.md#choose-a-mode) together. Leave handheld transcription off on this path. It requires [separate OpenAI voice setup](../operations/providers.md#voice-and-dictation) and permission to send audio before release.

[Hand over the installation](../operations/digitalocean-lifecycle.md#hand-off-the-installation), remove transient files and record any remaining blockers. If the team cannot update session settings, identify that exact operation and report the incomplete project test. Do not broaden permissions or claim success based on chat alone.
