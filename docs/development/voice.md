# How handheld calls and voice notes work

A paired device uses the `/api/voice/device` WebSocket. The [gateway](../../server/sammy-device.ts) authenticates the binding, enforces frame limits and owns the transport. A call, voice note and audio check are separate actions. Only a call enters [`deviceCall`](../../server/device-call.ts).

Real voice use can send audio and text to paid providers. The checks in this guide use generated frames, scripted responses and fictional users. They do not need a device or provider credentials.

## Follow one turn

| Stage | Responsibility | Invariant |
|---|---|---|
| Admission | [Device conversation](../../lib/device-conversation.ts) validates the device and opens the call. The controller applies the household preferences and loads its conversation context. | A failed or expired admission cannot start another action. A profile or context reset ends the affected session. |
| Conversation | [Live provider](../../server/sammy-live-provider.ts) supplies per-speaker transcript deltas, audio, handoffs and close events. The controller tracks one segment for each speaker. | A delayed caller word can overlap the start of an answer. It may be a correction to the existing request. |
| Classification | [Turn intent](../../lib/handheld/turn-intent.ts) binds a choice to the current game, pending actions and caller evidence. [Reply buffer](../../server/live-reply-buffer.ts) holds the onset of an uncertain response. | A stale check cannot commit a corrected request. An unapproved previous reply cannot authorize a new action. |
| Execution | [Queue rules](../../server/call-queue.ts) choose editable requests and duplicates. The controller reserves one foreground action at a time. [DeviceWrite](../../lib/device-write.ts) controls the final claim. | Keep a claimed action out of the editable queue. A repeated request shares the original receipt. A correction requires a valid target. |
| Playback | The controller alone releases, interrupts or drains audio through [device playback](../../server/device-playback.ts). Game launch waits for any cue to drain and rechecks the current request. | A game request sent to the board still needs a matching receipt. A late answer to a previous question belongs in that question's history. |
| Review and history | [Rolling review](../../lib/rolling-reply-review.ts) checks cumulative prefixes and the exact final reply. [Call history](../../server/call-history.ts) serializes each line's writes. | Keep the response provisional until every overlapping check settles. Only the approved final text of a completed reply is reusable. |
| Shutdown | The gateway requests a stop. The controller aborts work, drains provider callbacks, finishes pending reviews and writes, then closes the admitted call. | Do not infer successful delivery from a closed socket. Preserve the existing request ID and final review outcome. |

Audio streams while the review runs. If a prefix is denied after the final check approves, the controller blocks further audio, flushes queued playback, and records a withdrawal with the original question and review evidence. The member sees a removal message. Audio already heard cannot be recalled. An interrupted or unavailable review cannot supply approved context.

## Timing and reconnects

[Timing rules](../../server/call-timing.ts) take two kinds of time. Provider offsets order transcript fragments. The controller's local clock schedules checks, settlement, playback and shutdown. Never subtract one clock from the other.

- A quiet handoff needs actual microphone samples. A delay without frames is insufficient evidence that the caller stopped speaking.
- A new caller segment can pause a proposed write before claim. An unresolved or abandoned correction withdraws the affected proposal. A completed action keeps its own receipt.
- A retryable provider failure before session startup gets one new dial. Hanging up cancels the pending retry. An already connected session is never automatically replayed.
- A board can replace a still-live transport once, subject to renewed authorization, matching identity, current cursor and flow control. A lost or mismatched transport cannot create a new call by replaying buffered commands.
- Quiet hours stop new input and allow a final answer to drain within bounded deadlines. Playback cancellation and provider teardown stay with the call owner. New policy helpers should return decisions and leave timers, sockets and abort controllers with that owner.

## What leaves the server during a Live call

The [Live adapter](../../server/sammy-live-provider.ts) streams mono 16 kHz PCM audio to OpenAI. Its WebSocket handshake uses the profile UUID in the `OpenAI-Safety-Identifier` header. Treat it as a stable identifier. The session requests `store: false`. Check your provider agreement for actual retention. The server keeps the device credential, household ID, pairing ID and permission counters out of the model prompt.

