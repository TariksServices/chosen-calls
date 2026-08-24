"use client";

import Link from "next/link";
import { useState } from "react";
import { createSupabaseBrowserClient } from "../../lib/supabase/client";

export default function ResetPasswordPage() {
  const [email, setEmail] = useState("");
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    const supabase = createSupabaseBrowserClient();
    // Outcome is reported identically whether or not the email exists —
    // this form must not be an account-enumeration oracle, so the
    // response (and any error) is deliberately not surfaced.
    await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: `${window.location.origin}/reset-password/confirm`,
    });
    setSent(true);
  }

  if (sent) {
    return (
      <main>
        <h1>Check your email</h1>
        <p className="notice">
          If an account exists for <strong>{email}</strong>, a password-reset link is on its way.
        </p>
        <p className="muted">
          <Link href="/login">Back to sign in</Link>
        </p>
      </main>
    );
  }

  return (
    <main>
      <h1>Reset password</h1>
      <form onSubmit={onSubmit}>
        <label>
          Email
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="email" />
        </label>
        <button type="submit" disabled={busy}>
          {busy ? "Sending…" : "Send reset link"}
        </button>
      </form>
      <p className="muted">
        <Link href="/login">Back to sign in</Link>
      </p>
    </main>
  );
}
