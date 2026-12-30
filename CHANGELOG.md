# Changes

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
