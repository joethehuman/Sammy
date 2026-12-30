# Diagnose a problem

Start with the affected installation and a private terminal. If there may be a disclosure, go straight to [containment](#suspected-disclosure). Use a fictional account when reproducing a symptom. A live question, voice sample or connection can incur charges.

## Check without calling a model

In the deployed source directory, with the **restricted web login** and the same environment as the web process, run the commands below. Replace the loopback origin with the actual HTTPS site when checking a hosted installation.

```sh
node --version
pnpm --version
pnpm run doctor --database
curl -fsS http://127.0.0.1:3000/api/ready
```

Expect Node 22.13 or newer in 22.x, pnpm 11.25.0, `OK` for web, Node and restricted database, and HTTP 200 with `{"status":"ready"}`. [Readiness](../../server/readiness.ts) checks the database and required permissions. `/api/health` can respond when the app cannot use its database. The doctor reports default routes. Add `--require-default-chat` if you need to verify those credentials are present. Check **Household → Models & tools** for saved choices. Neither test authenticates to a provider.

Check the exact source revision for web, migrations and any worker. A matching release can emit `listening` and `worker_started` with the optional `SAMMY_BUILD_REVISION`. If separate, check the worker log and its own configuration. When `WORKER_HEALTH_PORT` is set, use its local `/api/ready` endpoint from that host. Keep the port private.

## Find the failing boundary

| Symptom | First checks | What to do |
| --- | --- | --- |
| Demo cannot start | Node line, pnpm pin, non-root user, `initdb` and `pg_ctl` on PATH, available disk, short private socket path | Follow [prerequisites](../start/prerequisites.md). For Docker use the local context, a free port 3843 and an interactive terminal. Check [demo cleanup](../start/demo.md#stop-and-reset). |
| Web refuses startup | Secret length, origin without a path, stale shell overrides, invalid switches, one-time variables present | Compare [configuration](configuration.md) by name. Unset setup credentials. Use `pnpm start` after `pnpm build` so the custom web server and workers start. |
| Readiness gives 503 | Migration result, database and role per component, private route, trusted source and CA, active row security and grants | Check both the owner and restricted logins. Repair via the reviewed [migration command](upgrade.md). Never run web as the schema owner. |
| Login fails or redirects | Exact origin and HTTPS scheme, trusted proxy, browser cookies, correct member username versus owner email, rate limit | Try a private window. Wait for a rate limit. Follow [owner recovery](../start/web.md#recovery-and-changes) on the correct database. Reset a member from **Manage**. |
| Login works but no answer | Time zone and quiet hours, selected Sammy and reviewer, pending web attempt, database readiness | Use **Models & tools → Models** for the selected role. Verify its exact credential and provider. Refresh the thread before resubmitting. |
| Answer disappears or “removed” appears | Member display review, follower review and any retained owner evidence | Check [reply review](../household/reviews.md). A later decision can withdraw an answer. Do not paste removed words into support. |
| Model or tool is unavailable | Operator prerequisites, household permission, individual restriction, current surface, grant and request | In **Parental controls** inspect the person’s effective state. A past model can require a replacement under **Models & tools → Models**. Repair just that role. |
| Jobs stay pending | `SAMMY_WEB_WORKERS` on web and health of the separate worker, worker bundle availability, matching revision and credentials | Confirm the intended queue process is running. For an interrupted project, check the lease and [project recovery](projects.md#diagnose-a-stalled-project) before submitting anything again. |
| Saved file won't open | Exact version, profile, review state, bucket region, key scope and object availability | Keep its source and approved history. Compare against [the paired backup](backup.md). Stop if the restored object manifest does not match. |
| Memory seems wrong | Active mode, worker status, evidence, paused facts after identity edits, history versus saved memory | Inspect [memory settings](../household/memory.md). Resolve a stale edit by reloading and comparing versions. A saved fact and a past message can be removed separately. |
| Google action waiting or uncertain | Current account, selected services, displayed target and approval status | Check the external account before issuing another write. Reconnect only the intended profile. Follow [Google recovery](google.md). |
| No audio or wrong device | HTTPS and WebSocket forwarding, matching firmware origin, binding expiration, profile permissions, quiet hours and voice provider | Check [firmware recovery](../../firmware/README.md#recovery) and [voice paths](../development/voice.md). A sample, a dictated draft, a note and a Live call have distinct routes. |
| Billing totals differ | UTC period, last successful sync, provider and project filter, unpriced usage, credits | Compare the [provider’s bill](providers.md#optional-billing-imports) and dashboard scope. Check an empty or new period before replacing credentials. |

## DigitalOcean checks

| Symptom | Next check |
| --- | --- |
| The account check returns 401 | Verify the approved login with [the account check](../start/digitalocean.md#1-check-the-account-and-source). Reauthenticate that login if needed. Keep the provisioning credential out of the app. |
| The new app is in the wrong project | Confirm the selected team, the app’s `project_id` and the project’s resource list. The [creation command](../start/digitalocean.md#4-deploy-from-the-reviewed-source) requires an explicit project ID. Investigate before creating anything else. |
| Migration reports permission denied for schema public | Verify [the two managed logins](managed-postgres.md#check-the-roles) on the intended database. Only the migration login needs schema creation. |
| A key restricted to the VPC returns 403 | Check [private DNS](../start/digitalocean.md#private-inference-dns), model scope and VPC on both app components. A helper needs its own model key without a VPC restriction. |
| Chat works but the doctor flags model setup | Compare catalog defaults with [the saved choices](providers.md#digitalocean-open-models). The doctor uses defaults. Confirm the selected member exchange was reviewed. |
| A project starts but cannot use tools | Check session update access, the callback origin, the token’s operation scopes and [the helper configuration](projects.md#check-both-configurations). |
| A release looks healthy but the old behavior remains | Compare the attempted and active deployment IDs and all three source commits. [A spec update alone](digitalocean-lifecycle.md#release-a-new-commit) can preserve previous source. |

## Provider refusals and retries

Capture the stage, status, provider, model and credential **name**. Keep the request ID private. For 401 or 403, distinguish a missing key from model scope, OAuth consent, an unsupported endpoint, expired grant or missing team entitlement. A valid key for the helper cannot authorize its independent verifier.

For 429, distinguish Sammy, family review, memory, research, image, helper inference, project computer and project review. Check the matching provider’s quota, concurrency, credit and reset interval. A DigitalOcean computer can use an OpenAI Direct model. Inspect the review route separately. Never increase limits, retry a paid batch or switch payer automatically to diagnose a symptom.

For [Projects](projects.md), check the logs on the component running the background queues. Find `source=sammy_project` and group entries by the private `turnId` and `attempt`. Read the first error before the retry or waiting message.

| Event and stage | What to check |
| --- | --- |
| `harness_error` · `harness` | DigitalOcean Harness Runtime. `tool` identifies the operation, such as `create`, `update`, `events` or `download`. Check `SAMMY_WORKSPACE_TOKEN` or the `workspace_oauth` grant. This request has no inference model. |
| `managed_project_error` · `project_helper` | A helper run reported a terminal event. Compare `provider` and `model` with the accepted helper configuration. `credentialRoute=helper_config` means the key held by that computer. Both providers use a slot called `OPENAI_API_KEY` there. Only `provider=openai` indicates OpenAI Direct. |
| `inference_error` · `project_review` or `visual_review` | The app checked a text result or a visual preview. Check the named `credentialRoute` on the worker and the corresponding **Project result review** or **Image and file preview review** model. |

A `create` failure with `reason=session_quota_exceeded` confirms a Harness session limit. A 409 alone can also mean a duplicate name.

A helper event reports the configured route. Its status can come from a recognized run failure. It cannot establish which quota ran out, which model a router ultimately served or what was billed. A `review_deferred` or `managed_project_retry` entry can refer to the same failure. Keep raw logs and identifiers private.

For network loss, determine whether the request was accepted and a result or receipt exists. After worker loss, allow takeover of accepted work. A revoked grant should stop that work. If delivery is uncertain, inspect the destination before repeating any external effect. Restore an approved older version as a new version if needed.

## Suspected disclosure

1. Limit access immediately. Disable the affected feature, disconnect a lost device under **Overview → Manage → Device → Paired devices**, or take the installation off the network. Restrict shared logs, links and backups. Stop a pending action if possible.
2. Revoke the exposed credential or session at its source. Replace provider credentials with new, narrowly scoped ones. Update every affected process, restart and verify. Treat a leaked database login separately from a member password or a helper secret.
3. Plan any change to `BETTER_AUTH_SECRET` or `SAMMY_GOOGLE_DATA_KEY` carefully. Encrypted connections, sessions and restored data can depend on the original material. Revoke upstream grants, prepare re-enrollment and test recovery in isolation. Do not assume changing an environment variable re-encrypts prior records.
4. Work out which records, providers, recipients and backups were affected and over what period. Preserve only the minimum evidence in a restricted location. Follow the operator’s incident process, including any applicable notification duties. A key removal or Git cleanup cannot recall copies.
5. Verify that revoked access fails and unrelated profiles still work. Recheck queued writes and provider activity. Follow [private reporting](../../SECURITY.md) for a product issue. Never post raw traces, provider responses, database dumps, a member’s words, device identifiers, access tokens or screenshots of a real household.

For a routine report, use just the release, operating system, runtime versions, affected feature, fictional reproduction, first failing command, sanitized error and what happened after the fix.
