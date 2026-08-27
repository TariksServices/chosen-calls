"use client";

import Link from "next/link";
import { useState } from "react";
import { createSupabaseBrowserClient } from "../../lib/supabase/client";

export default function SignupPage() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const supabase = createSupabaseBrowserClient();
    const { error: signUpError } = await supabase.auth.signUp({ email, password });
    if (signUpError) {
      // Generic on purpose (security review fix, 2026-08-27): the raw
      // Supabase message ("User already registered") is an account-
      // enumeration oracle — same posture as the login and reset pages.
      setError(
        "Sign-up didn't go through. Check the email address and password (at least 8 characters) and try again — or sign in if you already have an account."
      );
      setBusy(false);
      return;
    }
    setDone(true);
  }

  if (done) {
    return (
      <main>
        <h1>Check your email</h1>
        <p className="notice">
          We sent a confirmation link to <strong>{email}</strong>. Confirm your address, then{" "}
          <Link href="/login">sign in</Link>.
        </p>
        <p className="muted">
          Note: an account shows your business&apos;s calls only after it has been linked to your
          business by the service operator. If you sign in and see no business, contact us — that
          step hasn&apos;t happened yet.
        </p>
      </main>
    );
  }

  return (
    <main>
      <h1>Sign up</h1>
      <p className="muted">Chosen Calls — client dashboard</p>
      <form onSubmit={onSubmit}>
        <label>
          Email
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="email" />
        </label>
        <label>
          Password
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
            minLength={8}
            autoComplete="new-password"
          />
        </label>
        <button type="submit" disabled={busy}>
          {busy ? "Signing up…" : "Sign up"}
        </button>
      </form>
      {error !== null && <p className="error">{error}</p>}
      <p className="muted">
        Already have an account? <Link href="/login">Sign in</Link>
      </p>
    </main>
  );
}
