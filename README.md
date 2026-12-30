<img align="right" width="120" height="120" alt="Sammy, a blue pixel-art shark" src="public/avatars/reef-blue.png">

# Sammy

Sammy is a self-hosted AI companion for one household. Ask a question in a browser, pick it up on an optional handheld, or work on a longer project in its own thread. Each person has a sign-in, a conversation, optional memory and a collection of saved work. An owner chooses how Sammy responds and what each person can do.

[Take the illustrated tour](docs/household/walkthrough.md) · [Set custom instructions](docs/household/sammy.md) · [Set parental controls](docs/household/controls.md) · [Install the web app](docs/start/web.md) · [Deploy to DigitalOcean](docs/start/digitalocean.md)

## Why I built Sammy

I built Sammy for my family. I wanted my kids to be able to pick up a little shark, push a button and ask him anything.

The part I love is where a question can go. “How fast can a shark swim?” could turn into “Could I beat one in a race?” and then “Can we make a game where I’m the shark?”

I wanted them to be able to open a browser, play the game they’d dreamed up with Sammy and come back the next day to change the rules. Whether they were talking to the little shark or typing, it should feel like the same Sammy.

As a dad, I also wanted to know what Sammy remembered about each of us and decide what he could do. I’m sharing him so you can make those choices for your family, too.

