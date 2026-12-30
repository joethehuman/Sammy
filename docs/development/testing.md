# Choose focused checks

Work from the repository root with [Node, pnpm and PostgreSQL tools](../start/prerequisites.md). Use a fresh development checkout and a regular user. Keep production settings, existing database connections, device credentials and provider keys out of the test environment.

```sh
pnpm install --frozen-lockfile
pnpm run check:offline --list
```

The [offline index](../../scripts/test-index.mjs) prints subjects and their files. It fails if a test is missing, unlisted or listed twice. Choose one or more subjects, for example `pnpm run check:offline household prompts`. The runner uses a clean child environment and rejects unmocked fetch requests. The runner does not sandbox untrusted code. Run unfamiliar changes in a disposable environment without secrets.

For owner controls, sign-in or chat changes, run the [browser check](browser.md#repeatable-browser-check) for the relevant engine. It uses the production web build with fictional data on loopback.

## Match the change

| What changed | `pnpm run check:offline` subjects | `pnpm run check:database` flags or other checks |
| --- | --- | --- |
| Setup, origin, authentication, [hosting draft](../start/digitalocean.md) or demo | `setup` | `--isolation` and `pnpm demo:check` |
| Access, quiet hours, identity or location | `household`, `tools` | `--household --privacy --device-context` |
| Personality or system instructions | `prompts` | `--household` and [fictional character cases](../../scripts/character/README.md) |
| Scrolling, composer, history or streaming | `chat` | `--chat`, `--history` for scale, [manual interaction](browser.md) |
| Delayed review, withdrawal or retention | `review` | `--reviews --chat`, `--calls` if spoken |
| Model, payment route or provider adapter | `models`, `setup` | `--household` or `--projects` for the affected route |
| Memory, corrections or recall | `memory` | `--memory --privacy`, `--continuity` for long histories |
| Google, search or gateway | `tools` | `--google`, `--enrollment` for service grants |
| Asset, photo, PDF or saved work | `files` | `--files --saved`, `--household` for revocation |
| Project, lease, approval or recovery | `projects` | `--projects --retry`, [checkpoint tests](#optional-local-tools) |
| Call, microphone, transcript or device action | `calls`, `audio`, `device` | `--voice --calls --device-context` and [voice verification](voice.md#verify-a-change-offline) |
| Playable cartridge or handheld game | `games` | `--saved` for progress, [game tools](../../workspace/game-studio/README.md) and host checks below |
| Paid evaluation entry points | `evaluations` | [Inspect offline plans](evaluations.md). Keep live runs separate. |

The [database guide](database.md) describes the flags and their fixtures. Even without flags, the rehearsal sets up a disposable private Unix-socket cluster, tests populated upgrades, backup, restore, grant repair, role separation and owner recovery. The optional fixtures each run on a fresh database. Use the wrapper so scripts cannot inherit a real database. Do not grant bootstrap or test privileges to a running service.

For one failing offline test, an example is `node --import ./scripts/fixtures/reject-unmocked-fetch.cjs --import tsx --test scripts/examples/rotate-photo.test.ts`. This uses the current shell. Supply no service variables. Return the fix to the indexed runner.

## Integration and source checks

- `pnpm demo:check` builds and boots the real web app with a temporary database and scripted provider. It tests local HTTP, sign-in, access, reply review, restart and duplicate submission. It does not exercise a browser engine. Use [the demo](../start/demo.md) for the interactive version.
- `pnpm run eval:decisions` replays call choices without model access. `pnpm run eval:character plan --profiles` checks the scope of a [character comparison](../../scripts/character/README.md). Neither measures live quality.
- `pnpm run check` runs TypeScript. `pnpm run format:check` checks formatting. To keep a small diff, use `pnpm exec prettier --write` followed by the files you changed. Review any generated changes.
- `pnpm run check:docs` checks repository-relative links, Markdown headings and package script names. It sends no external requests. `pnpm run config:docs --check` compares environment examples and the generated settings reference with [their source](../../lib/configuration.ts).
- `pnpm build` builds the web release without running it or preparing paid services. Use `pnpm bundles` only for a project worker. It downloads and validates additional software. Check [dependencies and notices](dependencies.md) when changing them.
- [Change-based checks](../../scripts/ci.mjs) group tests by affected paths. Use `node scripts/ci.mjs --plan app/account-menu.tsx` to inspect a selection. Add cases for changes that span more than one feature.

## Run checks in continuous integration

The [pull request workflow](../../.github/workflows/checks.yml) runs **Sammy checks** for changes targeting `main`. It scans commits and the source archive for credentials, checks types, formatting, configuration and documentation, then selects tests and builds from the changed paths. A change to the package manifest, lockfile or pnpm workspace also checks high or critical dependency advisories and runs the chat, file and project tests. Review [the dependency inventory](dependencies.md) when packages change.

For a contribution from a fork, a maintainer inspects the proposed code, workflow, install scripts and dependencies before approving a run. Approval to run checks is separate from approval to merge.

Use an isolated runner with Node 22, pnpm 11.25.0, PostgreSQL 15 or later, Python 3 and Git. Include a C compiler (`cc`) for the handheld origin and audio checks. Give it read-only source access and no deployment or household credentials. Fetch the base commit and use its full SHA from the trusted event payload. Do not pass user-supplied branch names or commit messages to a shell.

```sh
pnpm install --frozen-lockfile
pnpm run check
pnpm run format:check
pnpm run config:docs --check
pnpm run check:docs
pnpm run check:offline --list
node scripts/ci.mjs --run "$BASE_SHA"
```

Scan the proposed commits and an export of the source including nested archives for credentials. Use a pinned scanner, redact any findings and handle them through [private reporting](../../SECURITY.md). Keep optional hardware, paid evaluations, live networks and production systems out of automated checks. A pull request can change its own test code. Treat it as untrusted and keep secrets out of the runner.

## Optional local tools

Checkpoints use Python’s standard library. Workbooks use the [pinned openpyxl and et_xmlfile versions](../../workspace/wheels.json). The example installs packages in a separate local environment. Skip those installation steps for checkpoint-only work.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install openpyxl==3.1.5 et_xmlfile==2.0.0
(cd workspace && ../.venv/bin/python -m unittest test_checkpoint)
(cd workspace && ../.venv/bin/python -m unittest test_workbook)
```

Use `python3 scripts/check-game-inputs.py` to inspect checked-in game packages. For firmware, choose the [host checks](../../firmware/diagnostics.md#focused-checks) for the affected action. [Build for a test host](../../firmware/README.md#build-for-your-own-installation) without attaching a board. An on-device recording, flash or pairing is a separate decision.

## Add a regression test

1. Make the smallest failing case with invented data. Confirm the intended denial or visible failure before the fix. Include two profiles for access changes.
2. Use `*.test.ts`, `*.test.cjs` or `*.test.mjs` and register it once in the [offline index](../../scripts/test-index.mjs). Mock the external boundary. Check both what happened and what never left the app.
3. Put SQL-dependent cases under `scripts/check-…` with the disposable database guards, then bind them to a named flag in [the fixture index](../../scripts/test-index.mjs). Exercise a refresh, duplicate or worker handoff when persistence matters.
4. Record the exact commands, platform, observed result and any gaps. Separate simulated results from a real service or hardware trial. Keep credentials, generated archives, screenshots and logs outside the repository.
