# Configuration reference

<!-- Generated from lib/configuration.ts with pnpm run config:docs. -->

Start with the [web guide](../start/web.md). Run `pnpm run doctor` to check the runtime and Node.js. Add `--database` to check the restricted role, schema and enrollment. Both commands report provider and service settings using the **default models**. Missing provider keys affect the exit status only if you add `--require-default-chat`, which requires the default Sammy and family review credentials.

Sign in as the owner and open **Household → Models & tools** to check your saved choices. The doctor never reads them. A saved model that is no longer supported stops that job until you choose a replacement under **Models**. Neither check sends a test request or proves eligibility or available credit.

Use deployment secrets for sensitive values. Keep them out of builds, issue reports, browser bundles, source control and logs. Avoid `NEXT_PUBLIC_` for every setting here. A process environment overrides `.env.local`. Restart affected services after changes. Restore the same encryption keys when moving an installation.

Runtime means web and background workers. Web runs background queues by default. All includes the database commands. One-time commands receive their own scoped values. Never put the schema-owner URL in the web or worker service.

Only the first block of [the example](../../.env.example) belongs in a minimal local runtime. Configure the inference key separately for paid chat. A household can sign in and inspect settings without an inference key. Use [the isolated demo](../start/demo.md) for simulated messages.

## Runtime and database

| Variable | Process | Sensitive | Purpose |
|---|---|---|---|
| `DATABASE_URL` | All | Yes | PostgreSQL URL. Use the restricted login for web and workers. Use the schema owner only for setup and migration. Encode password characters. |
| `DATABASE_CA` | All | Yes | PEM certificate authority for verified database TLS. Omit SSL query parameters when using this. |
| `BETTER_AUTH_URL` | Runtime | No | Also needed during setup. The site origin without a path. HTTPS is required beyond loopback. |
| `BETTER_AUTH_SECRET` | Runtime | Yes | Also needed during setup and enrollment. Generate once with openssl rand -hex 32. Back it up separately. Sessions and encrypted grants depend on it. |
| `SAMMY_BIND_HOST` | Web | No | Default 127.0.0.1. Bind to 0.0.0.0 only behind trusted HTTPS ingress. Values include `127.0.0.1`, `0.0.0.0`. |
| `PORT` | Web | No | HTTP port behind the proxy or on loopback. Default 3000. |
| `SAMMY_DO_INGRESS` | Web | No | Default 0. Set to 1 only behind DigitalOcean App Platform ingress which sets the client address. Values include `0`, `1`. |
| `SAMMY_WEB_WORKERS` | Web | No | Background queues run in web by default. Set off only with a separate worker. Browser chat still runs on web. Values include `off`, `on`. |
| `WORKER_HEALTH_PORT` | Workers | No | Optional loopback readiness listener for a separate worker. Leave unset to disable it. |
| `SAMMY_BUILD_REVISION` | Runtime | No | Optional source revision in startup logs. |
| `SAMMY_RELEASE_REVISION` | Runtime | No | Optional short or full Git revision for project diagnostics. SOURCE_COMMIT is the platform fallback. |

## One-time commands

| Variable | Process | Sensitive | Purpose |
|---|---|---|---|
| `RUNTIME_DB_ROLE` | Migration | No | Restricted login to receive grants, also needed for setup. Remove from the runtime environment. |
| `OWNER_EMAIL` | Setup | Yes | Private owner login address. Supply only to the setup or recovery command. |
| `OWNER_PASSWORD` | Setup | Yes | Prefer the hidden interactive prompt. In unattended setup inject a unique 16–128 character secret for this process alone. |

## Inference and review