*[Joe](https://github.com/joethehuman)*

[![River asks Sammy why ice floats in the local demo. Open the illustrated tour.](docs/images/chat.png)](docs/household/walkthrough.md)

## Try it locally

Use the same checkout for the [illustrated tour](docs/household/walkthrough.md) and the demo. Record the commit to repeat the demo later. For a tagged version, follow the instructions in that release.

```sh
git clone --branch main --single-branch https://github.com/joethehuman/Sammy.git
cd Sammy
git rev-parse HEAD
```

**With Docker and Compose** on this computer, run one command from the checkout. See [Docker setup and cleanup](docs/start/demo.md#start-with-docker). The first build downloads an image and packages.

```sh
docker compose -f compose.demo.yaml run --build --rm --service-ports interactive
```

**With native tools** use macOS or Linux, Node 22.13 or later in the 22.x line, pnpm 11.25.0 and PostgreSQL 15 or later with its server tools on your path. See [install the tools](docs/start/prerequisites.md). In a checkout, run as a regular user.

```sh
pnpm install --frozen-lockfile
pnpm demo
```

The launcher builds a temporary site, starts its own database on a private socket and prints a loopback address and three sign-ins that last for this run. You need no cloud account, API key, device or existing database. Use fictional data only.

1. Sign in as **river**. Ask “Why does ice float?” Check the answer and the two simulated review results in your terminal.
2. In a separate browser profile, sign in as **owner@example.test**. Check **Models & tools → Connection details** for **Reviewed reply saved**. Under **Settings → Custom instructions**, try “Give one hint first when we ask about puzzles.” Choose **Save instructions**.
3. Under **Parental controls**, choose River. Set quiet hours that include the current UTC time. Check that River is paused and Sky can still send a message.
4. Press **Ctrl+C** in the terminal to remove the temporary installation. For an unattended HTTP and restart check use `pnpm demo:check`.

The demo uses the real app with a scripted science answer and simulated reviews. You can save instructions, change a rule and see whom it affects. Testing model behavior or moderation requires a separate installation. See [the illustrated tour](docs/household/walkthrough.md) or [demo setup and troubleshooting](docs/start/demo.md).

## Deploy to DigitalOcean

The [DigitalOcean guide](docs/start/digitalocean.md) takes a developer or coding agent from a fresh checkout to a household with reviewed chat, memory, parental controls, Projects, a worker, an isolated file verifier and private storage. It uses DigitalOcean-hosted DeepSeek models. You need a funded account, repository access and a team with the required Harness permissions. See [costs](docs/operations/providers.md#estimate-the-cost) and [what leaves your server](docs/household/privacy.md) first.

Open this repository in Codex or Claude Code and try this request. For deployment, use a [copy you control](docs/start/digitalocean.md#prepare-your-own-repository) so you choose when to update.

> Deploy Sammy into a new project in my DigitalOcean account. Use DigitalOcean-hosted open models, enable Projects and all related functionality, and verify the installation. Follow the repository documentation. Walk me through the recommended profile settings before turning either one on. Ask for any approvals you need and tell me where to put credentials securely.

Supply keys through a secret manager or a private prompt. Keep them out of chat. The owner decides which profiles can use Projects and other tools.

## Recommended family setup

For the experience we have at home, start with the built-in personality and give each person a profile. After you check [what leaves your server](docs/household/privacy.md), make two choices for each profile in **Household → Parental controls**.

- **Choose Automatic memory** so Sammy can pick up details in conversation without anyone saying “remember this.” Background learning and review use paid DigitalOcean inference. Members can see, correct and remove saved facts in **Settings → Memory**.
- **If you use a handheld, turn on Transcribe notes while recording** for quicker replies. OpenAI can receive audio even if you cancel the note. Leave it off to wait until you release the button. Both modes use separately billed OpenAI services.

[Set up and check both options](docs/household/controls.md#recommended-profile-settings). Both are opt-in. You can use Automatic memory and Projects on DigitalOcean without a handheld or an OpenAI account.

## Install a household

| Goal | Start here | What you need |
| --- | --- | --- |
| Keep accounts and history | [Set up the web app](docs/start/web.md) | A fresh PostgreSQL database, separate migration and runtime logins, a private application secret and a sign-in URL |
| Get real answers | [Connect providers](docs/operations/providers.md) | A funded text and review route. The default uses DigitalOcean Inference. Check data eligibility before using real personal information |
| Customize instructions | [Change Sammy’s style](docs/household/sammy.md) | An owner sign-in to set preferences for everyone or one profile and undo the last edit |
| Manage access | [Set parental controls](docs/household/controls.md) | A confirmed household clock, decisions about optional tools and [memory](docs/household/memory.md) |
| Host the app | [DigitalOcean installation](docs/start/digitalocean.md) | Your own private services, deployment secrets and HTTPS. Provisioning and inference can incur charges |
| Maintain the installation | [Diagnose a problem](docs/operations/diagnostics.md) · [Back up and restore](docs/operations/backup.md) · [Upgrade](docs/operations/upgrade.md) | Access to your installation and its recovery material |

**Check web chat first.** Read [how information is shared](docs/household/privacy.md) before using real names, photos or voices. Confirm the first reviewed answer, then verify any features you plan to offer. No signup page creates an owner. The private setup command provisions the first one. Confirm the household time zone in **Settings**, add a profile in **Overview** and check the first reviewed reply in **Models & tools → Connection details**.

**What it might cost.** The [full DigitalOcean example](docs/start/digitalocean.md) starts around $55/month for web, a separate worker, a small single-node database and Spaces. A smaller web and database setup starts near $25/month where available. Allow for jobs, traffic, inference and project computers. [See assumptions and voice costs](docs/operations/providers.md#estimate-the-cost) before enabling live traffic.

## Before inviting anyone

- **An owner can enter a profile.** Explain what adults can see and do, including reading messages and saved files and using connected accounts. Tell members who operates the server and how to ask for help.
- **Answers can appear before review finishes.** A later decision can remove or replace words. It cannot recall what a person saw or heard. If the reviewer is unavailable, a normal answer can remain visible. Files and new memories have separate approval requirements. Read [reply review](docs/household/reviews.md).
- **Self-hosting gives you responsibility for the data.** Real answers send information to model and review providers. Turning off web search does not stop that traffic. Verify the [data routes](docs/household/privacy.md) for your audience, account and jurisdiction. This project makes no child-safety or compliance guarantee.
- **Check the payer before sending a request.** The demo incurs no hosted AI usage. A real message may trigger decisions, review, titles, memory and tools. OpenAI Direct is a separate billing route even when a project computer runs on DigitalOcean. The app does not impose a total spending cap.

## Feature guides

| Feature | Read before enabling |
| --- | --- |
| Web search, online images, weather and browser location | [Permissions and data sent](docs/household/controls.md) · [Provider setup](docs/operations/providers.md) |
| Uploaded documents, pictures, programs and saved games | [Files and versions](docs/household/files.md) · [Project computers and independent verification](docs/operations/projects.md) |
| Connected Google accounts | [Consent, access and confirmations](docs/operations/google.md) |
| Voice notes, Talk and dictation | [Voice data](docs/household/privacy.md) · [Gateway](docs/development/voice.md) · [Build and pair the handheld](firmware/README.md) |

See [compatibility and service limits](docs/operations/compatibility.md). A configured credential only means the required setting exists. Verify the account’s access, privacy terms and costs before using a live service.

## Work on Sammy

Read the [architecture map](ARCHITECTURE.md) to follow an answer from a sign-in to a provider, tool, review and saved result. Then choose a task.

- [Change the shared character](scripts/character/README.md), [add a tool](docs/development/tool.md) or [add a model](docs/development/model.md).
- [Change the schema](docs/development/database.md) and [choose focused tests](docs/development/testing.md).
- Check the [configuration reference](docs/operations/configuration.md), [contribution guide](CONTRIBUTING.md) and [release history](CHANGELOG.md).

## License and support

Sammy is source-available under the [Elastic License 2.0](LICENSE). You can run it for your household, modify it and share copies under those terms. The license restricts offering the software as a hosted or managed service. Read the [artwork and branding terms](BRANDING.md) if you share a fork, build a device or sell hardware. [Third-party code and assets](THIRD_PARTY_NOTICES.md) keep their own licenses.

Sammy was created by [@joethehuman](https://github.com/joethehuman). Issues and pull requests are welcome. Community support is best effort. Each operator is responsible for their own hosting, backups, upgrades, costs and member support.

For security or privacy concerns follow [private reporting](SECURITY.md). Please keep credentials, conversations, recordings, real names and personal screenshots out of issues and pull requests.
