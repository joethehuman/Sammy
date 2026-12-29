# Work on Sammy

Read the [software license](LICENSE), [artwork terms](BRANDING.md) and [community expectations](CODE_OF_CONDUCT.md). For a security or privacy issue, [report privately](SECURITY.md).

Bug reports, documentation fixes and pull requests are welcome. Support and review are best effort, with no guaranteed response time. For account access, billing or data recovery, contact the person operating your installation.

By submitting original software or documentation, you agree to share that contribution under the [Elastic License 2.0](LICENSE). You keep your copyright. Submit only work you can share. For artwork, identify the artist, source and permitted uses. For third-party material, retain its license and notices and update [the credits](THIRD_PARTY_NOTICES.md).

## A first change

1. Use a branch in a clean checkout. Follow [prerequisites](docs/start/prerequisites.md) and `pnpm install --frozen-lockfile`. Do not copy an operator’s environment, device files or household database.
2. Run `pnpm demo` to see the product with fictional profiles. For an unattended check use `pnpm demo:check`. The [Docker option](docs/start/demo.md#start-with-docker) works without installing the application tools on your computer.
3. Read the [architecture](ARCHITECTURE.md) for the particular path. An approachable first contribution is to clarify one default instruction or improve a fixture that explains a permission boundary.
4. Write a focused case showing what should change and what must stay the same. Use the [test map](docs/development/testing.md). Keep real services, payments, accounts, device writes and deployment outside routine tests.
5. Update the member or operator guide in the same change. When editing the interface, check [keyboard, phone and desktop behavior](docs/development/browser.md). Illustrate with a fictional account if needed. Remove session data and temporary credentials before sharing anything.

## Common tasks

| Goal | Guide |
| --- | --- |
| Change a household preference | [System instructions in the web app](docs/household/sammy.md) |
| Change the shared character | [Fictional prompt comparisons](scripts/character/README.md) |
| Add a capability | [A worked example](docs/development/tool.md), [policy and costs](docs/operations/providers.md) |
| Add an inference route | [Model guide](docs/development/model.md) |
| Change persistent state | [Populated upgrade and restore](docs/development/database.md) |
| Change a device interaction | [Voice flow](docs/development/voice.md) and [firmware](firmware/README.md) |
| Add or replace dependencies | [Notices and provenance](docs/development/dependencies.md) |

## Before requesting review

```sh
pnpm run check
pnpm run format:check
pnpm run config:docs --check
pnpm run check:docs
pnpm run check:offline --list
git diff --check
```

Select the affected tests from the index. Build with `pnpm build` for changes to web routes, framework settings or runtime imports. Use `pnpm run config:docs` to regenerate the example and reference after a configuration change. Include any affected lockfile, notices, migration, upgrade or rollback notes.

Keep one behavior change per pull request when practical. Describe the member’s experience, how to reproduce with fictional data, what you tested and what remains unverified. Call out new data destinations, permissions, costs, compatibility and any external action that cannot be undone. Distinguish a local build from a device trial and scripted output from a model response. Include source, authorship and license information for new material. Avoid unrelated formatting changes and generated builds.

For changes that affect installations, review [compatibility](docs/operations/compatibility.md) and [upgrade behavior](docs/operations/upgrade.md). A merged change does not by itself publish a release, update anyone’s server or install device software.
