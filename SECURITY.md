# Report a security or privacy concern

**[Report a vulnerability privately](https://github.com/joethehuman/Sammy/security/advisories/new)** for a security or privacy problem in Sammy. Sign in to GitHub and use **Security → Advisories → Report a vulnerability** in the original repository. [GitHub explains who can read a report](https://docs.github.com/en/code-security/how-tos/report-and-fix-vulnerabilities/report-privately).

If a fork has no reporting form, use the link above for issues in the original project. For a concern about a particular installation, contact its operator privately. Operators should set a working contact in **Household → Settings → Household details** before inviting members.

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

Security fixes target the latest [published release](https://github.com/joethehuman/Sammy/releases/latest). Older versions have no separate maintenance window. Watch **Releases** and **Security alerts** on GitHub and follow the [upgrade guide](docs/operations/upgrade.md) to apply a fix to your installation.

Sammy has no guaranteed response window or automatic update service. A maintainer receiving a report should acknowledge it privately, reproduce with synthetic data, contain any active exposure, agree on disclosure timing and ship a scoped regression check with the correction. Never include sensitive evidence in commits, changelogs or notices.
