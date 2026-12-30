# Decide what can leave your household

Sammy is self-hosted. A real conversation still uses external services. **Use the [offline demo](../start/demo.md) and fictional details until you know who receives each type of information.** Before sharing access, open **Settings → Privacy & help** with a member. Tell them which adults can open their profile, which features are on, how to stop sharing and whom to contact. An owner can add the household name and contact in **Household → Settings → Help for members**. Only signed-in people see those details.

## Before using personal information

1. Identify the operator, the owner, the people who will use the installation, their age groups and the applicable rules. An age range adjusts the starting vocabulary. It does not establish eligibility or supply consent.
2. Check **Household → Models & tools**. Write down each selected job, where it runs, who pays, which data it receives and how long it can retain it. Include review, titles, tools and processing after a conversation ends. A model’s name alone does not tell you which company receives the request.
3. Verify the account, region, model, endpoint, provider settings and terms for each route. Keep any unverified feature off. Test first with an adult and synthetic information. Arrange supervision and a way to report a problem and request deletion.
4. Review your own logging, backups, storage access and retention. Decide who can restore data and who can access the restored copy. The distribution supplies no determination of legal compliance or guarantee of suitability for children.

**OpenAI’s [under-18 guidance](https://developers.openai.com/api/docs/guides/safety-checks/under-18-api-guidance)** calls for implementing Zero Data Retention before processing personal data for children under 13 or below the applicable age of digital consent. Check [approval, endpoint eligibility and exceptions](https://developers.openai.com/api/docs/guides/your-data) for your project. Setting `store: false` on a request is insufficient to establish that protection. Check voice, file, image and other endpoints individually.

Read [DigitalOcean Inference data handling](https://docs.digitalocean.com/products/inference/details/data-privacy/) separately from [Harness Runtime data handling](https://docs.digitalocean.com/products/managed-agents/agent-harness-runtime/details/data-privacy/). Inference exceptions include some image and file processing. A remote computer has its own sessions, storage and logs. If relevant, consult the [FTC’s COPPA guidance](https://www.ftc.gov/business-guidance/resources/complying-coppa-frequently-asked-questions) and [Google Workspace user data policy](https://developers.google.com/workspace/workspace-api-user-data-developer-policy). Recheck with the providers and a qualified adviser as needed before changing audience or deployment.

## Who can see what

| Recipient | What can be available |
| --- | --- |
| Member | Their profile, visible conversations, call transcripts, saved facts, saved files and approvals. Access to a paired handheld also grants the ability to speak as that profile. |
| Household owner | Access to profiles, sign-in management, profile activity, household settings and revisions, conversations, saved work, permitted connections, billing reports and any retained [reply review records](reviews.md). |
| Server and backup operators | Database, private objects, logs, service configuration and recovery copies according to their infrastructure access. Protect operator accounts and keys separately. |
| Other people | Anyone with access to a shared browser, an unlocked device, a downloaded file or a shared link may see information. Sign out on shared computers. |

The profile can supply the answering model with a name, optional preferred name and pronouns, age range or derived age and a nearby birthday hint. The profile’s full birth date stays in the profile. Avoid typing private dates or contact details into a prompt, conversation or document. Those have their own routes.

## Data paths

| When | What travels | Where to change it |
| --- | --- | --- |
| Sign-in and storage | Credentials go to your app. PostgreSQL holds account data, sessions, household choices, messages, memory, project state and file records. Private object storage can hold media and PDFs. | Operator settings, **Manage** and [backup policy](../operations/backup.md) |
| Chat, titles and review | The selected AI services can receive instructions, profile context, relevant messages, retrieved facts, permitted files and tool results. Reviewers may see questions and proposed or streamed answers. Automatic titles can require a separate model call. | **Models & tools**, [instructions](sammy.md) and [review history](reviews.md) |
| Memory | Background checks use eligible member messages, related facts and proposed changes. Existing facts can help with later answers. | [Memory mode and removal](memory.md) |
| Research and pictures | Search queries, page addresses and requests can reach the gateway, search providers and source sites. Selected photos, prompts and generated images can reach model and review services. Even a crop can send previews of the full original and the edit to the visual reviewer. | **Web search & browsing**, **Image creation & editing** and **Projects & files** |
| Forecasts and location | **Find city** sends the entered name to Open-Meteo. Saving a selection confirms it through a second lookup. Lookups can send cities or coordinates to Open-Meteo or the US National Weather Service. The browser rounds a current position to two decimal places before sending it. A saved home city is a separate setting. | **Weather**, **Current location**, browser permission and **Location & units** |
| Longer projects | A DigitalOcean computer can receive the brief, selected material and restored project files. The helper model can use a different provider. An isolated computer checks workbooks and game cartridges. The app handles text, image and PDF files. | [Projects](../operations/projects.md) and [file permissions](files.md) |
| Google | A stored encrypted refresh credential enables authorized requests. File reads can occur without a new prompt. A member or owner must approve file changes and each Gmail action. The AI service may receive relevant results. A published reply can include details from those results. | [Google settings, revocation and approval expiry](../operations/google.md) |
| Activity and billing | Profile usage events include model, provider, units, timestamps, request references and available cost estimates. Optional billing connections retrieve account or project totals. | **Overview**, **Settings → Billing connections** and [provider setup](../operations/providers.md) |

Ending a location request clears its temporary turn coordinates when the turn completes, fails or is canceled. Place names in answers, past messages and a chosen home city can remain. Turning location off cannot retract information sent to a service.

## Voice and recording

Sammy’s built-in voices are AI-generated. Tell everyone who will use the handheld, including children, before their first call. The greeting and two short error messages are [recordings stored on the board](../../firmware/README.md#custom-spoken-prompts). Playing them sends no audio to a provider and generates no new speech. Calls, notes and previews have separate data paths.

| Feature | When audio leaves the device | What to check |
| --- | --- | --- |
| Browser dictation | The browser records up to 90 seconds. Stopping, sending or reaching the limit submits the recording through the server to OpenAI. Cancel before stopping to discard it. | Edit the transcript before sending the message. The app keeps no dictation audio copy. |
| Voice sample | Pressing **Play voice sample** sends a fixed line to OpenAI for paid speech generation when no cached sample is available. No microphone or conversation is required. | A member can check their voice and current note setting under **Customize Sammy**. |
| Handheld voice note | While recording, frames go to your server. By default the server submits a valid recording to OpenAI after release. If both the operator and the profile’s owner allow early transcription, OpenAI may receive sound even if the note is later canceled. | In **Parental controls**, check **Transcribe notes while recording** for that profile. The operator controls availability with `SAMMY_NOTE_TRANSCRIPTION`. |
| Live call | The server continuously streams audio to OpenAI. This session sends a stable profile UUID as a safety identifier. The provider can receive context, tool names and results. Additional calls can classify spoken requests, perform tasks and review responses. | Stop the call, disconnect a lost device and check **Handheld voice**. The note setting does not change calls. |

Approved transcripts and answers can become part of the conversation. Text and audio can reach a member before a review ends. An ordinary reply can remain when review is unavailable. Removal cannot recall what someone heard. For details see [the voice gateway](../development/voice.md) and [reply review](reviews.md).

## Deletion and recovery

- Removing a fact leaves the source conversation intact. Archiving a thread keeps it for later. Deleting a file, deleting a version and hiding a project from Saved have [different effects](files.md).
- A profile deletion removes its sign-in and app records. Some private objects are deleted asynchronously. Confirm cleanup with the operator. A deleted connected account or revoked permission cannot undo an external write or erase an already delivered answer.
- Removing extra instructions creates a revision. Earlier text stays in the database. An owner can load the previous text as a draft. Never put secrets there. For exposed credentials use the [incident checklist](../operations/diagnostics.md#suspected-disclosure).
- **Removed reply history** applies to the private archive of removed words. It does not expire a conversation, approved replacement, activity record, provider log or backup. Do not assume ordinary history expires automatically.
- Set retention for database snapshots, private objects, download links and log archives. A restore can bring back earlier profiles, credentials and permissions. Reapply later removals and restrictions before reopening access. Revoke stale sessions, grants and pairings as needed. See [backup and recovery](../operations/backup.md).
