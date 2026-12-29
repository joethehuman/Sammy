import { db } from "../lib/db.ts";
import { migrate, MigrationError } from "./migrations.ts";

try {
  console.log("Sammy database migrations applied through", await migrate());
  console.log("Runtime grants applied.");
} catch (error) {
  console.error(
    error instanceof MigrationError
      ? error.message
      : "Database migration failed. Check the owner connection, database permissions and PostgreSQL logs.",
  );
  process.exitCode = 1;
} finally {
  await db.end();
}
