<img align="right" width="120" height="120" alt="Sammy, a blue pixel-art shark" src="public/avatars/reef-blue.png">

# Sammy

Sammy is a self-hosted AI companion for one household. Ask a question in a browser, pick it up on an optional handheld, or work on a longer project in its own thread. Each person has a sign-in, a conversation, optional memory and a collection of saved work. An owner chooses how Sammy responds and what each person can do.

Start with [the disposable demo](docs/start/demo.md). To keep your own accounts and history, use the [web installation guide](docs/start/web.md). Read [how information is shared](docs/household/privacy.md) before using real names, photos or voices.

## Try it locally

**With Docker and Compose** on this computer, run one command from the checkout. See [Docker setup and cleanup](docs/start/demo.md#start-with-docker). The first build downloads an image and packages.

```sh
docker compose -f compose.demo.yaml run --build --rm --service-ports interactive
```

**With native tools** use macOS or Linux, Node 22.13 or later in the 22.x line, pnpm 11.25.0 and PostgreSQL 15 or later with its server tools on your path. See [install the tools](docs/start/prerequisites.md). In a checkout, run as a regular user.

```sh
pnpm install --frozen-lockfile
pnpm demo
```

The launcher builds a temporary site, starts its own database on a private socket and prints a loopback address and three one-time sign-ins. You need no cloud account, API key, device or existing database. Use fictional data only.

1. Sign in as **river**. Ask “Why does ice float?” Check the answer and the two simulated review results in your terminal.
2. In a separate browser profile, sign in as **owner@example.test**. Open **Sammy → Personality & instructions** and try **Hints first**. Preview the instructions, save the change and inspect **Version history**.
3. Under **Parental controls**, choose River. Set quiet hours that include the current UTC time. Check that River is paused and Sky can still send a message.
4. Press **Ctrl+C** in the terminal to remove the temporary installation. For an unattended HTTP and restart check use `pnpm demo:check`.

For example, River asks **“Why does ice float?”** Sammy explains why the same amount of water takes up more space when it freezes. On a paired handheld in a separate installation, a tap starts a call and holding the button records a note.

The demo tests the real app with scripted answers. It always returns the same science explanation for ordinary questions. It cannot demonstrate model quality, evaluate safety or show how a model would respond to your prompt. See the [demo walkthrough](docs/start/demo.md).

## Install a household

| Goal | Start here | What you need |
| --- | --- | --- |
| Keep accounts and history | [Set up the web app](docs/start/web.md) | A fresh PostgreSQL database, separate migration and runtime logins, a private application secret and a sign-in URL |
| Get real answers | [Connect providers](docs/operations/providers.md) | A funded text and review route. The default uses DigitalOcean Inference. Check data eligibility before using real personal information |
| Customize system instructions | [Change Sammy’s style](docs/household/sammy.md) | An owner sign-in. Preview and undo changes without editing code |
| Manage access | [Set parental controls](docs/household/controls.md) | A confirmed household clock, decisions about optional tools and [memory](docs/household/memory.md) |
| Host the app | [DigitalOcean example](docs/start/digitalocean.md) | Your own private services, deployment secrets and HTTPS. Provisioning and inference can incur charges |
| Maintain the installation | [Diagnose a problem](docs/operations/diagnostics.md) · [Back up and restore](docs/operations/backup.md) · [Upgrade](docs/operations/upgrade.md) | Access to your installation and its recovery material |

**Start with web chat.** Keep every optional integration off until you need it. No signup page creates an owner. The private setup command provisions the first one. In the household overview follow **Getting started** to confirm the clock, inspect the connections, add a profile and check the first reviewed reply.

**What it might cost.** A [small DigitalOcean example](docs/start/digitalocean.md) starts around $25/month for web and a single-node database. Add about $25 for a separate worker and $5 for private media storage. Allow for jobs, traffic and metered services. A sample text decision at standard rates costs about $0.013. [See assumptions and voice costs](docs/operations/providers.md#estimate-the-cost) before enabling live traffic.

## Before inviting anyone

- **An owner can enter a profile.** Explain what adults can see and do, including reading messages and saved files and using connected accounts. Tell members who operates the server and how to ask for help.
- **Answers can appear before review finishes.** A later decision can remove or replace words. It cannot recall what a person saw or heard. If the reviewer is unavailable, a normal answer can remain visible. Files and new memories have separate approval requirements. Read [reply review](docs/household/reviews.md).
- **Self-hosting gives you responsibility for the data.** Real answers send information to model and review providers. Turning off web search does not stop that traffic. Verify the [data routes](docs/household/privacy.md) for your audience, account and jurisdiction. This project makes no child-safety or compliance guarantee.
- **Check the payer before sending a request.** The demo incurs no hosted AI usage. A real message may trigger decisions, review, titles, memory and tools. OpenAI Direct is a separate billing route even when a project computer runs on DigitalOcean. The app does not impose a total spending cap.

## Optional features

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
- Check the [configuration reference](docs/operations/configuration.md), [contribution guide](CONTRIBUTING.md) and [changes](CHANGELOG.md).

Sammy was created by [@joethehuman](https://github.com/joethehuman). See [licensing](LICENSE.md) and the [software and asset credits](THIRD_PARTY_NOTICES.md). Each installation has its own operator.

For security or privacy concerns follow [private reporting](SECURITY.md). Please keep credentials, conversations, recordings, real names and personal screenshots out of issues and pull requests.
