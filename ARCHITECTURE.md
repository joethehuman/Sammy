# How Sammy works

Sammy runs one household per installation. The smallest setup needs a Node web process and PostgreSQL. A real answer also needs an inference route and a family reviewer. The [demo](docs/start/demo.md) substitutes scripted responses inside a temporary installation. [Provider setup](docs/operations/providers.md) explains which connections unlock the other paths.

```mermaid
flowchart LR
  member[Member browser] --> web[Next.js and Node]
  owner[Owner browser] --> web
  handheld[Optional handheld] --> gateway[Voice gateway]
  gateway --> live[Live audio provider]
  web --> turn[Turn and tool broker]
  gateway --> turn
  turn --> models[Decision and review services]
  web --> db[(PostgreSQL)]
  turn --> db
  db <--> jobs[Background work]
  jobs --> models
  jobs --> remote[Optional helper and verifier]
  remote --> broker[Scoped project tools]
  broker --> turn
  jobs --> objects[(Optional private objects)]
```

## Start with the question

For “Why does ice float?” in the web app, follow the first five steps. For “Make a printable guide” or “Remember that I like diagrams,” follow the sixth step too.

1. **Identify the member.** [Authentication](lib/auth.ts) issues a session. [Household membership](lib/household.ts) selects a member’s own profile or validates an owner’s choice. A [workspace view](app/workspace-context.ts) resolves a route and narrows permissions to available services. A URL, profile name or language model cannot authorize a request.
2. **Accept once.** The [composer](app/composer.tsx) supplies a submission ID. [Browser admission](lib/send-browser-turn.ts) checks the profile, thread, clock, attachments and selected route. The [web worker](lib/browser-turn-worker.ts) claims persisted work. [Attempt state](lib/browser-turn-state.ts) stores accepted context, tool reads and the access those records used. A retry can recover progress. It still has to pass current access checks.
3. **Build instructions.** [The decision loop](lib/family-model-turn.ts) reads [scoped context](lib/family-context.ts) and [owner revisions](lib/owner-instructions.ts). [Assembly](lib/managed-primary-context.ts) selects tools for this request. [The provider message](lib/managed-primary.ts) separates reusable instructions and the action contract from the current question, profile, allowed facts, history and tool results. The word “managed” in these file names does not imply that a remote project computer answers ordinary chat.
4. **Act or answer.** [Inference](lib/family-inference.ts) streams a structured decision. [The parser](lib/primary-action.ts) validates the action and fields. [The broker](lib/family-broker.ts) checks the active turn, permitted action, exact target, remaining budget and any necessary approval. A research result can lead to another decision. A tool receipt records what actually happened. See [adding a tool](docs/development/tool.md).
5. **Show and review.** [Text previews](lib/turn-preview.ts) reach the [conversation stream](app/api/conversations/stream/route.ts). [Rolling review](lib/rolling-reply-review.ts) follows ordinary replies. A late decline can withdraw an answer, stop further playback and replace text. Someone may have seen or heard part of it. A review outage can leave the answer visible. Member display, new files and memory changes have their own checks. See [what the family sees](docs/household/reviews.md).
6. **Keep useful work.** [Saved items](lib/family-content.ts), [version copies](lib/version-copy.ts), [approved memories](lib/memory-store.ts) and [chat history](lib/chat-history.ts) are separate records. A saved note may outlive its source thread. Switching memory off leaves history and stored facts available to inspect. A project revision keeps its own checkpoint. A game save belongs to a particular playable file.

## Boundaries that travel with a request

