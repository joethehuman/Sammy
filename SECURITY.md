# Report a security or privacy concern

**Keep the report private.** Use **Security → Advisories → Report a vulnerability** when [private reporting is available](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability). If that option is unavailable, contact a maintainer privately and agree on a secure channel before sending sensitive details. If you run a separate installation, make a working private contact available to your members.

Do not use public issues, discussions, forks or pull requests for a vulnerability report. Avoid posting a public reproduction.

## Useful information

- Which revision, installation type, operating system and affected component you checked.
- What access a person already needed and what unexpected access or effect occurred.
- The smallest reproduction with **invented people and records** on an isolated installation you control.
- Whether you observed impact or only suspect it, available mitigations and a private way to reach you.

Leave out real names, ages, locations, conversations, removed replies, files, passwords, sign-in cookies, keys, device codes, database dumps and unredacted logs. Do not access another person’s account or installation to demonstrate a problem. Stop if you encounter someone else’s data.

## If you operate the installation

You control your own accounts, backups, provider access and updates. Upstream maintainers have no access to your household or recovery keys. [Contain a possible disclosure](docs/operations/diagnostics.md#suspected-disclosure) before sharing a report. For a lost device, disconnect it under **Overview → Manage → Device → Paired devices**. A paired handheld identifies a profile and cannot verify who is speaking.

Treat accidental access across profiles, consent bypass, exposure of review records, repeated external actions, lost-device access and unintended provider traffic as reportable concerns. A problem with a real member's experience belongs with the household owner. Keep the conversation private even when reporting a software problem.

## Support status

Sammy has no guaranteed response window or automatic update service. A maintainer receiving a report should acknowledge it privately, reproduce with synthetic data, contain any active exposure, agree on disclosure timing and ship a scoped regression check with the correction. Never include sensitive evidence in commits, changelogs or notices.
