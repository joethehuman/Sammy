# Add a tool

Work through an existing, small change first. A member selects a picture and asks Sammy to turn it clockwise. The operation uses local pixels, so you can test the parser and transform without a model or a storage account. A real conversation can still incur inference, visual review and storage charges.

## Run the example

After [installing the tools](../start/prerequisites.md) and `pnpm install --frozen-lockfile`, run from the repository root.

```sh
node --import ./scripts/fixtures/reject-unmocked-fetch.cjs --import tsx --test scripts/examples/rotate-photo.test.ts
```

The [test](../../scripts/examples/rotate-photo.test.ts) creates a three-by-two tile. Its red channel starts with rows `1 2 3` and `4 5 6`. A quarter turn makes the first row `4 1` and the last `6 3`. The original bytes stay intact. A second test rejects a disabled action, an invented upload destination and invalid angles. The example uses this exact proposal.

```json
{
  "kind": "edit_photo",
  "assetRef": "media:00000000-0000-4000-8000-000000000001",
  "operation": { "type": "rotate", "degrees": 90 }
}
```

The reference is deliberately fictional. A real request must use the exact reference from the selected item, history or approved lookup. Never accept a path or fetch a URL supplied in place of that reference.

## Trace it from question to result

1. **Choose the scope.** This is an image edit, so extend the existing `edit_photo` action. [Photo operations](../../lib/asset-operations.ts) define the discriminated union and a validator that allows only the fields for each operation. Rotation takes a nonzero integer from −359 to 359. [The action contract](../../lib/primary-action.ts) couples that value to an exact asset reference. If you add an operation, extend both the type and runtime validator.
2. **Describe the capability.** Add a concise description to [tool choices](../../lib/tool-choice.ts). [Conversation context](../../lib/family-context.ts) builds the eligible list. [Prompt assembly](../../lib/managed-primary-context.ts) guides lookup when an original is missing. Check typed chat, voice note and delegated call inputs. Grant no new direct device action or project MCP access implicitly.
3. **Authorize in the broker.** [The broker](../../lib/family-broker.ts) accepts this action on an answer. [Queue admission](../../lib/asset-edits.ts) checks the live turn, mode, selected original, profile scope, installed image support and current permission. An explicit selection binds the target. Private Google results cannot flow to this edit. The request is reviewed outside the database lock. A second scoped transaction rechecks the context revision, permission epoch and source before accepting.
4. **Commit an accurate receipt.** The transaction inserts one pending `family_items` row keyed by turn ID and records the tool outcome and original reference on the turn. A duplicate dispatch cannot create a second item. A queued result means “working on it”. A rejected or missing version asks the member to choose the source again. Never claim an external change succeeded when its outcome is unknown.
5. **Do bounded work.** [The worker](../../lib/asset-edit-worker.ts) reopens the exact original. [Local transforms](../../lib/photo-edit.ts) restrict input to a single supported image, cap decoded pixels at 32 million, preserve orientation and bound the output. Rotating uses Sharp, with no generative image request. The local operation has no separate wall-clock timeout. Keep native work bounded and use a cancellable worker or separate process for expensive new operations. The [media worker](../../lib/family-media.ts) uses leases and bounded remote I/O.
6. **Review before publication.** A draft can survive a worker handoff. Revalidate the source before [visual review](../../lib/asset-vision.ts). It can send resized previews of both images, operation and title to the configured reviewer, with a 55-second inference timeout. Failure keeps the revision private. Publish only a verified result with a valid lease, current grant and correct parent. Preserve the earlier version, siblings and unrelated progress.
7. **Check failure as well as success.** Inspect [revision tests](../../scripts/check-asset-revisions.ts), [pending cancellation](../../scripts/check-pending-work.ts) and [revocation during inspection](../../scripts/check-tool-access.ts). Use the focused commands below when changing admission or delivery.

```sh
pnpm run check:offline files
pnpm run check:database --files --household
```

## For a genuinely new action

Write its permission and cost contract before registering it. Decide whether the operation is a local read, paid read, durable change or external side effect. Name which data leaves the app, who pays, the timeout, retry limit, failure copy, receipt key and cleanup rule. A local rotation adds a version after the request. Sending mail needs a separate [single-use approval](../operations/google.md) bound to the action and account.

- Register an action shape, description and capability. Add new operator settings to [configuration](../../lib/configuration.ts) and [installation checks](../../lib/installation.ts). If it needs a new family permission, include household limits, preserved profile choices, database grants, denial on missing configuration and a [migration](database.md).
- For reads that feed the next decision, inspect `isResearchDecision` and `researchForReply` in the broker, the [research loop](../../lib/conversation-research.ts) and [persisted access](../../lib/browser-turn-state.ts). Cache only authorized fields. Revoke stale cached data as well as future requests.
- For writes, check the permitted surface and request again at execution. Use an app-owned idempotency key. Acquire the current lease before saving worker results. Bound remote responses. Do not retry an unknown external outcome without reconciling it first.
- Add fictional cases for absent credentials, two profiles, quiet hours, a stale selection, a duplicate, access withdrawn during the wait, provider refusal and an unavailable reviewer. Inspect the final reply and database state. Keep the ordinary conversation usable when an optional tool is disabled.
- Update member explanations, the [operator guide](../operations/providers.md), the [privacy table](../household/privacy.md) and [test index](../../scripts/test-index.mjs) in the same change.