| Variable | Process | Sensitive | Purpose |
|---|---|---|---|
| `DO_INFERENCE_API_KEY` | Runtime | Yes | DigitalOcean inference key for default chat and family review, memory and other selected jobs. Model use is metered. |
| `DO_INFERENCE_MODELS` | Runtime | No | Optional comma-separated list of exact model IDs allowed for the app’s DigitalOcean inference key. Omit for all choices. An empty list blocks all. Independent of the project helper and OpenAI Direct. |
| `DO_INFERENCE_VPC_DNS` | Runtime | No | Private IPv4 address of the DigitalOcean VPC resolver for a network-restricted inference key. Omit to use system DNS. Applies only to DigitalOcean inference from the app. |
| `OPENAI_API_KEY` | Runtime | Yes | OpenAI Direct inference for selected jobs, generative photo edits and web audio. Billed by OpenAI. Remote helper credentials are separate. |
| `SAMMY_AUTO_MEMORY` | Runtime | No | Set off to pause automatic processing. Explicit requests can still run. Eligible messages can queue until resumed. Use profile settings to end learning. Keep web and workers consistent. Values include `off`, `on`. |
| `SAMMY_SHOW_PENDING_TYPED` | Web | No | Default true. Show a member’s typed message while its display review is pending. Values include `true`, `false`. |
| `SAMMY_SHOW_PENDING_SPOKEN` | Web | No | Default true. Show a member’s transcript while its display review is pending. Values include `true`, `false`. |

## Private media

| Variable | Process | Sensitive | Purpose |
|---|---|---|---|
| `SPACES_REGION` | Runtime | No | DigitalOcean Spaces region slug for the private bucket. Use three lowercase letters followed by digits. |
| `SPACES_BUCKET` | Runtime | No | Private bucket dedicated to this installation. Include it in backup and restore trials. |
| `SPACES_ACCESS_KEY_ID` | Runtime | Yes | Access key restricted to this bucket. |
| `SPACES_SECRET_ACCESS_KEY` | Runtime | Yes | Secret paired with the bucket access key. |

## Research and project computers

| Variable | Process | Sensitive | Purpose |
|---|---|---|---|
| `ACTION_GATEWAY_ENDPOINT_ID` | Runtime | No | Action Gateway endpoint for web search. Review outbound access before enabling research. |
| `ACTION_GATEWAY_MODE` | Runtime | No | Use oauth after scoped enrollment. Otherwise the server uses a token. Values include `oauth`, `token`. |
| `ACTION_GATEWAY_TOKEN` | Runtime | Yes | Gateway execution credential for token mode only. |
| `SAMMY_MANAGED_MODEL_CONFIGS` | Runtime | No | JSON object with a project map. Give each exact model selection a unique lowercase configuration UUID. Include the direct: prefix for OpenAI Direct. |
| `SAMMY_WORKSPACE_CONFIG_ID` | Runtime | No | Lowercase verifier computer configuration UUID, distinct from every helper UUID. Its egress must be closed. |
| `SAMMY_WORKSPACE_AUTH` | Runtime | No | Use oauth after scoped session enrollment. Otherwise the server uses a token. Values include `oauth`, `token`. |
| `SAMMY_WORKSPACE_TOKEN` | Runtime | Yes | Harness session credential for token mode only. This does not supply model access. |
| `SAMMY_PROJECT_DEADLINE_MINUTES` | Runtime | No | Delegated project deadline in whole minutes, 5–180. Default 45. A direct project gets two thirds, with a 5 minute minimum. |
| `SAMMY_PROJECT_BUDGET_USD` | Runtime | No | Optional nonnegative reservation ceiling for project web and image tools. This does not cap inference, infrastructure or total provider spend. |
| `SAMMY_PROJECT_WEB_CALL_USD` | Runtime | No | Estimated reservation per project web call when a budget is set. Missing or invalid values block this tool. |
| `SAMMY_PROJECT_IMAGE_CALL_USD` | Runtime | No | Estimated reservation per project image call when a budget is set. Missing or invalid values block this tool. |

## Voice and handheld

