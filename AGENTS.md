# Working on Sammy

Read [the quick start](README.md), [architecture](ARCHITECTURE.md) and [contribution guide](CONTRIBUTING.md). This is a self-hosted assistant for one invited household. An independent maintainer must be able to build, configure and restore it from this checkout and their own accounts. Keep real household information, configuration, deployment identifiers, recordings and support exports out of all examples and tests.

## Deploying Sammy

- Start a new DigitalOcean household from [the operator guide](docs/start/digitalocean.md). Its standard path includes Projects, the standalone worker, the verifier and private storage. For an existing app follow [upgrades](docs/operations/upgrade.md). Never apply the starter template to it.
- Confirm the team, project, source revision, exposure, providers and costs with the operator. Honor prior approvals. Keep credentials in the operator's secret store and encrypted runtime fields. Never ask someone to paste a key into a conversation. Keep installation records outside the repository.
- Check the actual [saved model routes](docs/operations/providers.md#digitalocean-open-models), a reviewed exchange, a [verified workbook](docs/operations/projects.md#workbook-test), cross-profile denial and computer cleanup. Report missing access or an untested step explicitly. Do not quietly substitute another provider, widen a token, open registration or skip Projects.
- Walk the owner through the [recommended profile settings](docs/household/controls.md#recommended-profile-settings). Explain the cost and data flow and get explicit approval for each profile before enabling either option. Keep handheld voice and OpenAI optional on the DigitalOcean path.
- Give the operator the sign-in address, secure credential location, active revision, evidence and [maintenance steps](docs/operations/digitalocean-lifecycle.md). Use synthetic profiles until authorized to handle household data.

## Preserve the household experience

- Keep Sammy warm, curious and playful. Match the requested explanation level. Use names sparingly. Never infer age, interests, relationships or privileges from a name, voice or chosen vocabulary.
- Let a person interrupt, ask a follow-up, change direction or cancel using ordinary language. Prefer a capable model with accurate context and tool descriptions over hard-coded phrase triggers. Ask a brief clarification when a missing fact affects the outcome.
- Keep one composer. Preserve drafts and attachments through updates. A member can read an older message while a reply streams. Keep household administration separate. Reuse [shared components](components/ui/) and check [mobile and keyboard interaction](docs/development/browser.md).
- Offer the same core skills across web, notes and calls wherever permission and device capabilities allow. A sleeping handheld needs a fresh press after wake. Keep voice timing, cancellation and microphone cues [testable](docs/development/voice.md).

## Preserve authority and consent

- Derive a profile from session membership, a verified owner selection, a device binding or an accepted worker claim. Carry that scope through transactions, media access, prompts, tools and publication. Keep the restricted runtime login and active row security.
- Use [installation checks](lib/installation.ts), household limits, profile restrictions and surface permissions together. A prompt or model decision cannot grant authority. Bind approval to an exact request, account, target and version. Recheck after slow operations and worker handoffs. Test a revoke and re-enable cycle.
- Keep the independent review of streamed and spoken replies. If a review declines the answer, withdraw it, stop further playback and exclude it from reuse. An ordinary answer can remain visible during an outage. Content already seen or heard cannot be recalled. Require approval before delivering new files or adding memories.
- Keep approved facts, conversation history, saved items, device context and private review evidence distinct. Learn from eligible member statements only when enabled. Preserve inspection, correction and deletion. Respect changes to profile details and active consent.
- Preserve previous versions and game progress. Keep a correction, restore, branch, archive and permanent deletion distinct. Bind a change to the intended original. Report acceptance, progress, review, delivery, refusal, failure or uncertainty according to actual records.

## Preserve application ownership

- The app streams decisions from the selected inference provider and runs approved tools. Project helpers use DigitalOcean Harness Runtime with scoped MCP access. Keep provider keys out of helper prompts, logs and browser code. Check stage, credential route, model and reviewer separately on a 429. OpenAI Direct bills OpenAI even on a DigitalOcean computer.
- Keep model choice and accepted instructions stable for an attempt. On lease loss or inconclusive database reads, detach and preserve the accepted run and files for takeover. An explicit stop or revocation can cancel work. Require current ownership in the same transaction as draft saves and publication. Test exactly one result across handoff.
- Keep public defaults and safety contracts in source. Expose family choices in the web app. Generate the [environment reference](docs/operations/configuration.md) from [the setting definitions](lib/configuration.ts). Keep optional services independently removable. See [the tool example](docs/development/tool.md).

## Verify the change

Install with `pnpm install --frozen-lockfile` and choose [focused checks](docs/development/testing.md). Use fictional households and [isolated databases](docs/development/database.md). Explain which paths the checks covered and what still needs manual verification. Confirm costs, data destination and operator approval before using metered services. A build, release, deployment, external write and device flash are separate actions. Keep deployment hooks and secrets out of pull requests.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
