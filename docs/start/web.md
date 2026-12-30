# Start a web household

This path creates a **persistent installation** for one household. [Try the disposable demo](demo.md) first if you only want to explore. You can set up accounts and inspect settings with no inference keys. Actual chat and family review need a paid provider account. Text sent to a configured model can include the question, context and review material.

For App Platform, follow [Deploy Sammy on DigitalOcean](digitalocean.md) from the beginning. It covers the managed database and a full Projects deployment. The local database commands below are for a self-managed installation.

## 1. Prepare the application

Follow the [prerequisites](prerequisites.md) to install Node, pnpm and PostgreSQL. The examples use Bash, the dedicated local database on port 55432 and a web server on port 3000. If your terminal uses another shell, start Bash with `bash` before pasting the administrative function. Start in this repository with a clean shell. Exported variables take precedence over `.env.local`.

```sh
node --version
pnpm --version
pnpm install --frozen-lockfile
pnpm build
```

The basic build compiles the web app. No project computers, project bundles, Google connection, object storage, speech service, firmware, or separate worker are required for this path. Build in a clean environment before supplying credentials.

## 2. Check the database roles

If you haven't created your database yet, follow [Create a dedicated local cluster](prerequisites.md#3-create-a-dedicated-local-cluster). Use a fresh, empty database with separate `sammy_owner` and `sammy_web` logins. A household owner signs into the app with an email and a separate app password. Members have their own usernames and passwords.

For an externally managed database, have the administrator provision equivalent roles and a private connection. The migration login needs `CREATE` on schema `public`. Use verified TLS. When supplying a provider CA via `DATABASE_CA`, omit SSL override parameters in the database URL.

## 3. Configure the restricted runtime

For the dedicated local cluster, run this once and enter the **sammy_web database password**. The command writes a private, ignored `.env.local`, encodes the password for the database URL and generates a new auth secret. It does not connect to a database or replace an existing file.

```sh
node --experimental-strip-types scripts/configure-local.ts
```

The defaults are `--database-port 55432 --web-port 3000` on `127.0.0.1`. For different ports, add these options to the command and substitute your ports in the steps below. Save `BETTER_AUTH_SECRET` securely with your [recovery materials](../operations/backup.md).

For a managed database or manual setup, use the [configuration reference](../operations/configuration.md) and the runtime block in `.env.example`. In a private `.env.local`, supply the restricted database URL with percent-encoded password, the exact web origin, and a fresh auth secret from `openssl rand -hex 32`. Set file permissions with `chmod 600 .env.local` when you create it.

Keep the auth secret stable across restarts and restores. Do not add the migration URL, `RUNTIME_DB_ROLE`, `OWNER_EMAIL` or `OWNER_PASSWORD` to the web or worker environment. Never put keys in `NEXT_PUBLIC_*` variables.

## 4. Bootstrap the owner

The function below opens a subshell for each administrative command. It prompts privately for the **sammy_owner database password**. Set your owner email before pasting the example. The `setup` command then asks twice for a **new household sign-in password** of 16–128 characters. The password prompts keep secrets out of your command history.

```bash
sammy_admin_command() (
  export DATABASE_URL=postgresql://sammy_owner@127.0.0.1:55432/sammy
  export RUNTIME_DB_ROLE=sammy_web
  export OWNER_EMAIL=owner@example.test
  unset OWNER_PASSWORD
  IFS= read -r -s -p 'Database password for sammy_owner: ' PGPASSWORD || exit 1
  printf '\n'
  export PGPASSWORD
  pnpm run "$1"
)
sammy_admin_command setup
```

Use `pnpm run setup` when invoking the script directly. Bare `pnpm setup` is pnpm's own command. In a noninteractive setup job, inject `OWNER_PASSWORD` from your secret manager for that process only. The installer applies migrations and grants, creates the first owner atomically and leaves public registration disabled. Repeating setup for the same address leaves the existing password unchanged. A different owner address is rejected.

## 5. Start and check access

Run the configuration and database checks. Look for `OK` next to **Web settings**, **Node.js** and **Restricted database and schema**. You can manage accounts without provider keys.

```sh
pnpm run doctor --database
```

