# Try Sammy with a fictional household

You can try sign-in, chat history, profile isolation and household settings without a provider account, API key, cloud project, microphone or device. The demo uses a real PostgreSQL database and the same web app as a household. It simulates the provider responses for chat and family review. **Use fictional details only.** The simulated reviewer cannot judge safety.

Choose one way to start. [Docker](#start-with-docker) supplies all the tools in a container. The [native commands](#start) use Node, pnpm and PostgreSQL on your computer. For an unattended check, skip to [Verify from the terminal](#verify-from-the-terminal).

## Start

On macOS or Linux, follow the first two [prerequisite steps](prerequisites.md) to install the pinned tools. Run as a regular user from this repository. You can leave any existing PostgreSQL service alone.

```sh
pnpm install --frozen-lockfile
pnpm demo
```

The install downloads software packages if they aren't cached. `pnpm demo` builds a temporary web app, creates a private database and prints a local sign-in link with three new passwords. Keep that terminal open and private. Each run gives you a different port and fresh passwords. Local setup may take a minute. Nothing needs to be added to `.env.local`.

## Start with Docker

Use a private terminal in the repository root with Docker and Compose running on **this computer**. A remote Docker context would run the demo and publish the port on the other machine. Leave port `3843` free. The initial build downloads the image and packages and can take a few minutes.

```sh
docker compose -f compose.demo.yaml run --build --rm --service-ports interactive
```

Wait for the three temporary passwords, then open [http://127.0.0.1:3843/sign-in](http://127.0.0.1:3843/sign-in) in a private window. Keep the terminal open. Use the exact address, including `127.0.0.1`. Avoid recording the terminal, forwarding the port or sharing this service.

The interactive service publishes only on the Docker host's IPv4 loopback address. A small TCP relay on a dedicated Docker bridge forwards traffic to the web app inside the container. The app still blocks external requests and simulates the provider. The bridge has a network route. For a container with networking disabled, use the [terminal check](#verify-from-the-terminal).

## Try both sides

[Follow the illustrated tour](../household/walkthrough.md) to see the chat, instruction editor and parental controls. You can use each sign-in again until you stop this run.

1. Open the exact sign-in link printed by the command in a private window. Check the **Local demo** label.
2. Sign in as `river` with the password beside that username. Send “Why does ice float?” The scripted reply explains density. Every ordinary question gets that same reply. Two simulated checks cover the member message and the streamed answer. The terminal shows the outcomes.
3. Open a separate browser profile or sign out. Use `owner@example.test` and its printed password to open the household. Open **Parental controls**, select River, set quiet hours covering the current UTC time and save. Try sending another message as River. Then clear the schedule as owner. Sky has a separate profile.
4. Sign in as `sky`. River's private chat and owner review history are unavailable. The owner can inspect family controls and review instructions. A clean sample exchange leaves no removed passage in the review history.

The fixture never sends input to an AI service. Changing writing guidance cannot change its hard-coded answer. Connecting paid providers, using external tools, and testing real moderation, calls or projects require a [separate installation](web.md). Never paste credentials into the demo.

## Stop and reset

Press **Ctrl+C** in the original terminal and wait for `Temporary demo removed.` Close the private browser windows and clear or close the terminal to discard the local session and printed passwords. Repeat the same start command for fresh passwords and an empty history. Nothing is migrated from the demo to an installation.

**With Docker**, `--rm` removes the stopped container. The image and build cache remain available for the next run. After stopping the demo, remove its empty bridge with the following command.

```sh
docker compose -f compose.demo.yaml --profile interactive down
```

**With a native installation**, if power loss or an abrupt stop interrupts cleanup, inspect your OS temporary directory for the specific `sammy-demo-…` directory you just created. Confirm it belongs to you. If its PostgreSQL server is still running, stop only that cluster with `pg_ctl -D "/exact/path/to/sammy-demo-…/data" -m fast stop` before removing that one directory. Never point cleanup at a household database.

## Verify from the terminal

Choose one command. Neither prints sign-in credentials.

```sh
pnpm demo:check
```

Or use Docker with Compose for the same check. The image build needs access to package registries. The running check uses a regular user with no network, published ports or host directory mounts.

```sh
docker compose -f compose.demo.yaml run --build --rm demo
```

The check creates a disposable household. It repeats setup, signs in as all three users, checks the household pages and private contact visibility, denies access across profiles, and submits one turn through the web API. It verifies both simulated reviews and their persisted text, restarts the web process, checks the same session and history, and retries the same request without duplicating the turn. It removes its cluster on exit.

## How the demo stays local

The launcher copies the web sources into a new private temporary directory. It excludes environment files, gives the processes a clean environment and builds there. PostgreSQL accepts connections through that directory's Unix socket only. The web app listens on IPv4 loopback, limits requests to the printed host and rejects device upgrades. The demo preload intercepts the one simulated provider endpoint and blocks other external fetches and socket connections. Stay on the demo site while testing. Ordinary links you open separately can leave the site.

## If setup stops

- For Docker, check that the command includes `--service-ports interactive` and runs in a private terminal. A second copy cannot use the same port. If port `3843` is busy, stop the first demo or use the native command for a fresh port. Keep the Docker mapping unchanged so sign-in and browser requests share one origin.
- If a native dependency is missing, run `pnpm install --frozen-lockfile` in the repository root. For missing commands or version mismatches, check the [server tools](prerequisites.md#2-postgresql-tools). A client-only installation may provide `psql` without `initdb` or `postgres`.
- Use a normal account without `sudo`. If a terminal is unavailable use the [unattended check](#verify-from-the-terminal).
- If the native build reports `ENOSPC`, check both the checkout and the temporary volume with `df -h . "${TMPDIR:-/tmp}"`. A small RAM-backed `/tmp` can fill up even with space on the main disk. Try `mkdir -p "$HOME/.cache/sammy-tmp"` and `TMPDIR="$HOME/.cache/sammy-tmp" pnpm demo`. Use a short local path so the database socket fits.
- For the native tool requirements, use `pnpm demo --help`. For a long temporary path, try `TMPDIR=/tmp pnpm demo`.
- If an old session appears, use a new private window and the newest printed passwords. Authentication cookies on one host can cross port numbers.
