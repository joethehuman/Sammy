"use client";

import { ArrowRight, LogOut } from "lucide-react";
import { useState, type FormEvent } from "react";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { DropdownMenuItem } from "../components/ui/dropdown-menu";

async function authClient() {
  const [{ createAuthClient }, { usernameClient }] = await Promise.all([
    import("better-auth/react"),
    import("better-auth/client/plugins"),
  ]);
  return createAuthClient({ plugins: [usernameClient()] });
}

export function SignIn({ destination = "/" }: { destination?: string }) {
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const login = String(fields.get("login") ?? "").trim();
    const password = String(fields.get("password") ?? "");
    setBusy(true);
    setError(false);
    try {
      const client = await authClient();
      const response = login.includes("@")
        ? await client.signIn.email({ email: login, password })
        : await client.signIn.username({ username: login, password });
      if (response.error) setError(true);
      else window.location.replace(destination);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="form-stack" onSubmit={submit}>
      <label>
        Username or email
        <Input name="login" autoComplete="username" autoCapitalize="none" spellCheck={false} required />
      </label>
      <label>
        Password
        <Input name="password" type="password" autoComplete="current-password" required />
      </label>
      {error && (
        <p className="field-error" role="alert">
          Sign-in failed. Check your username and password and try again.
        </p>
      )}
      <Button disabled={busy} aria-busy={busy} type="submit">
        {busy ? "Signing in…" : "Sign in"} <ArrowRight size={16} />
      </Button>
    </form>
  );
}

export function SignOut({ menuItem = false }: { menuItem?: boolean }) {
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);

  async function signOut() {
    setBusy(true);
    setFailed(false);
    try {
      const client = await authClient();
      const result = await client.signOut();
      if (result.error) throw new Error();
      window.location.replace("/");
    } catch {
      setFailed(true);
      setBusy(false);
    }
  }

  const label = (
    <>
      <LogOut aria-hidden />
      <span aria-live="polite">
        {busy ? "Signing out…" : failed ? "Couldn’t sign out. Try again." : "Sign out"}
      </span>
    </>
  );

  if (menuItem) {
    return (
      <DropdownMenuItem
        disabled={busy}
        onSelect={(event) => {
          event.preventDefault();
          void signOut();
        }}
      >
        {label}
      </DropdownMenuItem>
    );
  }

  return (
    <Button type="button" variant="outline" disabled={busy} onClick={signOut}>
      {label}
    </Button>
  );
}
