import { betterAuth } from "better-auth";
import { username } from "better-auth/plugins";
import { db } from "./db.ts";

function createAuth() {
  return betterAuth({
    database: db,
    // App Platform sets this address at ingress. Local deployments use Better Auth's defaults.
    advanced:
      process.env.SAMMY_DO_INGRESS === "1"
        ? { ipAddress: { ipAddressHeaders: ["do-connecting-ip"] } }
        : undefined,
    plugins: [
      username({
        minUsernameLength: 3,
        maxUsernameLength: 32,
        usernameValidator: (name) => /^[a-zA-Z0-9_.-]+$/.test(name),
      }),
    ],
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      minPasswordLength: 12,
    },
    rateLimit: { enabled: true, storage: "database" },
  });
}

let auth: ReturnType<typeof createAuth> | undefined;

export function getAuth() {
  auth ??= createAuth();
  return auth;
}
