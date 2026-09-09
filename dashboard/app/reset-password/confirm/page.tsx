"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useState } from "react";
import { createSupabaseBrowserClient } from "../../../lib/supabase/client";

// Landed on from the emailed reset link: token_hash + type=recovery in
// the query string (our customized email template). The token is
// redeemed ONLY inside the submit handler — an email scanner
// prefetching the link consumes nothing (Gmail's link scanner was
// eating the default one-time links before the user could click).
//
// Review pass 14 (2026-09-09): this page acts ONLY when it holds a
// recovery token. It used to also accept "the visitor already has a
// session" and call updateUser directly — which let anyone at an
// unlocked laptop (or holding a stolen cookie) set a new password
// without knowing the current one and then sign the real owner's other
// devices out. The signed-in path is /settings, which re-authenticates
// with the current password first.
export default function ResetPasswordConfirmPage() {
  return (
    <Suspense>
      <ResetPasswordConfirmForm />
    </Suspense>
  );
}

function ResetPasswordConfirmForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const tokenHash = searchParams.get("token_hash");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (tokenHash === null || tokenHash.trim() === "") {
    return (
      <main>
        <h1>Choose a new password</h1>
        <p className="notice">
          This page only works from the link in a password-reset email.
        </p>
        <p className="muted">
          Signed in and want to change your password? Use <Link href="/settings">Settings</Link>{" "}
          (it asks for your current password first). Forgot it?{" "}
          <Link href="/reset-password">Request a reset link</Link>.
        </p>
      </main>
    );
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const supabase = createSupabaseBrowserClient();

    const { error: verifyError } = await supabase.auth.verifyOtp({
      type: "recovery",
      token_hash: tokenHash as string,
    });
    if (verifyError) {
      setError(
        "This reset link is no longer valid — it may have been used or expired. Request a new one from the sign-in page."
      );
      setBusy(false);
      return;
    }

    const { error: updateError } = await supabase.auth.updateUser({ password });
    if (updateError) {
      setError(
        "Could not set the new password — the reset link may have expired. Request a new one from the sign-in page."
      );
      setBusy(false);
      return;
    }
    // Security review fix (2026-08-27): a password reset must actually
    // remediate a stolen session — revoke every session EXCEPT this one,
    // so an attacker holding old tokens is signed out now, not at token
    // expiry. Best-effort: a failure here must not strand the user who
    // just successfully reset their password.
    try {
      await supabase.auth.signOut({ scope: "others" });
    } catch {
      // Ignored — the reset itself succeeded.
    }
    router.push("/calls");
    router.refresh();
  }

  return (
    <main>
      <h1>Choose a new password</h1>
      <form onSubmit={onSubmit}>
        <label>
          New password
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
          {busy ? "Saving…" : "Set new password"}
        </button>
      </form>
      {error !== null && <p className="error">{error}</p>}
    </main>
  );
}