The shorter `pnpm run doctor` checks configuration without connecting to PostgreSQL. Both commands report model and service setup using the **default models**. They can exit successfully with missing provider keys. Add `--require-default-chat` to either command to require credentials for the default Sammy and family review routes. The doctor never reads household selections. When the local checks pass, start the web server.

```sh
pnpm start
```

In a second terminal, run `curl -fsS http://127.0.0.1:3000/api/ready`. Expect HTTP 200. Readiness checks the restricted database connection. The doctor reports which optional services have their prerequisites. Neither result verifies a live provider key.

Open [local sign-in](http://127.0.0.1:3000/sign-in). Enter the household owner's email and **app password**, confirm the time zone in **Settings**, check **Models & tools** and use **Overview → Add profile** to create a separate member sign-in. The initial time zone is UTC. Optional household tools begin disabled. Confirm [Memory](../household/memory.md) for the profile. It starts at **On request** when configured and **Off** otherwise. Sign in as that member in a separate browser profile to check access.

For development, stop the production process and use `pnpm dev`. Web and worker scripts load `.env.local` before application imports. The web process handles browser turns. Leave background work in the web process on a small installation. Only set `SAMMY_WEB_WORKERS=off` when a separate `pnpm worker` runs the same release with the same restricted role and required service settings.

## 6. Enable real chat deliberately

The default text and review routes use DigitalOcean inference. Before adding a key, check the selected models in the owner settings, your provider's current pricing and account limits. Each message can cause multiple billable requests, including separate review calls. Use a dedicated key available to the selected models. For the defaults, add `DO_INFERENCE_API_KEY` to the runtime environment, restart and run `pnpm run doctor --require-default-chat`.

For OpenAI Direct, check OpenAI billing first and provide its separate `OPENAI_API_KEY`. Restart and select the intended jobs in **Models & tools → Models**. With only this key, select Direct for both **Sammy** and **Family content review**. Check other jobs separately. For either provider, open **Models & tools** as the owner to confirm the saved routes and payer. Replace any unsupported choice explicitly in **Models**. You can leave unused jobs unchanged.

After connecting providers, revisit **Household → Parental controls**. A profile created with memory off stays off until you change it. We recommend [Automatic memory](../household/controls.md#recommended-profile-settings) where available. If you also use a handheld, review the optional early transcription setting there. See [provider setup](../operations/providers.md) for the separate costs and permissions.

Start with a fictional test profile and one harmless question. Verify the reviewed reply, a follow-up, quiet hours and history after a restart before inviting members. A green configuration check alone cannot establish model access or moderation quality. The offline rehearsal uses simulated answers and reviews. Live billing and provider behavior need operator verification.

[Projects require additional configuration](../operations/projects.md). `pnpm bundles` downloads and prepares the worker toolchain. `pnpm build:projects` prepares that toolchain and also builds the web app. Run those commands only when adopting projects.

## Recovery and changes

- **Forgot the owner's password.** Use a trusted terminal with the same database, owner email and auth secret. Recreate the function in step 4 and run `sammy_admin_command recover-owner`. Enter and confirm a new app password privately. A successful reset signs out all owner sessions. Check the new sign-in. Keep the existing auth secret and household.
- **Upgrading.** [Back up the database and recovery secrets](../operations/backup.md) and verify a restore in isolation. Build the new release, then run `sammy_admin_command migrate` once before starting the new web and worker processes. If it fails, stop the rollout and inspect the reported migration and grants. Keep the prior application and matching backup available.
- **Readiness fails.** Confirm the URL uses `sammy_web`, the migration job used `sammy_owner` and `RUNTIME_DB_ROLE=sammy_web`, and both connections target the same database. Rerun `migrate` to repair grants. Never serve requests with the migration login.
- **Sign-in fails.** Use the precise origin configured in `BETTER_AUTH_URL`. Check that no unrelated shell variables override the file. After repeated attempts, wait for the sign-in rate limit to clear. Use owner recovery if needed.
- **Hosting beyond this machine.** Terminate HTTPS at a trusted reverse proxy, set `BETTER_AUTH_URL` to its exact HTTPS origin and restrict direct access to the app port. For ingress from another host or container, explicitly set `SAMMY_BIND_HOST=0.0.0.0`. The app otherwise listens on `127.0.0.1`. Do not expose the database or reuse demo credentials. For a managed deployment, see [Host a new household on DigitalOcean](digitalocean.md).
