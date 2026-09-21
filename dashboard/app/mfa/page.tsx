"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { createSupabaseBrowserClient } from "../../lib/supabase/client";
import { MFA_ENROLL_PATH } from "../../lib/mfa";

// Second-factor prompt (security assessment 2026-09-21, #1). Reached
// after a password sign-in when the account has a verified TOTP factor
// and this session has not proven it yet. A correct code upgrades the
// session to AAL2 (Supabase re-issues the JWT with aal=aal2), which is
// what private.get_my_business_ids() checks for multi-business accounts.
export default function MfaPromptPage() {
  const router = useRouter();
  const [factorId, setFactorId] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const supabase = createSupabaseBrowserClient();
      const { data: aal } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
      if (aal?.currentLevel === "aal2") {
        router.replace("/calls");
        return;
      }
      const { data: factors } = await supabase.auth.mfa.listFactors();
      const verified = factors?.totp.find((f) => f.status === "verified") ?? null;
      if (verified === null) {
        // Nothing to prove — enrollment (or the dashboard) is the place.
        router.replace(MFA_ENROLL_PATH);
        return;
      }
      if (!cancelled) {
        setFactorId(verified.id);
        setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [router]);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (factorId === null) return;
    setBusy(true);
    setError(null);
    const supabase = createSupabaseBrowserClient();
    const { error: verifyError } = await supabase.auth.mfa.challengeAndVerify({ factorId, code: code.trim() });
    if (verifyError) {
      // One generic message; the authenticator app's clock or a typo
      // are the usual causes and both get the same advice.
      setError("That code didn't work. Check the 6-digit code in your authenticator app and try again.");
      setBusy(false);
      return;
    }
    router.push("/calls");
    router.refresh();
  }

  return (
    <main>
      <h1>Enter your code</h1>
      <p className="muted">Open your authenticator app and enter the 6-digit code for Chosen Calls.</p>
      {loading ? (
        <p className="muted">Checking your account…</p>
      ) : (
        <form onSubmit={onSubmit}>
          <label>
            6-digit code
            <input
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]{6}"
              maxLength={6}
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
              required
              autoFocus
            />
          </label>
          <button type="submit" disabled={busy || code.length !== 6}>
            {busy ? "Checking…" : "Continue"}
          </button>
        </form>
      )}
      {error !== null && <p className="error">{error}</p>}
      <form method="post" action="/logout">
        <p className="muted">
          Not you, or lost your authenticator? <button type="submit" className="link">Sign out</button> and contact the
          service operator.
        </p>
      </form>
    </main>
  );
}