| Variable | Process | Sensitive | Purpose |
|---|---|---|---|
| `FAMILY_VOICE_ENABLED` | Web | No | Set to 1 to allow voice and browser dictation with OpenAI Direct. Off by default. Each needs separate household and profile permission. Values include `0`, `1`. |
| `DEVICE_PAIRING_ENABLED` | Web | No | Set to 1 for new pairing codes. Off by default. Revoke active devices separately. Values include `0`, `1`. |
| `SAMMY_NOTE_TRANSCRIPTION` | Web | No | Default file sends handheld notes to OpenAI after release. Setting live lets owners opt individual profiles into transcription during capture. The server receives audio during capture in both modes. Values include `live`, `file`. |
| `SAMMY_DECISIONS` | Web | No | Default all. Both all and voice use OpenAI Direct for supported live call controls when configured. Set off to disable. Values include `all`, `voice`, `off`. |
| `SAMMY_LIVE_SOL_FAST` | Web | No | Optional premium DigitalOcean fast tier for eligible live Sol decisions. Default 0. Values include `0`, `1`. |
| `SAMMY_VOICE_TIMING` | Web | No | Set to 1 for additional content-free timing diagnostics. Default 0. Values include `0`, `1`. |
| `TWENTY_QUESTIONS_ENGINE` | Web | No | Default sol-category. The legacy engine remains available for comparison and older rounds. Values include `sol-category`, `legacy`. |

## Google Workspace

| Variable | Process | Sensitive | Purpose |
|---|---|---|---|
| `SAMMY_GOOGLE_CLIENT_ID` | Runtime | No | OAuth client for this installation. |
| `SAMMY_GOOGLE_CLIENT_SECRET` | Runtime | Yes | Matching Google OAuth credential. |
| `SAMMY_GOOGLE_REDIRECT_URI` | Runtime | No | Exact site origin followed by /api/google/oauth/callback. Local testing uses localhost. |
| `SAMMY_GOOGLE_DATA_KEY` | Runtime | Yes | Independent 32-byte random encryption key in unpadded base64url form. Preserve separately across restores. |
| `SAMMY_GOOGLE_GATEWAY_TOKEN` | Runtime | Yes | Scoped credential for the custom Gateway provider. |
| `SAMMY_GOOGLE_MCP_SECRET` | Runtime | Yes | Independent random transport secret of at least 32 characters shared with the custom provider. |
| `SAMMY_GOOGLE_MCP_ENDPOINT` | Runtime | No | Custom Gateway endpoint identifier. |
| `SAMMY_GOOGLE_MCP_TOOL` | Runtime | No | Registered tool name. |

## Optional billing import and usage estimates

| Variable | Process | Sensitive | Purpose |
|---|---|---|---|
| `SAMMY_BILLING_HOUSEHOLD_ID` | Runtime | No | Household UUID for deployment-managed billing imports. Owners may instead connect in Settings. |
| `SAMMY_DO_BILLING_ACCOUNT` | Runtime | No | DigitalOcean account reference such as do:team:a-team-uuid. |
| `SAMMY_DO_BILLING_TOKEN` | Runtime | Yes | DigitalOcean billing:read credential. |
| `SAMMY_DO_BILLING_SCOPE` | Runtime | No | Use entire-account or comma-separated exact Billing Insights descriptions or group descriptions. |
| `SAMMY_OPENAI_BILLING_PROJECT` | Runtime | No | OpenAI project identifier used to filter the billing report. |
| `SAMMY_OPENAI_BILLING_KEY` | Runtime | Yes | OpenAI organization admin key. Prefer avoiding this broad access unless you need the import. |
| `SAMMY_USAGE_RATES` | Runtime | No | Optional JSON by provider, model and unit. Values are USD per million units. Missing or unpriced units remain unknown. |

## Context and examples

For the default helper selection, an example map is `{"project":{"deepseek-v4-pro-0813":"REPLACE_WITH_CONFIG_UUID"}}`. A Direct selection uses the full name including `direct:`. The mapped computer receives its own provider credential. Review [project setup](projects.md) before enabling this feature.

For additional settings see [Google](google.md), [billing and providers](providers.md) and [recovery](backup.md). Local database rehearsals use a private Unix socket and standard `PG*` variables generated by the launcher. The demo and tests have their own internal flags. Do not copy their environment into a persistent installation.
