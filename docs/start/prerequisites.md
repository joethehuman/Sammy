# Prepare a development machine

Use a terminal under your normal account. The software and source downloads need internet access. No paid model key or cloud account is required to install these tools.

- **Trying Sammy** only needs the tools in sections 1 and 2. Then follow the [demo guide](demo.md).
- **Keeping a household** also needs a persistent database. For a fresh local database, continue through section 3. With a managed database, ask its administrator to provide the two roles described under [Database roles](#database-roles).

## 1. Node and pnpm

This release uses Node 22.13 or newer within the 22.x line. On macOS or Linux, install [nvm](https://github.com/nvm-sh/nvm#installing-and-updating) for your account, open a fresh terminal and run the following. Use the [pnpm installer](https://pnpm.io/installation) for the exact version in `package.json`.

```sh
nvm install 22
nvm use 22
npm install --global pnpm@11.25.0
node --version
pnpm --version
```

Expect `v22.13.0` or a later `v22` release, and `11.25.0`. If another terminal starts a different Node version, run `nvm use 22` again. Check `command -v node` and `command -v pnpm` before troubleshooting an install. Do not use `sudo` for pnpm or the app.

## 2. PostgreSQL tools

You need the server binaries as well as the interactive client. Install one PostgreSQL version, 15 or newer, and keep its tools together on `PATH`.

**macOS with [Homebrew](https://formulae.brew.sh/formula/postgresql@16)**

```sh
brew install postgresql@16
export PATH="$(brew --prefix postgresql@16)/bin:$PATH"
```

**Debian or Ubuntu**

```sh
sudo apt-get update
sudo apt-get install postgresql postgresql-client
export PATH="$(pg_config --bindir):$PATH"
```

If the default package is older than PostgreSQL 15, use the upstream package instructions for [Debian](https://www.postgresql.org/download/linux/debian/) or [Ubuntu](https://www.postgresql.org/download/linux/ubuntu/). When `pg_config` is missing or points at another installation, use the actual server directory such as `/usr/lib/postgresql/15/bin`. For other systems see [PostgreSQL downloads](https://www.postgresql.org/download/).

**Verify the tools in this terminal**

```sh
postgres --version
initdb --version
pg_ctl --version
psql --version
```

All four commands should show the same major version. Keep the `PATH` adjustment in new terminals you use for this project. The [demo](demo.md) starts its own private cluster. Stop here if that is all you want.

## 3. Create a dedicated local cluster

Use **Bash** as your normal user. Start in a clean terminal without exported `PG*` settings or a `DATABASE_URL`. The example keeps data outside the checkout. Port `55432` leaves a default service on `5432` alone. Use a private directory with a short absolute path and no apostrophes. If a cluster already exists there, skip initialization and inspect its configuration first.

### Database roles

| Login | Purpose |
|---|---|
| Your operating-system account | Initializes this local cluster. PostgreSQL uses [peer authentication](https://www.postgresql.org/docs/15/auth-peer.html) for local administration. |
| `sammy_owner` | Owns the Sammy database. Creates objects on schema `public` and runs setup, migrations, backup and administrative recovery. |
| `sammy_web` | Runs web and worker processes with restricted grants and row policies. No schema creation, administrative privileges, bypass of row policies or membership in the owner login. |

### Initialize a new cluster

Paste this function into Bash. It creates the private directory, initializes a fresh database server, starts it and creates the two application logins. Supply a different password for each when prompted by [createuser](https://www.postgresql.org/docs/current/app-createuser.html). Save both in a password manager. The local administrator’s operating-system name must differ from the two application logins.

```bash
sammy_new_cluster() (
  set -eu
  umask 077
  export PGHOST="$1" PGPORT=55432
  case "$2" in 127.0.0.1|"") ;; *) exit 1 ;; esac
  mkdir -p "$(dirname "$PGHOST")"
  mkdir -m 700 "$PGHOST"
  initdb -D "$PGHOST/data" --locale=C --encoding=UTF8 \
    --auth-local=peer --auth-host=scram-sha-256
  hba="$PGHOST/data/pg_hba.conf"
  {
    printf '%s\n' 'local all sammy_owner scram-sha-256' 'local all sammy_web scram-sha-256'
    cat "$hba"
  } > "$hba.new"
  mv "$hba.new" "$hba"
  pg_ctl -D "$PGHOST/data" -l "$PGHOST/server.log" \
    -o "-h '$2' -p 55432 -k '$PGHOST'" -w start
  psql -X -P pager=off -d postgres -c 'SELECT current_user, current_database()'
  createuser --login --no-superuser --no-createdb --no-createrole --pwprompt sammy_owner
  createuser --login --no-superuser --no-createdb --no-createrole --pwprompt sammy_web
)
```

The [first matching authentication rule](https://www.postgresql.org/docs/15/auth-pg-hba-conf.html) wins. Both Sammy logins use [SCRAM passwords](https://www.postgresql.org/docs/15/auth-password.html) on the private socket, which lets the backup tool connect as the migration owner. Other local logins keep the [initdb](https://www.postgresql.org/docs/15/app-initdb.html) peer rule.

**For a restore**, return to [Restore into isolation](../operations/backup.md#restore-into-isolation) now. The remaining commands create a new household.

### Create the source database

Run these commands once. The second argument enables loopback for the web app. Check that the administrator query shows your own account and the `postgres` maintenance database. If the function reports a failure, resolve it before proceeding.

```bash
sammy_new_cluster "$HOME/.local/share/sammy" 127.0.0.1
```

Use [createdb](https://www.postgresql.org/docs/current/app-createdb.html) to assign database ownership and restrict [schema creation](https://www.postgresql.org/docs/current/ddl-schemas.html) in the new database.

```bash
(
  set -e
  export PGHOST="$HOME/.local/share/sammy" PGPORT=55432
  createdb --owner=sammy_owner sammy
  psql -X -P pager=off -d sammy -v ON_ERROR_STOP=1 -c 'REVOKE CREATE ON SCHEMA public FROM PUBLIC'
  psql -X -P pager=off -U sammy_owner -d sammy -c 'SELECT current_user'
  psql -X -P pager=off -U sammy_web -d sammy -c 'SELECT current_user'
)
```

Confirm both password prompts succeed and the displayed role names match. Continue to [web setup](web.md).

### Restart after a reboot

Start this existing cluster without rerunning initialization or creating logins.

```sh
sammy_pg="$HOME/.local/share/sammy"
pg_ctl -D "$sammy_pg/data" -l "$sammy_pg/server.log" \
  -o "-h 127.0.0.1 -p 55432 -k '$sammy_pg'" -w start
```

### Startup and ownership problems

- **Role does not exist** or **peer authentication failed** usually means the wrong account or socket. The local administrator is the account that ran `initdb`. Use `-h "$HOME/.local/share/sammy" -p 55432 -d postgres`. For a dedicated cluster created with peer-only local access, place `local all sammy_owner scram-sha-256` and `local all sammy_web scram-sha-256` on separate lines before the first peer rule in `data/pg_hba.conf`. Run `pg_ctl -D "$HOME/.local/share/sammy/data" reload` and verify both password prompts over the private socket. Keep peer authentication for the local administrator.
- **Permission denied for schema public** during setup means the migration login lacks schema creation rights. Confirm the database and owner with `psql -X -P pager=off -h "$HOME/.local/share/sammy" -p 55432 -d postgres -c '\l sammy'`. For a managed server ask its administrator to grant `CREATE` on `public` to `sammy_owner` in the dedicated database. Keep the web login restricted.
- **Address already in use** or **server did not start** calls for checking `pg_ctl -D "$HOME/.local/share/sammy/data" status` and the log beside the data directory. If port `55432` belongs to another service, pick a free local port and substitute it here, in the local configuration command and in the administrative function in the web guide. Leave the other service alone.
- **Database or role already exists** can indicate a previous setup. Check the target and stored passwords before proceeding. A fresh household needs an empty database. Recovery uses its existing database.
- **Socket path too long** can occur with a long home directory name. Choose a shorter private path outside the repository and substitute it consistently in the socket and cluster commands.

To stop the dedicated cluster after stopping Sammy, use `pg_ctl -D "$HOME/.local/share/sammy/data" -m fast -w stop`. The data stays on disk. See [pg_ctl](https://www.postgresql.org/docs/15/app-pg-ctl.html) for server management.