The session includes voice and speed preferences, the personality, instructions, available tool names and [conversation context](../../lib/device-thread-context.ts). This can include the [member's name, preferred name, pronouns, age or age band and an upcoming birthday hint](../../lib/profile-identity.ts), local date and time, active alarm or timer types and saved fact counts and edit times. A tool result can also return to the open call.

| Candidate records for the first context message | Initial read limit |
|---|---|
| Completed chat turns with visible answers | 8 turns, up to 800 question and 1,200 answer characters per stored excerpt |
| Reviewed caller text and prior complete or interrupted call messages | 12 messages, up to 1,600 characters each |
| Project titles, status and waiting prompts when Projects is allowed | 16 projects, up to 600 prompt characters each |
| Approved project file names, references and versions when Projects is allowed | 16 files, metadata only |
| Saved facts when Memory is enabled | 16 facts |

The serialized context has a **7,900-byte** startup budget. Instructions and audio travel separately. Opaque record IDs and file references tell Sammy which item a later correction or action concerns. During a call the server rechecks exposed records alongside recent ones. It can append record updates of up to 450 bytes each. A fact that cannot fit keeps its reference and requires a lookup. A complete replacement member profile can use up to 520 bytes. An unavailable or withdrawn record can end the session. See the [startup, reference and update tests](../../server/sammy-device.test.ts).

## Where a recording goes

The [paired handheld](../../firmware/README.md) sends microphone frames to **your Sammy server** as you hold the button. A Live call uses a live provider connection. A [voice note](../../server/device-note.ts) normally stays on your server until you release the button. On release, the server checks access and sends the complete valid recording to OpenAI for transcription. Canceling before release in this mode sends no audio to OpenAI.

The server accepts [mono 16 kHz PCM](../../lib/dictation.ts) from 0.2 to 90 seconds with a detectable signal. It limits the capture and upload window to 105 seconds. [File transcription](../../lib/openai-dictation.ts) sends a WAV recording with the model and recognition keywords. Optional streaming sends resampled 24 kHz audio. Neither transcription path sends the Live safety header or chat history. A finished transcript can enter the normal conversation, tool and review flow. [Speech synthesis](../../server/device-note-speech.ts) can send reply text to OpenAI for playback.

Streaming a **note** during capture requires both of these choices.

1. The operator configures OpenAI and sets `SAMMY_NOTE_TRANSCRIPTION=live` in the [web service configuration](../operations/configuration.md). An unset or `file` value keeps the release-only behavior. Invalid choices fail startup checks.
2. A household owner enables **Transcribe notes while recording** for that profile. It starts off. Turning it on during a recording applies to the next note.

The [streaming transcriber](../../server/device-note-transcription.ts) waits for admission, voiced audio and a fresh access check. OpenAI can then receive audio even if the user cancels. Partial words cannot create a chat turn or run an action. Only release commits a complete recording. If streaming fails, the server can send the full file once after release. Both requests may incur charges.

When an owner turns streaming off, the [note permission revision](../../db/009_note_transcription.sql) changes. The next successful access check closes the optional stream for the rest of this recording, even if the owner turned it back on between checks. The member can still cancel or release to send the complete file. Turning streaming off leaves Live calls alone. To stop handheld access entirely, withdraw device access.

## Testing a voice in settings

A member can play a sample at the saved speed. An owner can try a new speed. [Preview](../../lib/voice-preview.ts) accepts a same-origin POST and uses a fixed script. It checks profile access before and after generating audio. A page load cannot start speech generation. The browser reuses the clip until the selection changes or the component closes. The [server cache](../../lib/voice-speech.ts) can reuse a clip for up to five minutes. Each web process limits sample requests to 12 per profile per minute. This is a local throttle. Set provider limits separately.

## Changes during a call or note

The [gateway](../../server/sammy-device.ts) checks the binding at admission and every **five seconds** while an action is active. It also checks before dialing or retrying Live, opening note streaming, releasing a note, falling back to a file and synthesizing reply segments. A scheduled quiet boundary triggers a fresh check. Each successful read grants at most **12 seconds** from the start of that read. A definitive denial stops the action. The heartbeat can retry one transient failure. A stalled query cannot keep the session open indefinitely.

Revocation takes time to reach a running connection. Database and event-loop delays affect when the socket closes. Audio and context already sent to a provider cannot be recalled. Replacing a transport requires a fresh matching binding and the same permission revision. Reconnecting cannot renew the old deadline.

| Change | What happens |
|---|---|
| Memory turns off, or someone edits or deletes a remembered fact while memory is on | The [device context trigger](../../db/006_device_context.sql) closes affected call records and cancels in-flight voice attempts and their unfinished turns in the same transaction. The gateway ends the old action at its next check. A fresh call loads the new context. |
| Device, project, current location, weather, image or web access is withdrawn | The same reset applies, even after an immediate off/on change. Disabling devices also revokes the pairing. [Current location](../../lib/turn-location.ts) is browser-only. For weather, a voice request can use a named place or a saved home city. |
| New facts, automatic learning, enabling a tool or changes to another profile | These do not reset the call. The permission counters are independent of learning and conversation revisions. They stay on the server and never enter the model prompt. |
| Quiet hours start | Decline new actions. Stop an unreleased note. A sent note may finish silently in chat. Live substitutes silence for new microphone samples and lets the final answer drain. Permission checks continue during that drain. |

Completed messages and independent projects survive a device context reset. A draft answer that was still streaming is withdrawn. Separate history and deletion controls still apply.

## Verify a change offline

Install the [development tools](../start/prerequisites.md) and run `pnpm install --frozen-lockfile`. Choose the checks for the behavior you changed.

```sh
node --import ./scripts/fixtures/reject-unmocked-fetch.cjs --import tsx --test server/call-rules.test.ts server/call-lifecycle.test.ts
pnpm eval:decisions
```

The rule tests cover clock boundaries, queue edits, ownership and failed saves. The lifecycle tests check ordered playback, review, hangup, retry and game events. The decision evaluator passes fictional choices through the current choice validator and actual controller. It reports the resulting route and fails on a mismatched outcome or duplicate dispatch. Model judgment, spoken quality and latency require separate evaluation.

For changes to the gateway, playback or call orchestration, include the relevant [transport](../../server/sammy-device.test.ts), [action](../../server/device-actions.test.ts) or [intent](../../lib/handheld/turn-intent.test.ts) tests in the same Node command. For database changes use the [isolated database rehearsal](database.md) with `--voice` to exercise call attribution, titles, receipts, tool permissions and repeated requests. Do not run those fixtures against a persistent household.

For a change to device or note permissions, run the loopback socket tests and the disposable PostgreSQL rehearsal.

```sh
node --import ./scripts/fixtures/reject-unmocked-fetch.cjs --import tsx --test server/sammy-device.test.ts server/device-note-transcription.test.ts server/device-check.test.ts
node --experimental-strip-types scripts/database/rehearse.ts --device-context --voice
```

The [permission fixture](../../scripts/check-device-context.ts) checks runtime grants, owner-only streaming, off/on changes, protected drafts, excluded identifiers, isolated profiles and quiet hours. The [note tests](../../server/device-note-transcription.test.ts) check the 90-second limit, local handshake, both opt-ins, cancellation and fallback. The socket tests intercept provider connections locally. They cannot measure a real provider’s timing, retention or billing.

For a hardware change, also consult the [firmware diagnostics](../../firmware/diagnostics.md). Software traces cannot establish what a microphone captured, which frames a physical speaker played, or whether an actual board woke or resumed correctly.