| Question | Authority | Where to look |
| --- | --- | --- |
| Who is acting? | Session membership, server-side device binding or an accepted worker claim | [Database scope](lib/db-scope.ts), [device admission](lib/device-conversation.ts), [lease](lib/project-worker-lease.ts) |
| Which services are configured? | Operator settings, selected roles and required enrollment | [Configuration](lib/configuration.ts), [installation](lib/installation.ts), [models](lib/household-models.ts) |
| May this profile use a feature? | Household maximum narrowed by a profile restriction, current surface, request and consent | [Policy](lib/household-access.ts), [database enforcement](db/002_household.sql), [controls](docs/household/controls.md) |
| What does the model see? | Effective prompt, current member context and eligible records only | [Prompt preview](lib/instruction-preview.ts), [memory](lib/memory-worker.ts), [recall](lib/conversation-recall.ts), [privacy](docs/household/privacy.md) |
| May a result be delivered? | Live scope, current target, review outcome and any required confirmation | [Publication](lib/family-publication.ts), [withdrawal](lib/withdrawn-reply.ts), [Google approvals](lib/google-workspace.ts) |

The restricted login uses transaction-local scope and active PostgreSQL row policies. [Migrations](scripts/migrations.ts) use a different account. Recheck access after a slow operation or handoff. A changed permission can invalidate a turn even if the owner has already turned the feature back on. An old receipt must never start a second write.

## A longer project

[Admission and budgets](lib/workspace-queue.ts) bind the request to a thread, model and eligible inputs. The [worker](lib/workspace-worker.ts) claims a lease. [The project task](lib/workspace-task.ts) restores an [app-owned checkpoint](lib/project-checkpoint.ts) when appropriate and gives a scoped brief to a [remote helper](lib/managed-harness.ts). DigitalOcean supplies its computer. The selected provider supplies its inference. [Project MCP](app/api/project-tools/mcp/route.ts) binds tools to the attempt. A separate sandbox validates workbooks and rebuilds game cartridges. The app checks text, images and PDFs. [Delivery rules](lib/project-delivery.ts) interpret the evidence and review.

Loss of a lease or an inconclusive ownership read detaches the worker. The next worker can claim the accepted run, reuse its files and publish once. An explicit stop or revoked permission can cancel it. Require the current lease in the transaction that saves a draft, changes status or publishes. A later edit can use a different model with the saved request, newer instructions and restored files. See [projects](docs/operations/projects.md) and [file history](docs/household/files.md).

## Talking to Sammy

The [gateway](server/sammy-device.ts) authenticates a paired device. A [Live call](server/device-call.ts) sends continuous audio to OpenAI. A call can delegate work to the same decision and tool path as a typed request. A [voice note](server/device-note.ts) reaches your server during capture and normally goes to OpenAI after release. Browser [dictation](app/api/voice/dictate/route.ts) produces an editable draft. These are separate audio paths. See [device timing and cancellation](docs/development/voice.md) and [hardware](firmware/README.md).

## Code map

| Directory | Responsibility |
| --- | --- |
| [app](app/) and [components](components/) | Next App Router, member and owner interfaces, routes, server actions and shared UI |
| [agent/household](agent/household/) | Versioned character and decision instructions. [Change the defaults](scripts/character/README.md) or [customize a household](docs/household/sammy.md) |
| [lib](lib/) and [lib/handheld](lib/handheld/) | Shared policy, conversation state, scoped storage, provider adapters, tools and handheld interactions |
| [server](server/) | [Web entry](server/start.ts), voice transport, [readiness](server/readiness.ts) and [optional worker entry](server/worker.ts) |
| [db](db/) and [infra](infra/) | Ordered migrations, grants and example hosting configuration. See [database changes](docs/development/database.md) |
| [workspace](workspace/) | Optional project computer tooling, source checkpoints, document verification and game compiler inputs |
| [firmware](firmware/) and [public](public/) | Device software, artwork, browser assets and [upstream notices](THIRD_PARTY_NOTICES.md) |
| [scripts](scripts/) and [docs](docs/) | Operator tools, reproducible fixtures, [focused checks](docs/development/testing.md) and guides |

The web process always handles browser dispatch. [Background queues](lib/background-workers.ts) also run there unless `SAMMY_WEB_WORKERS=off` sends that responsibility to a separate worker. Keep both processes on the same code, database, secret material and applicable service settings. [Diagnose a deployment](docs/operations/diagnostics.md) or [rehearse an upgrade](docs/operations/upgrade.md) before changing the topology.
