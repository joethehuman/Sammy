// A convenience for the dedicated local database in docs/start/prerequisites.md.
// No connection, provider settings, migration credentials or existing file access.
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { OwnerInputError, promptSecret } from "./owner-secret.ts";

const destination = new URL("../.env.local", import.meta.url);
const alreadyConfigured =
  ".env.local already exists. Keep your existing credentials and edit that file directly.";
const usage =
  "Use node --experimental-strip-types scripts/configure-local.ts [--database-port 55432] [--web-port 3000].";

async function configure() {
  const { values } = parseArgs({
    options: {
      "database-port": { type: "string", default: "55432" },
      "web-port": { type: "string", default: "3000" },
    },
  });
  const database = values["database-port"],
    web = values["web-port"];
  if (web === database || [database, web].some((port) => !/^[1-9]\d{0,4}$/.test(port) || +port > 65535)) {
    throw new OwnerInputError("Choose different ports between 1 and 65535. " + usage);
  }
  if (existsSync(destination)) throw new OwnerInputError(alreadyConfigured);
  const password = await promptSecret("Database password for sammy_web: ");
  if (!password) throw new OwnerInputError("The sammy_web password cannot be empty.");

  await writeFile(
    destination,
    [
      `DATABASE_URL=postgresql://sammy_web:${encodeURIComponent(password)}@127.0.0.1:${database}/sammy`,
      `BETTER_AUTH_URL=http://127.0.0.1:${web}`,
      `BETTER_AUTH_SECRET=${randomBytes(32).toString("hex")}`,
      "SAMMY_BIND_HOST=127.0.0.1",
      `PORT=${web}`,
      "",
    ].join("\n"),
    { mode: 0o600, flag: "wx" },
  );
  console.log(
    "Created private .env.local. Back up the auth secret securely, then follow docs/start/web.md for owner setup.",
  );
}

try {
  await configure();
} catch (error) {
  const code = (error as NodeJS.ErrnoException)?.code;
  console.error(
    error instanceof OwnerInputError
      ? error.message
      : code === "EEXIST"
        ? alreadyConfigured
        : code?.startsWith("ERR_PARSE_ARGS")
          ? usage
          : "Could not create .env.local. Check permissions and free space in the checkout.",
  );
  process.exitCode = 1;
}
