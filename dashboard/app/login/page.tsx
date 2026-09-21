"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { createSupabaseBrowserClient } from "../../lib/supabase/client";

export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const supabase = createSupabaseBrowserClient();
    const { error: signInError } = await supabase.auth.signInWithPassword({ email, password });
    if (signInError) {
      // One generic message — never reveal whether the email exists.
      setError("Sign-in failed. Check your email and password and try again.");
      setBusy(false);
      return;
    }
    // A verified second factor sends the session to the code prompt
    // first (security assessment 2026-09-21, #1); the middleware would
    // do the same, this just avoids the bounce.
    const { data: aal } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
    router.push(aal?.nextLevel === "aal2" && aal.currentLevel !== "aal2" ? "/mfa" : "/calls");
    router.refresh();
  }

  return (
    <main>
      <h1>Sign in</h1>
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
            autoComplete="current-password"
          />
        </label>
        <button type="submit" disabled={busy}>
          {busy ? "Signing in…" : "Sign in"}
        </button>
      </form>
      {error !== null && <p className="error">{error}</p>}
      <p className="muted">
        <Link href="/reset-password">Forgot your password?</Link> · New here?{" "}
        <Link href="/signup">Sign up</Link>
      </p>
    </main>
  );
}
