import type { TestContext } from "node:test";
import { db } from "../lib/db";
import type { ModelRole } from "../lib/household-models";

export function mockHouseholdModels(
  t: Pick<TestContext, "mock">,
  models: Partial<Record<ModelRole, string>> = {},
) {
  t.mock.method(db, "connect", async () => ({
    query: async (sql: string) => {
      if (sql.includes("sammy_household_models")) return { rows: [{ models }] };
      if (sql.includes("set_config")) return { rows: [{ restricted: true }] };
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rows: [] };
      throw new Error("Unexpected test database query");
    },
    release() {},
  }));
}
