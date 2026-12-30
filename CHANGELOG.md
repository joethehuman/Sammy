# Changes

## Unreleased

- Manage everyone from **Overview**, set individual limits in **Parental controls**, and see which profiles can use each feature in **Models & tools**.
- Edit [custom instructions](docs/household/sammy.md) in **Settings** or for one profile. The editor can bring back the previous text as a draft. Earlier revisions stay in the database.
- Choose how long to keep removed replies in **Settings**. Owners can still inspect [removed wording](docs/household/reviews.md) for a specific profile. Members can find **Privacy & help** in their own settings.

Existing settings, permissions and pairings carry over. No new migrations, keys or handheld update are required.

## 0.1.2 · December 30, 2026

- Read [why I built Sammy](README.md#why-i-built-sammy) and follow the [recommended family setup](README.md#recommended-family-setup).
- Show owners when Automatic memory is available and what it can save. Put **Transcribe notes while recording** beside Memory for eligible profiles and explain when OpenAI receives audio.
- Guide operators and coding agents through both choices at handoff. The [DigitalOcean installation](docs/start/digitalocean.md) still works without OpenAI or a handheld.

[Upgrade the web app and worker](docs/operations/upgrade.md) together. Existing settings and new profile defaults stay the same. There are no new migrations or required keys. Handheld firmware remains at 0.1.1. No device update is needed.

## 0.1.1 · December 30, 2026

- The handheld now greets you and reports missed speech or connection trouble in your selected voice. Each of the seven voices has its own three AI-generated recordings and playback levels. Version 0.1.0 used one voice for these lines.
- Check all 21 recordings when building. [Custom recordings](firmware/README.md#custom-spoken-prompts) remain opt-in and keep their own levels. The separate diagnostic sound check is unchanged.
- Identify AI-generated speech in voice settings and explain [what plays locally](docs/household/privacy.md#voice-and-recording).

To hear the change on a 0.1.0 handheld, [build the firmware](firmware/README.md#build-for-your-own-installation) in a fresh build directory for the same server, then follow the [USB installation guide](firmware/install.md). You can keep your current server and pairing. There are no database migrations, provider changes or new keys required. Web-only households can skip this update.

## 0.1.0 · December 30, 2026

The first public release includes the web app, project worker, optional handheld firmware source and two ways to [try Sammy locally](docs/start/demo.md) without provider keys. Sammy is [source-available](LICENSE) for self-hosting, with one household per installation.

Start with an empty database or one with the same [migration history](docs/development/database.md) through the last applied migration. This version includes migrations 001 through 015.

### Household

- Add a first-run checklist, owner-only setup, help contact and household time zone. Membership uses separate sign-ins. Profiles can have an optional age band or birthday.
- Let owners download example instructions, preview five surfaces, add household and personal preferences, compare revisions and restore an earlier version.
- Give each profile independent restrictions within eight household permissions. Preserve restrictions across permission changes and handle overnight and daylight-saving boundaries.
- Offer Off, On request and Automatic memory. Pause older or edited facts for review after a profile change. Separate memory from conversation history.
- Make review retention configurable. Handheld notes wait for release before sending audio to transcription unless both operator and owner enable streaming. Explain what can be shown before a review ends.

### Installation and maintenance

- Document a [full DigitalOcean deployment](docs/start/digitalocean.md) for developers and coding agents, including managed PostgreSQL, restricted model keys, a Projects workbook test and operator handoff.
- Add native and Docker demos with temporary synthetic profiles and scripted responses. Keep regular sign-up closed. Restore owner access from a private terminal.
- Make ordinary web setup independent of project tool downloads. Add a settings catalog, restricted-role checks, diagnosis by model and provider, usage estimates and optional worker configuration.
- Use the 001 baseline and ordered follow-up migrations with digest checks. Rehearse a populated upgrade and matched restore with private files and game progress. Omit temporary review text from the paired backup.
- Check permissions during media edits, project handoff, Google access, recalled context and final delivery. Keep current versions, sources and receipts available for recovery.
- Update the document parser and check that spreadsheet previews use the first visible sheet and the correct worksheet relationship.
- Require an explicit server origin for the optional handheld. Include host checks and a firmware verifier. Pairing and playback require compatible hardware.

### Before using real data

Review [privacy and provider responsibilities](docs/household/privacy.md), [configuration](docs/operations/configuration.md), [upgrade and rollback](docs/operations/upgrade.md) and [compatibility](docs/operations/compatibility.md).
