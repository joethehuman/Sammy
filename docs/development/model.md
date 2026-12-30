# Add a model without changing the payer

Use [Household → Models & tools](../operations/providers.md) to select an existing route. This guide is for adding a newly supported provider model or job. A model name alone cannot establish the endpoint, credential, allowed input, cost or data retention.

## Trace an existing role

Start with the **Sammy** role in [household-models.ts](../../lib/household-models.ts). A standard DigitalOcean selection such as `openai-gpt-6.1-terra` uses `DO_INFERENCE_API_KEY` at the DigitalOcean inference endpoint. A selection starting with `direct:` uses the OpenAI endpoint and `OPENAI_API_KEY`. They may have similar names, yet they have separate credentials and bills.

[Configuration checks](../../lib/managed-config.ts) determine whether the exact model has a configured route. [Installation](../../lib/installation.ts) combines the needed jobs for each feature. [The decision runner](../../lib/managed-primary.ts) reads the selected role for the current attempt. [The adapter](../../lib/family-inference.ts) chooses the provider, endpoint and request contract. Review has its own [classifier](../../lib/family-publication.ts), instructions, calls and failure handling.

## Implement a route

1. **Record the contract.** Identify approved use cases, endpoint, model ID, supported input types, streaming protocol, context and output limits, reasoning settings, refusal behavior, storage defaults, usage format and current prices. Check data eligibility for this audience. Include the background and review jobs separately. A text answer does not establish support for tool JSON, PDFs or images.
2. **Add the smallest option.** For example, to try an additional DigitalOcean text model only for titles, add its provider ID and display label in [the catalog](../../lib/household-models.ts) and include it only in `modelJobs.title.options`. Keep the existing default. Shared arrays can change several jobs at once. `providerOptions` adds a pair of routes, so use it only when both have been qualified. Update `reasoningEffort` where required.
3. **Check availability.** Ensure an absent key disables that choice and an unrelated optional job can remain disconnected. Surface a reason in [Connection details](../../app/household-connections.tsx) and [the model selector](../../app/model-select.tsx). Preserve explicit saved choices. An unknown saved ID should block that role until the owner selects a replacement. Never convert absence, rejection, throttling or retirement into permission to switch provider.
4. **Connect the right transport.** For titles, inspect [chat titles](../../lib/chat-title.ts) and [call titles](../../lib/call-title.ts). For ordinary text, bound request time and response bytes. Check structured output against [the action schema](../../lib/primary-action.ts). Parse partial UTF-8 and final stream events with [the stream reader](../../lib/decision-stream.ts). Avoid replay after partial delivery. Store no raw upstream error that might echo a prompt.
5. **Account for usage.** Extend [unit parsing](../../lib/usage-meter.ts) and [dated rates](../../lib/usage-pricing.ts) from official sources. Test uncached, cached, mixed modality, malformed, unpriced and any premium tier responses. Count each event once. Use the served tier. Keep incomplete estimates visibly unknown. Update [billing examples](../operations/providers.md#estimate-the-cost) when changing a default.
6. **Check compatibility.** Existing settings, active work and retries may refer to old IDs. Keep an explicit, tested compatibility mapping only where the provider and permissions are preserved. If a job needs new infrastructure, describe it in [configuration](../../lib/configuration.ts), regenerate `pnpm run config:docs` and update the setup and removal instructions.
7. **Collect evidence.** Test a valid route, wrong key type, absent key, unavailable saved ID, unrelated disconnected job, malformed completion, timeout, refusal and 429. Confirm logs contain the stage and route without credentials or message bodies. Confirm an interrupted turn resumes with its captured choices.

```sh
pnpm run check:offline setup models
pnpm run check:database --household
pnpm run check
```

When changing the primary model, add `pnpm run eval:decisions` and a [character comparison plan](../../scripts/character/README.md). For a reviewer, use `pnpm run check:offline review` and `pnpm run check:database --reviews`. A scripted success cannot validate a model’s actual judgment.

## Special paths

- **Projects.** A helper model needs its own [configuration](../../infra/managed/project.yaml), allowed egress, model-bound credential and a separate verifier. [The manifest check](../../lib/managed-provider.ts) validates the model, tools, destinations and delivered usage. Keep [router policy](../../infra/workspace-router.json) and allowed outputs in sync. Test worker transfer and cancellation with `pnpm run check:database --projects`.
- **Memory.** [Automatic learning](../../lib/automatic-memory.ts) has a DigitalOcean-specific transport. Both extraction and independent review must support the requested route. Adding an item to a menu alone cannot create support.
- **Images.** Creation and generative edits form a pair of choices. Test switching both, retaining an older pair, denial during a queued operation and checking the output with an independent visual reviewer.
- **Audio.** Speech transports have separate protocol, rendition and timing requirements. Follow [voice verification](voice.md). Changing a text selection does not switch the Live service.

Before any paid comparison, identify the destination and credentials, authorize a total budget for all attempts and reviewers, and keep test data fictional. Compare the same fictional inputs on each route. Keep model IDs, response quality, latency and total cost together. Omit account identifiers and private prompts from shared results.
