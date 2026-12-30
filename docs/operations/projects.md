# Enable Projects and files

Complete this part of the [DigitalOcean deployment](../start/digitalocean.md) once the app has its final HTTPS address. A project can send its assignment, selected files and tool results to a remote helper. Review [what leaves the installation](../household/privacy.md) before allowing access.

## Understand what runs where

| Component | Work and credentials |
| --- | --- |
| Web and background queues | Enforce household rules and store history and recoverable files. Use the app’s inference key for Sammy and reviewers, plus a dedicated credential to control Harness sessions. |
| Project helper | OpenCode runs on DigitalOcean Harness Runtime. Its own inference key is bound to the model endpoint. Sammy gives its only tool connection a credential bound to the profile, turn and running session. |
| Verifier | A second sandbox checks workbooks and rebuilds games. It has no model, credentials or allowed egress. The app reviews results and previews separately. |

Budget for [both computers](https://docs.digitalocean.com/products/managed-agents/agent-harness-runtime/details/pricing/), [inference](https://docs.digitalocean.com/products/inference/details/pricing/), reviews, retries and any enabled tools. An [OpenAI Direct route](https://developers.openai.com/api/docs/pricing) bills OpenAI even on a DigitalOcean computer. [`SAMMY_PROJECT_BUDGET_USD`](configuration.md#research-and-project-computers) covers estimated project web and image tool reservations only.

## 1. Check eligibility and prepare the worker

- Confirm a [funded team](https://docs.digitalocean.com/products/managed-agents/agent-harness-runtime/quickstart/) with capacity for two concurrent `mars-2vcpu-4gb` sessions. [Tier 1 and higher](https://docs.digitalocean.com/products/managed-agents/agent-harness-runtime/details/limits/) support that size. Check remaining session capacity separately.
- Check that the team can [update session settings](https://docs.digitalocean.com/products/managed-agents/agent-harness-runtime/how-to/edit-session-configuration/). Sammy creates a session, then uses its returned ID to bind the tool credential via `PATCH`. A team without this feature can reach creation and receive 403 on the update. Request enablement from DigitalOcean if needed. Report Projects as incomplete until the [live test](#workbook-test) passes.
- Use the final `BETTER_AUTH_URL`, a public HTTPS origin on port 443. Forward POST to [`/api/project-tools/mcp`](../../app/api/project-tools/mcp/route.ts) with `Authorization` intact. A browser challenge or redirect breaks the callback. Anonymous MCP discovery can succeed. An anonymous JSON-RPC `tools/call` with a request ID must return HTTP 401.
- Build the pinned guest tools on the process running background work. The build needs Git and HTTPS and checks downloads for both CPU architectures and game tools. Keep runtime credentials out of builds.

For a [separate worker](../start/digitalocean.md#optional-separate-worker), enable `build_command: node scripts/build-computer-bundles.mjs` in the [worker spec](../../infra/worker.example.yaml) and set `SAMMY_WEB_WORKERS=off` on web only. Include `workspace/bundles/` in the worker image. If web runs the queues, use that [additional build command](https://docs.digitalocean.com/products/app-platform/how-to/build-run-commands/) on web instead. For self-managed builds use `pnpm run build:projects` or add `pnpm bundles` to the worker build.

## 2. Create a helper configuration and an isolated verifier

For DigitalOcean open models, use the [restricted app key](providers.md#use-a-restricted-digitalocean-key) for Flash. In the DigitalOcean control panel create a **separate [model access key](https://docs.digitalocean.com/products/inference/how-to/manage-model-access-keys/)** with `deepseek-v4-pro-0813` as its only foundation model. [Check router access separately](providers.md#digitalocean-open-models). Choose **No VPC network** for this key. [Harness cannot use VPC-restricted model keys](https://docs.digitalocean.com/products/managed-agents/agent-harness-runtime/details/limits/). The web app and worker can keep their VPC restriction.

The [helper template](../../infra/managed/project.yaml) uses the OpenAI-compatible slot `OPENAI_API_KEY` for either provider. On the DigitalOcean path, fill the slot with the **DigitalOcean** helper key. Leave the app’s `OPENAI_API_KEY` unset.

| [Project work](../../lib/household-models.ts) selection | Helper `MODEL` | `OPENAI_BASE_URL` and inference secret URL | Inference host |
| --- | --- | --- | --- |
| `deepseek-v4-pro-0813` | `deepseek-v4-pro-0813` | `https://inference.do-ai.run/v1` | `inference.do-ai.run` |
| `direct:gpt-6.1-terra` | `gpt-6.1-terra` | `https://api.openai.com/v1` | `api.openai.com` |

Use Bash at the repo root after installing dependencies. Supply `install_name` (a short, unique lowercase app name), `private_dir` (a private directory outside Git) and the actual `BETTER_AUTH_URL`. The following creates two local drafts and refuses to overwrite existing ones.

```bash
set +x
umask 077
helper_name="${install_name:?}-project-v1"
verifier_name="${install_name:?}-verifier-v1"
node --import tsx - "${private_dir:?}" "${BETTER_AUTH_URL:?}" "$helper_name" "$verifier_name" <<'NODE'
const { readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { projectCallback } = require('./lib/installation.ts')
const [dir, origin, helper, verifier] = process.argv.slice(2)
const endpoint = projectCallback(origin)
if (!endpoint || endpoint.hostname === 'sammy.example') throw Error('Check the final HTTPS origin')
for (const [kind, name] of [['project', helper], ['verifier', verifier]]) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw Error('Check the installation name')
  const spec = readFileSync('infra/managed/' + kind + '.yaml', 'utf8')
    .replace('name: sammy-' + kind, 'name: ' + name)
    .replaceAll('sammy.example', endpoint.hostname)
  writeFileSync(join(dir, kind + '.yaml'), spec, { flag: 'wx', mode: 0o600 })
}
NODE
```

Check both callback URLs and the allowed host list. Leave `FAMILY_MCP_TOKEN` set to `unbound-project`. Use only `family` for MCP and only the inference and callback hosts in the [egress list](https://docs.digitalocean.com/products/managed-agents/agent-harness-runtime/concepts/egress/). The platform can also allow its own infrastructure hosts. Keep [verifier.yaml](../../infra/managed/verifier.yaml) at `harness: none` and `egress: []`. For a different provider, update all fields in its row above and use a key for that provider.

**The next commands create remote resources.** Keep `do_context` set to [the verified operator login](../start/digitalocean.md#1-check-the-account-and-source). Choose [team-unique names](https://docs.digitalocean.com/reference/doctl/reference/harness-runtime/config/create/) for these immutable configurations. Point `HELPER_KEY_FILE` to a protected temporary file containing only the helper key, or replace the input redirection with a pipe from a secret manager. Keep credential values out of YAML, arguments and logs.

```bash
helper_id=$(doctl --context "${do_context:?}" --http-retry-max 0 harness-runtime config create --name "$helper_name" \
  --spec "$private_dir/project.yaml" --secret OPENAI_API_KEY=- \
  --format ID --no-header < "${HELPER_KEY_FILE:?}")
```

Record the returned UUID privately, then remove the temporary key file. On timeout or missing ID for either command, find the exact name with `doctl --context "${do_context:?}" harness-runtime config list` before retrying. Confirm helper creation before continuing.

```bash
verifier_id=$(doctl --context "${do_context:?}" --http-retry-max 0 harness-runtime config create --name "$verifier_name" \
  --spec "$private_dir/verifier.yaml" --format ID --no-header)
```

Record this UUID too. Configure the following on **web and worker** at runtime. Replace `HELPER_CONFIG_UUID` with `$helper_id` and `VERIFIER_CONFIG_UUID` with `$verifier_id`. Use distinct lowercase UUIDs, one helper per exact model selection including any `direct:` prefix.

```dotenv
SAMMY_MANAGED_MODEL_CONFIGS={"project":{"deepseek-v4-pro-0813":"HELPER_CONFIG_UUID"}}
SAMMY_WORKSPACE_CONFIG_ID=VERIFIER_CONFIG_UUID
```

## 3. Authorize session operations

Choose one method. Authorize the runtime separately from the operator who provisions infrastructure. The [Harness API](https://docs.digitalocean.com/reference/api/reference/harness-runtime/) permissions **extend across the team**. Configuring two UUIDs controls Sammy’s choices but does not limit the token to one DigitalOcean project. Get approval for this scope. Keep the account’s provisioning credential out of the app, helper and verifier.

| Required scope | What Sammy uses it for |
| --- | --- |
| `agent_harness_session:create` | Create sessions |
| `agent_harness_session:read` | Read configurations, sessions, events and results |
| `agent_harness_session:operate` | Send work, transfer files and run verification commands |
| `agent_harness_session:manage` | Update the session secret and destroy sessions |

**Token.** In **Account → API → Tokens**, [generate a personal access token](https://docs.digitalocean.com/reference/api/create-personal-access-token/) with a dedicated name, finite expiration and **Custom Scopes**. Choose only the four above. Leave sharing off. Save the one-time value in a secret manager, record its expiry and plan [rotation](#rotate-the-session-token). Set `SAMMY_WORKSPACE_AUTH=token` and inject `SAMMY_WORKSPACE_TOKEN` as an encrypted runtime secret on web and worker only.

**OAuth.** Set `SAMMY_WORKSPACE_AUTH=oauth` on both components and omit the token. Enroll a dedicated renewable grant once using the migration login, CA and original `BETTER_AUTH_SECRET`. The restricted runtime can refresh this grant. Supply a JSON object through a secret manager or protected file containing `clientId`, `accessToken`, `refreshToken`, numeric `expiresAt` in Unix milliseconds and `scope` as a space-separated string of exactly the four scopes above. Enrollment replaces any existing workspace grant.

```sh
node --experimental-strip-types scripts/enroll-sender.ts --workspace < "$WORKSPACE_GRANT_FILE"
```

## 4. Verify before granting access

Deploy the runtime settings and bundle build together. Check the active web and worker revisions and migration as described in the [hosting guide](../start/digitalocean.md). Run `pnpm run doctor --database` in a trusted environment with the **restricted runtime** settings. In an App Platform runtime use `node --import tsx scripts/doctor.ts --database`. Check bundles on the process running queues. The doctor uses default models, so it can flag chat and workspace on a Flash-only key even when the saved choices are valid.

In **Household → Models**, save the [DigitalOcean open models](providers.md#digitalocean-open-models), including **DeepSeek V4 Pro 0813** for **Project work** and **DeepSeek V4.1 Flash** for both project reviewers. Check saved settings in **Connections** and verify a [reviewed chat](providers.md#first-real-answer). Keep unrelated tools off.

### Check both configurations

Run this in the worker’s runtime shell (web for in-process queues) with the deployed settings. It reads two configurations, starts no sessions and sends no inference requests. OAuth may refresh its grant. For another route, change `selection` first.

```bash
node --import tsx - <<'NODE'
const { configForModel, verifierConfig } = require('./lib/managed-config.ts')
const { providerJson, verifiedModel } = require('./lib/managed-provider.ts')
const { privateSandboxManifest } = require('./lib/workspace-sandbox.ts')
async function check() {
  const selection = 'deepseek-v4-pro-0813'
  const helper = configForModel('project', selection)
  const verifier = verifierConfig()
  if (!helper || !verifier) throw Error()
  await verifiedModel(helper, 'project', AbortSignal.timeout(15000), selection)
  const { config } = await providerJson('/configs/' + verifier, 'GET')
  if (config?.id !== verifier || !privateSandboxManifest(config.manifest)) throw Error()
  console.log('Helper and verifier policies matched')
}
check().catch(() => {
  console.error('Check session authorization, model, origin and policies')
  process.exitCode = 1
}).finally(() => require('./lib/db.ts').db.end())
NODE
```

Expect **Helper and verifier policies matched**. Only a live project proves session updates, inference and cleanup. For an offline handoff and revocation exercise see [database rehearsal](../development/database.md#rehearse-a-change-locally) with `--projects`.

### Workbook test

Confirm costs and data transfer for one fictional project. In [Parental controls](../household/controls.md), set **Projects & files** to **Keep off** for the second profile. Let just the test profile **Follow household**. Enable the tool under **Settings → Household tools**, sign in as the permitted member and send this request.

> Start a project and give me a downloadable Excel workbook called planets.xlsx with one sheet named Planets. Use Name and Moons as column headers. Add Earth with 1 and Mars with 2. Use plain values.

| Check | Expected result |
| --- | --- |
| [Worker logs](diagnostics.md#provider-refusals-and-retries) | Follow `source=sammy_project` for the same `turnId` across attempts. Look for `managed_computer_bound` with the chosen helper model, `sandbox_ready` for the helper and **`sandbox_opened` for the verifier**. |
| Review | `artifact_checked` with `tool=xlsx`, `inference` with the intended project reviewer, `review` with `reason=allowed` and `published` with `hasFile=true`. |
| Download | One current file in Saved. Open the actual workbook and verify one Planets sheet with both headers in row 1, Earth and Mars in A2 and A3 and numbers 1 and 2 in B2 and B3. |
| Permissions | Signed-out visitors and the second member cannot open the same download. Revoke the first profile’s permission and verify it cannot start another project. Existing approved files can remain readable. Restore only intended grants. |
| Cleanup | Capture both session IDs as described below. Check worker logs for `sandbox_removed`. Confirm both sessions were destroyed, including retries. Investigate outstanding `cleanup_error` or `cleanup_retry` events before declaring success. |

While the test runs, [list sessions for each configuration](https://docs.digitalocean.com/reference/doctl/reference/harness-runtime/config/list-sessions/). Save the IDs for this trial window in the private record. Include retried sessions.

```bash
for config_id in "${helper_id:?}" "${verifier_id:?}"; do
  doctl --context "${do_context:?}" harness-runtime config list-sessions "$config_id" \
    --format SessionID,ConfigID,Status,CreatedAt --no-header
done
```

After cleanup, check each saved ID with `doctl --context "${do_context:?}" harness-runtime show "$session_id" --format SessionID,ConfigID,Status` or [the session API](https://docs.digitalocean.com/reference/api/reference/harness-runtime/). Expect a destroyed session or confirmed removal. Follow pagination if needed. A single empty list page is inconclusive.

A CSV tests delivery. CSVs and PDFs skip the [independent workbook and game verifier](../../lib/workspace-task.ts).

### Preview review

Ask for a separate one-page PDF with a title, short explanation and labeled diagram. Confirm `artifact_checked` for `pdf` and `inference` with `stage=visual_review` on the intended model. Read the review outcome and the message that accompanied the file.

- `allowed` permits delivery. For `qualified_draft` the file may be delivered only with the [reviewed limitation](../../lib/project-delivery.ts). Record the qualification when reporting the test.
- If the reviewer withholds the file, check its reason and any revision attempts. Keep the review in place.
- Open the download and inspect the full page for readability, correct labels, missing content and overlap. Verify that the second member cannot download it and the helper session was destroyed.

## Diagnose a stalled project

- **403 on session update** — check `harness_error` with `tool=update`, the team’s session update eligibility and the `manage` scope. Keep the URL-bound secret and callback restrictions in place.
- **403 on inference** — identify the model and credential. Check [private DNS](../start/digitalocean.md#private-inference-dns) for the app and **No VPC network** for the helper.
- **Unexpected manifest** — compare the exact route, model, secret URLs, tool and host list. [Helper](../../lib/managed-provider.ts) and [verifier](../../lib/workspace-sandbox.ts) policies validate the provider’s returned manifests. Replace an incorrect immutable configuration.
- **429 or session quota** — identify the failing stage, provider, model and credential. Check session capacity, helper inference and app-side review separately. A 409 with `reason=session_quota_exceeded` indicates a session limit.
- **Worker restarted or lost database access** — allow the next worker to resume accepted work. Avoid duplicate submissions or removing an active computer. Revoking profile permission intentionally stops the project.

## Rotate the session token

Before expiry, create a replacement with the same four scopes. Update the encrypted runtime secret on web and worker, verify both configuration reads and complete the workbook test including cleanup. Then revoke the old token. If compromised, revoke immediately and follow [incident recovery](diagnostics.md#suspected-disclosure).

A helper key, model or origin change requires a **new immutable configuration**. Keep old mappings and credentials available until affected projects finish. To change a UUID for the same selection, replace the verifier or switch the callback, drain those projects first. A worker that sees a changed or missing binding can pause an accepted request while its deadline continues. Restore the exact original settings on all workers before that deadline to resume.

## Disconnect project computers

Withdraw project access, wait for cancellation and cleanup and check the provider for remaining sessions and charges. Preserve [approved history and recovery material](backup.md). Revoke the dedicated grant. For OAuth, also run `node --experimental-strip-types scripts/enroll-sender.ts --workspace --remove` using the trusted migration connection to remove the local enrollment. Search enrollment is separate.

Remove the project settings and token on web and worker, restart both and confirm **Projects & files** is unavailable. Retire only the installation’s own configurations and helper key. Keep unrelated model and storage credentials in place. Removing a local grant alone leaves the provider credential valid.
