import { randomUUID } from "node:crypto";

// This only populates configuration checks. The database launcher also
// rejects unmocked fetch calls. Never supply a real endpoint or credential.
export function fictionalProjectSettings() {
  if (
    process.env.SAMMY_TEST_SIGNUP !== "1" ||
    !process.env.PGHOST?.startsWith("/") ||
    !process.env.PGDATABASE ||
    process.env.DATABASE_URL ||
    !process.env.SAMMY_TEST_DB_OWNER
  )
    throw new Error("Use the disposable database rehearsal.");
  Object.assign(process.env, {
    BETTER_AUTH_URL: "https://sammy.example.test",
    DO_INFERENCE_API_KEY: "fixture",
    SAMMY_WORKSPACE_CONFIG_ID: randomUUID(),
    SAMMY_WORKSPACE_TOKEN: "fixture",
    SAMMY_WORKSPACE_AUTH: "token",
    SAMMY_MANAGED_MODEL_CONFIGS: JSON.stringify({ project: { "deepseek-v4-pro-0813": randomUUID() } }),
    SAMMY_WEB_WORKERS: "off",
  });
}
