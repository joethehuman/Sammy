# Enable Projects and files

Projects are optional. Start with [working web chat](../start/web.md) and a stable, publicly reachable HTTPS origin on port 443. Ordinary chat runs in the app. A project can send its assignment, selected files and tool results to a remote helper. Review the providers’ handling of that information before enabling **Projects & files** for any profile.

## Understand what runs where

| Component | Credentials and work |
| --- | --- |
| Web and background queues | The app calls the selected Sammy, family review, project result review and preview review models with `DO_INFERENCE_API_KEY` or `OPENAI_API_KEY`. It owns profile permissions, approved tools, history and recoverable project files. |
| DigitalOcean Harness Runtime | A dedicated session credential lets Sammy open, configure, follow and remove computers. Use a separate operator identity to create immutable configurations. |
| Project helper | OpenCode runs on a Harness computer with a model credential scoped to its inference endpoint. Its one Sammy tool connection uses a credential bound to the project. |
| Verifier | An independent sandbox runs checks on files with no model, household credentials or outbound host access. The app can separately send results or previews to its review models. |

Budget for [Harness Runtime](https://docs.digitalocean.com/products/managed-agents/agent-harness-runtime/details/pricing/), [DigitalOcean inference](https://docs.digitalocean.com/products/inference/details/pricing/), hosting and any enabled tools. An [OpenAI Direct route](https://developers.openai.com/api/docs/pricing) bills OpenAI even when the helper runs on DigitalOcean. Retries and review can add usage. `SAMMY_PROJECT_BUDGET_USD` limits estimated reservations for project web and image tools only. See the [configuration reference](configuration.md#research-and-project-computers) for the per-call estimates and deadlines.

## 1. Check eligibility and prepare the worker

Confirm your team can create configurations, run both types of computer and [update session secrets](https://docs.digitalocean.com/products/managed-agents/agent-harness-runtime/how-to/edit-session-configuration/). DigitalOcean requires team enablement for session updates. Without it, leave Projects disabled. Keep the callback `https://sammy.example/api/project-tools/mcp` reachable at **your** auth origin and preserve its `Authorization` header through the reverse proxy.

Build the guest tools on the component that runs background queues. The build uses Git and HTTPS to download pinned dependencies, checks their digests and stages both supported CPU architectures plus the game tools. Keep runtime credentials out of the build.

- **Queues in web** — use `pnpm run build:projects` in place of `pnpm build` for a self-managed build. App Platform runs the web build automatically, so set its [additional build command](https://docs.digitalocean.com/products/app-platform/how-to/build-run-commands/) to `node scripts/build-computer-bundles.mjs`.
- **[Separate worker](../start/digitalocean.md#optional-separate-worker)** — enable the commented bundle command in [the worker spec](../../infra/worker.example.yaml) or run `pnpm bundles` in the worker build. Keep `SAMMY_WEB_WORKERS=off` on web only. Include `workspace/bundles/` in the worker runtime image.

## 2. Create a helper configuration and an isolated verifier

Use a private copy of [project.yaml](../../infra/managed/project.yaml). Replace `sammy.example` in the two callback URLs and the allowed host list with the hostname from `BETTER_AUTH_URL`. The two URLs must exactly match the HTTPS origin plus `/api/project-tools/mcp`. Keep the `family` tool as the only MCP server. Leave `FAMILY_MCP_TOKEN` set to the unusable `unbound-project` placeholder. Sammy replaces that slot for each project while retaining the scoped inference secret.

The helper can run commands inside its computer. Never mount personal repositories, database credentials or broad cloud tokens. Review the [environment spec](https://docs.digitalocean.com/products/managed-agents/agent-harness-runtime/reference/environment-spec/) and [provider egress rules](https://docs.digitalocean.com/products/managed-agents/agent-harness-runtime/concepts/egress/). The helper manifest lists just the inference and callback hosts. The platform can also allow its own infrastructure hosts. Keep [verifier.yaml](../../infra/managed/verifier.yaml) separate with `harness: none` and `egress: []`.

Pick one exact project route for the initial trial. The table uses route identifiers from [the model list](../../lib/household-models.ts). Confirm model availability on your own account first.

| Project selection in the app | Helper `MODEL` | `OPENAI_BASE_URL` and secret URL | Inference host | Helper key |
| --- | --- | --- | --- | --- |
| `deepseek-v4-pro-0813` | `deepseek-v4-pro-0813` | `https://inference.do-ai.run/v1` | `inference.do-ai.run` | DigitalOcean inference |
| `direct:gpt-6.1-terra` | `gpt-6.1-terra` | `https://api.openai.com/v1` | `api.openai.com` | OpenAI Direct |

Both examples use the OpenAI-compatible **slot name** `OPENAI_API_KEY`. Supply a dedicated key for the provider in that row. Keep the key out of YAML. With operator access, [create each immutable configuration](https://docs.digitalocean.com/reference/doctl/reference/harness-runtime/config/create/) using a unique name. The commands below **create remote resources**. Set `PROJECT_SPEC` to your edited private file and `HELPER_KEY_FILE` to a protected, temporary file containing only the helper model key. Verify the intended team and account first.

```sh
doctl harness-runtime config create --name sammy-project-v1 \
  --spec "$PROJECT_SPEC" --secret OPENAI_API_KEY=- < "$HELPER_KEY_FILE"
doctl harness-runtime config create --name sammy-verifier-v1 \
  --spec infra/managed/verifier.yaml
```

Record both configuration UUIDs privately and remove the temporary key file. Supply the settings below to **web and worker** at runtime, replacing each placeholder. Use the complete selection, including any `direct:` prefix, as the JSON key. Use lowercase UUIDs. Each selection needs its own unique helper UUID. Use a different UUID for the verifier.

```dotenv
SAMMY_MANAGED_MODEL_CONFIGS={"project":{"deepseek-v4-pro-0813":"HELPER_CONFIG_UUID"}}
SAMMY_WORKSPACE_CONFIG_ID=VERIFIER_CONFIG_UUID
```

Create a new immutable configuration when changing provider, origin or credential. For a new model selection, add its mapping alongside the old one. Keep the exact old selection, UUID, credentials and callback available to both web and worker until existing requests finish. To replace the UUID for the **same** selection or change the callback host, arrange a maintenance window and let affected projects finish first.

An accepted session stays bound to its original helper and verifier UUIDs. If a worker sees a changed or missing mapping or verifier, it pauses that work. The deadline continues to run. Restore the exact settings on all workers before the deadline to resume. If a credential is compromised, revoke it immediately and review affected runs before making further requests.

## 3. Authorize session operations

Use one of these methods. A model key alone cannot open a computer.

- **Token** — set `SAMMY_WORKSPACE_AUTH=token` and inject a dedicated `SAMMY_WORKSPACE_TOKEN` with only the required Harness session permissions on web and worker.
- **OAuth** — set `SAMMY_WORKSPACE_AUTH=oauth` on both components and omit the token. Enroll a dedicated renewable provider grant once using the trusted migration login, CA and the installation’s original `BETTER_AUTH_SECRET`. The restricted runtime can refresh the stored grant. Keep the enrollment material away from logs and shell history.

The OAuth enrollment command reads a JSON object from standard input. Its fields are `clientId`, `accessToken`, `refreshToken`, numeric `expiresAt` in Unix milliseconds and a space-delimited `scope` containing exactly `agent_harness_session:create`, `agent_harness_session:manage`, `agent_harness_session:operate` and `agent_harness_session:read`. Have your secret manager supply the JSON through a pipe or a protected temporary file. This replaces an existing workspace grant for the installation.

```sh
node --experimental-strip-types scripts/enroll-sender.ts --workspace < "$WORKSPACE_GRANT_FILE"
```

## 4. Verify before granting access

1. Run `pnpm run doctor --database` with the **restricted runtime** settings. Check `workspace`, default models, enrollment and bundles on the process that runs background queues. The doctor checks local prerequisites. Provider access and live session permissions still need a trial.
2. In **Household → Models**, confirm the selected **Project work**, **Project result review** and **Image and file preview review** routes as well as Sammy and family review. Give the app a key for each selected app-side provider. The default reviewers use DigitalOcean. Enable **Projects & files** for the household and one fictional test profile. Web, image and Google access are independent choices.
3. After approving the cost and data transfer, request a short table of invented planet names in a CSV file. Check its contents, confirm another profile cannot read it and inspect review and cleanup status. Revoke project permission and confirm the profile cannot start more work. For a free, simulated check of handoff and revocation, use [the isolated database rehearsal](../development/database.md#rehearse-a-change-locally) with `--projects`.

## Diagnose a stalled project

- **403 on session update** — check team eligibility and session authorization. Keep the URL-bound secret and callback restrictions intact.
- **Unexpected manifest** — compare the exact route, model, secret URLs, tool and host list. Confirm the verifier UUID points to the closed sandbox. A newly created config is required to change immutable settings.
- **429** — identify the failing stage, provider, model and credential. Check computer capacity, helper inference and app-side review separately.
- **Worker restarted or temporarily lost database access** — let the next worker resume the accepted run and its files. Avoid submitting duplicate work or deleting its computer. Revoking profile permission intentionally stops the project.

## Disconnect project computers

Withdraw project access and let the workers finish cancellation and cleanup. Check the provider for remaining sessions, files and charges before retiring its session credentials. Preserve [approved project history and recovery material](backup.md). Keep unrelated model and storage credentials in place if other features still need them.

Revoke the provider grant. If you used OAuth, run `node --experimental-strip-types scripts/enroll-sender.ts --workspace --remove` with the migration login and the correct database to remove just that local enrollment. The search enrollment is separate. Remove the installation’s project settings and token on web and worker, restart both and confirm **Projects & files** is unavailable. Deleting a local grant alone cannot stop a running computer or revoke credentials held by the provider. Review [incident recovery](diagnostics.md#suspected-disclosure) if access was lost.
