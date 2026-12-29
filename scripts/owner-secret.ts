import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";

export class OwnerInputError extends Error {}

// Readline handles raw-mode editing. Discard display output so typed and pasted secrets stay hidden.
export async function promptSecret(label: string, confirm?: string) {
  if (!process.stdin.isTTY) throw new OwnerInputError("Use an interactive terminal to enter the password.");
  const silent = new Writable({
    write(_chunk, _encoding, done) {
      done();
    },
  });
  const prompt = createInterface({ input: process.stdin, output: silent, terminal: true, historySize: 0 });
  const cancelled = new AbortController();
  prompt.on("SIGINT", () => cancelled.abort());
  prompt.on("close", () => cancelled.abort());
  async function ask(label: string) {
    process.stderr.write(label);
    try {
      return await prompt.question("", { signal: cancelled.signal });
    } catch {
      throw new OwnerInputError("Password entry cancelled.");
    } finally {
      process.stderr.write("\n");
    }
  }
  try {
    const password = await ask(label);
    if (confirm && password !== (await ask(confirm))) throw new OwnerInputError("Passwords did not match.");
    return password;
  } finally {
    prompt.close();
  }
}

export async function promptOwnerPassword() {
  const { ownerPasswordMin, ownerPasswordMax } = await import("../lib/owner-password.ts");
  return promptSecret(
    `New owner password (${ownerPasswordMin}–${ownerPasswordMax} characters): `,
    "Confirm new password: ",
  );
}
