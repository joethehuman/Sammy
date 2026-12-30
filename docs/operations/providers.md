# Connect providers and understand costs

An installation can open the owner dashboard with every external service disconnected. For a first real answer, configure only the text and review roles. Save project computers, storage, Google and audio for later.

Installations answer three different questions.

- **Operator setup.** [The configuration reference](configuration.md) lists the settings read by each process. `pnpm run doctor --database` checks startup, restricted database access, enrollment and the prerequisites for the default routes. Add `--require-default-chat` to require the default chat connection as well. These commands send no model traffic.
- **Household permission.** Open **Household → Models & tools**. Check routing and payer under **Models**, set permissions under **Household tools** and check setup under **Connection details**. [Parental controls](../household/controls.md) can narrow a grant for one person. Never put a provider credential in a system prompt.
- **Actual service.** A configured key may lack access, credit, quota or data approval. Recent recorded activity can belong to several jobs sharing a model. Only a deliberate trial tests the connection. Review [privacy and provider eligibility](../household/privacy.md) first. Use invented names and questions.

## Default web settings

For the [DigitalOcean open-model deployment](#digitalocean-open-models), keep the restricted keys and saved model choices. Go to [First real answer](#first-real-answer) to check them.

1. Finish [web setup](../start/web.md). Open **Models & tools → Models** and check **Sammy** and **Family content review**. The defaults use GPT-6.1 Terra and DeepSeek V4.1 Flash through DigitalOcean. Chat titles also default to Flash. Keep the additional services off.
2. Create a dedicated [DigitalOcean model access key](https://docs.digitalocean.com/products/inference/how-to/manage-model-access-keys/) with access to the selected models. Set a budget and review actual funding. Inject the key as `DO_INFERENCE_API_KEY` in the runtime environment. Keep it out of build and migration jobs.
3. Restart web and any separate worker. Run `pnpm run doctor --database --require-default-chat` for the default setup. Check **Models & tools → Models** for the actual selections. If one says **Setup required**, identify the missing role before changing any provider.

## OpenAI Direct

Use a separate [OpenAI API project](https://help.openai.com/en/articles/9186755-managing-your-work-in-the-api-platform-with-projects) with a restricted service key and suitable limits. Set `OPENAI_API_KEY` on the processes that make those requests. An owner must explicitly select the Direct options. The same model name may be available through different providers. Check both the model and the provider on every role. Direct inference uses OpenAI billing even when DigitalOcean hosts the computer.

The default doctor can report missing DigitalOcean settings when the owner has selected a different route. Check the saved roles in the app. Memory extraction and memory review need DigitalOcean. Test each role you intend to enable on your own account. Missing or retired selections can require an owner to choose a replacement. Do that before the next attempt. Avoid modifying the database by hand.

## First real answer

Use the settings you just saved. In **Models & tools → Models**, confirm the expected model and provider for Sammy and Family content review.

1. After authorizing the [cost](#estimate-the-cost), sign in as a fictional member. Ask “Why can we see the Moon during the day?” and then “What should I look for tomorrow?” Check for a relevant follow-up and a saved conversation after the next planned restart.
2. Check **Models & tools → Connection details** for **Reviewed reply saved**. It needs successful reviews of a typed question and its final streamed answer on the same exchange. A visible answer during a review outage, an earlier unverified exchange or a refusal cannot complete this step. A past success does not verify a newly selected provider. Confirm that another member cannot open that conversation.
3. If the answer fails, inspect the stage, route and status using [diagnostics](diagnostics.md). Avoid retrying a batch. A 429 at the reviewer can have a different cause from a 429 at the answering model.

## Use a restricted DigitalOcean key

Create a separate key for the app and grant only the models needed for the jobs you enable. Copy the allowed model IDs into `DO_INFERENCE_MODELS` on web and worker. This setting limits both new choices and requests from saved settings. It cannot change the permissions at DigitalOcean. An omitted setting keeps the full catalog available to a configured key. An explicitly empty list blocks DigitalOcean inference in the app.

For a text-only installation using DeepSeek V4.1 Flash, set `DO_INFERENCE_MODELS=deepseek-v4.1-flash`. Leave `OPENAI_API_KEY` unset. After restarting, open **Models & tools → Models** and choose Flash for Sammy, family review, titles, memory, memory review and Twenty Questions. Save and check **Models & tools → Models**. With these restrictions the default Sammy choice needs a replacement, so omit `--require-default-chat` when running the doctor. Leave images and voice off.

For [Projects](projects.md), also choose Flash for project result and preview review. The remote helper uses its own key and configuration. Its model does not need to appear in the app key’s list. The app list does not limit OpenAI Direct calls under a separate OpenAI key.

If your key is restricted to a VPC, follow the [private DNS instructions](../start/digitalocean.md#private-inference-dns). Test one small exchange and confirm both the answer and its review.

## DigitalOcean open models

Use this set for the [DigitalOcean deployment](../start/digitalocean.md). It runs without an OpenAI Direct key. The **owner** saves selections under **Models & tools → Models**. Setting a key or an allowlist does not change existing choices. Configure the helper mapping before selecting Project work. Keep the existing household during changes and let pending work finish.

| Where | Model | Jobs |
| --- | --- | --- |
| Web and worker | `deepseek-v4.1-flash` | Sammy, Family content review, Chat titles, Background memory, Memory review, Twenty Questions, Project result review, Image and file preview review |
| Project helper | `deepseek-v4-pro-0813` | Project work |
| Isolated verifier | None | Independent workbook and game validation |

**Check both permission tabs.** DigitalOcean lists foundation models and inference routers separately. This installation calls the two named models directly, with no router or batch inference. After creating each [model access key](https://docs.digitalocean.com/products/inference/how-to/manage-model-access-keys/), verify the saved **Models**, **Routers** and **VPC** columns. Leaving every router unchecked can still produce **All routers**. Treat that as permission to submit inference through the team’s routers. Get the operator’s approval before using a key with broader access than intended. The app’s allowlist cannot narrow a stolen key. A scope or VPC change requires a new key.

1. Create the app key with Flash as its only foundation model. Choose the app VPC. Set `DO_INFERENCE_API_KEY`, `DO_INFERENCE_MODELS=deepseek-v4.1-flash` and [private DNS](../start/digitalocean.md#private-inference-dns) for web and worker.
2. Create a separate key with Pro as its only foundation model. Choose **No VPC network** because [Harness computers cannot use VPC-scoped keys](https://docs.digitalocean.com/products/managed-agents/agent-harness-runtime/details/limits/). Supply this key only at [helper creation](projects.md#2-create-a-helper-configuration-and-an-isolated-verifier). The model endpoint is DigitalOcean even though the helper uses an OpenAI-compatible secret name.
3. Save all nine roles above. Keep image generation, voice, dictation, pairing, web research, external accounts and billing connections off for this configuration. Preview review is separate from image generation. An unavailable image choice may remain visible.
4. Check **Models & tools → Models** as owner and the real exchange described in [First real answer](#first-real-answer). The command-line doctor checks the catalog defaults, including models outside this key. Run it without `--require-default-chat`. Verify the selected jobs through saved settings, recent activity and an approved project. Investigate a missing model or different payer before proceeding.

## Estimate the cost

Illustrative US dollar list rates checked 2026-12-29. Confirm current rates, region, caching, usage tier, prepaid balance, storage, taxes and limits before ordering services. An estimate for a model call covers only that call. A turn can also incur history, tools, follow-ups, title generation, safety review, retries or background work.

| Example | Approximate cost and assumptions |
| --- | --- |
| Local scripted demo | $0 in hosted AI and cloud services on existing equipment. Images and packages may need to download. |
| Small managed installation | [Web](https://docs.digitalocean.com/products/app-platform/details/pricing/) $10 + [single-node database](https://docs.digitalocean.com/products/databases/postgresql/details/pricing/) $15 ≈ $25/month before jobs and traffic. A separate worker adds $25. [Spaces Standard](https://docs.digitalocean.com/products/spaces/details/pricing/) starts at $5/month. These examples omit high availability and usage charges. |
| One text request | At standard short-context [DigitalOcean rates](https://docs.digitalocean.com/products/inference/details/pricing/) for 10,000 uncached input and 500 output tokens, Terra is $0.0125, Sol $0.025 and Flash $0.0036. A thousand Terra calls at those sizes are $12.50 before any other requests. |
| A question and two checks | At the same illustrative sizes, one Terra call and two Flash calls total $0.0197. Actual requests have different sizes and counts. A separate [OpenAI price list](https://developers.openai.com/api/docs/pricing) applies to Direct calls. |
| Voice | 100 active [Live](https://developers.openai.com/api/docs/models/gpt-live-1.1) minutes cost $5. Transcribing 100 minutes is $0.45 for [recorded files](https://developers.openai.com/api/docs/models/gpt-transcribe) or $1.70 for [streaming transcription](https://developers.openai.com/api/docs/models/gpt-live-transcribe). A fallback may use both. Decisions, [spoken renditions](https://developers.openai.com/api/docs/models/gpt-realtime-2.1-mini) and other model calls add charges. |
| Research | [Action Gateway](https://docs.digitalocean.com/products/managed-agents/action-gateway/details/pricing/) lists Exa web search at $10.10 and web fetch at $3.10 per 1,000 invocations including the gateway. One search plus two fetches is about $0.0163 before inference. Some tools require prepayment. |
| Media and longer work | [Harness Runtime](https://docs.digitalocean.com/products/managed-agents/agent-harness-runtime/details/pricing/) compute and storage, helper inference, reviewing previews, image generation and edits vary with the task. Price both the helper and its separate verifier before starting. |

**Spending limits.** Set provider limits and alerts. Distinguish a notification from a request-blocking limit. Optional `SAMMY_PROJECT_BUDGET_USD` reserves estimated costs for project web and image calls. With a budget set, supply the matching `SAMMY_PROJECT_WEB_CALL_USD` and `SAMMY_PROJECT_IMAGE_CALL_USD`. [Reservations](../../lib/project-budget.ts) survive a crash and may include an unsuccessful attempt. They leave model inference, compute, calls and other account usage outside this limit.

The owner sees example prices in **Models & tools → Models**. Profile usage uses [dated rates](../../lib/usage-pricing.ts) and [recorded units](../../lib/usage-meter.ts). Unpriced events are excluded from estimated dollar totals. An estimate can be incomplete even when every displayed event has a price. Provider bills remain authoritative. An optional `SAMMY_USAGE_RATES` override takes a JSON object keyed by provider, provider-reported model and unit, with prices per million units. Supply every reported unit. For example, this fictional rate would price 1,000 input tokens at $0.001.

```json
{ "digitalocean": { "example-model": { "input_tokens": 1, "output_tokens": 5 } } }
```

## Add one feature at a time

Set applicable runtime variables on web and the background process, then restart. Enable the household tool, check one profile, try a fictional input only after authorizing costs, and verify denial on a second profile. Disable it again before removing its credentials. A restriction cannot retract a request already sent.

### Memory and saved notes

1. Check **Models & tools → Models**. Configure **Family content review** and choose DigitalOcean models for **Background memory** and **Memory review**. Provide the matching credentials on web and any separate worker. The [DigitalOcean setup](#digitalocean-open-models) covers all three roles.
2. To offer **Automatic**, leave `SAMMY_AUTO_MEMORY` unset on both services. Restart after configuration changes. Check **Models & tools → Connection details → Automatic memory**, then confirm background work runs on web or the separate worker.
3. Recommend [Automatic for natural conversation](../household/controls.md#recommended-profile-settings). The owner chooses a mode per profile. Extraction and review are metered, including explicit requests. [Check a fictional fact](../household/memory.md#check-a-fact-together), remove it and confirm it stays gone. A saved note is a separate item.

`SAMMY_AUTO_MEMORY=off` pauses background learning. Eligible messages on Automatic can queue and be processed later. To stop learning from new conversations, change the profile to **On request** or **Off** first. **Off** also stops using saved facts. Deletion is separate.

### Web search and pages

Create an [Action Gateway endpoint](https://docs.digitalocean.com/products/managed-agents/action-gateway/how-to/manage-endpoints/) that permits only the needed `exa_web_search` and `exa_web_fetch` actions. Check [invocation access](https://docs.digitalocean.com/products/managed-agents/action-gateway/reference/api/action-gateway-data-plane/) and funds. Set `ACTION_GATEWAY_ENDPOINT_ID`. For token mode provide a dedicated execution credential in `ACTION_GATEWAY_TOKEN`. For OAuth use `ACTION_GATEWAY_MODE=oauth` with a separate renewable grant and omit the token.

[Enrollment](../../scripts/enroll-sender.ts) expects JSON with `clientId`, `accessToken`, `refreshToken`, a future `expiresAt` in Unix milliseconds and space-delimited `scope` containing `action_gateway:execute` and optionally `action_gateway:read`. Use a private administration shell with the migration database login, the database CA if needed and the original `BETTER_AUTH_SECRET`. Supply the grant from a secret manager through standard input. This replaces the installation’s previous search grant.

```sh
node --experimental-strip-types scripts/enroll-sender.ts --gateway < "$GATEWAY_GRANT_FILE"
```

Try a public question about a space mission. Check sources and then a follow-up about one linked page. **Web search & browsing** also gates project research and online image search. Online image lookup uses Wikimedia Commons and requires additional review and storage. Weather and AI provider traffic have separate settings.

To disconnect, withdraw household access, let active work settle, revoke the provider credential, remove the endpoint and token settings and restart. If using OAuth, also run `node --experimental-strip-types scripts/enroll-sender.ts --gateway --remove` with the migration connection. That deletes the local enrollment only. Check the provider independently. Test the enrollment lifecycle offline with `pnpm run check:database --enrollment`.

### Weather and location

The app uses [Open-Meteo](https://open-meteo.com/en/pricing) for city and forecast lookups and can contact the [US National Weather Service](https://www.weather.gov/documentation/services-web-api). Review permitted use, attribution, network destinations and rate limits. The included Open-Meteo endpoints target eligible noncommercial use. A commercial operator should arrange suitable access and adapt endpoints before enabling them.

Allow **Weather** first and ask for a forecast in a named city. Adding a saved home city or **Current location** is optional. Verify the precise choices in [Location & units](../household/controls.md). Disable both tools, remove the saved city and clear browser permission when ending use.

### Private media

Create a private Spaces bucket dedicated to this installation. Keep listing, public access and CDN sharing off. Generate [restricted access keys](https://docs.digitalocean.com/products/spaces/how-to/manage-access/) for its read, write and deletion needs. Supply the four [private media settings](configuration.md#private-media) including the region slug. Verify the selected image generation, visual review and family review roles. Generative edits additionally require OpenAI Direct. A local crop can still incur review charges.

Use a fictional drawing. Verify it can be opened only by the appropriate member and owner, then test a new version. [Back up private objects](backup.md) before retiring the service. Stop writes and verify pending cleanup before revoking access. Existing media can depend on the bucket after new creation is off.

### Projects and Google

- [Projects](projects.md) require separate remote configurations, session credentials, an HTTPS callback, worker tool bundles and reviewers. Use the [workbook test](projects.md#workbook-test) to check both computers. A CSV exercises only the helper. An action grant cannot provision a project computer.
- [Google](google.md) uses a separate OAuth client, custom gateway, encryption key and per-profile consent. Verify a read, a denied action and revocation with disposable accounts. Google credentials are independent of either model key.

### Voice and dictation

Set `FAMILY_VOICE_ENABLED=1` and `OPENAI_API_KEY` on web. Review [the separate recording paths](../household/privacy.md#voice-and-recording). Choose **Browser dictation** or **Handheld voice** independently. Dictation creates an editable draft. Playing a new voice sample also uses a paid speech service.

For a [handheld](../../firmware/README.md), set `DEVICE_PAIRING_ENABLED=1` on web to allow new pairings. Notes reach your server while recording. Leaving `SAMMY_NOTE_TRANSCRIPTION` unset or choosing `file` waits until release to send a valid note to OpenAI.

For quicker replies, we recommend offering early transcription. It requires two choices.

1. **Operator.** Review separate OpenAI charges and data handling. Set `SAMMY_NOTE_TRANSCRIPTION=live` on web, restart and check **Models & tools → Connection details → Early note transcription**. Existing opt-ins can resume when the service returns.
2. **Owner.** [Allow handheld voice and turn on Transcribe notes while recording](../household/controls.md#recommended-profile-settings) for the intended profile. OpenAI can receive audio even if the note is canceled. Try a short fictional note. A retry with the complete recording can add a second transcription request.

A live call streams continuously regardless of these choices. [The gateway guide](../development/voice.md) covers retries, timing and withdrawal.

Turning off new pairing leaves already paired devices connected. Disconnect each unwanted binding. Disable the household tools, clear any optional streaming grants, remove voice settings and restart. Preserve a key that still serves an explicitly selected Direct role.

## Optional billing imports

**Confirmed Live minutes** counts active time in completed OpenAI Live usage reports on the day the connection ended, using the household clock. The chart identifies calls that lack a final duration and leaves their time out of the total. Voice notes and browser dictation use separate services. Use the provider’s own records for billing.

The owner can connect providers under **Settings → Billing connections**. Connecting runs a sync. The app stores an encrypted credential and imports account totals. The dashboard uses UTC dates for provider billing. Activity counts can use the household clock. Delay, empty periods, account scope and credits can all affect reconciliation.

- [DigitalOcean Billing Insights](https://docs.digitalocean.com/platform/billing/insights/) uses a separate `billing:read` token, the billing account URN and exact description or group labels. Reserve `entire-account` for a dedicated account.
- [OpenAI Costs](https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/costs) uses an organization admin key and a project ID. The project filter limits the report. The credential carries broader authority. Prefer reading the provider dashboard if the installation should not hold that access.

Use **Disconnect** to remove an app-managed connection and its synced totals. Remove [deployment-managed credentials](configuration.md#optional-billing-import-and-usage-estimates) from the runtime and restart to end those imports. Revoke credentials with each provider and account for older backups. No billing connection is needed for conversation.
