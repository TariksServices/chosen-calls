"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { createSupabaseBrowserClient } from "../../../lib/supabase/client";

type Factor = { id: string; status: "verified" | "unverified"; friendly_name?: string | null };

type Stage =
  | { kind: "loading" }
  | { kind: "off" }
  | { kind: "enrolling"; factorId: string; qrCode: string; secret: string }
  | { kind: "on"; factorId: string; sessionProven: boolean };

const FRIENDLY_NAME = "Chosen Calls dashboard";

export function TwoFactorSetup({ required }: { required: boolean }) {
  const router = useRouter();
  const [stage, setStage] = useState<Stage>({ kind: "loading" });
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [justEnabled, setJustEnabled] = useState(false);

  const load = useCallback(async () => {
    const supabase = createSupabaseBrowserClient();
    const { data: factors, error: listError } = await supabase.auth.mfa.listFactors();
    if (listError) {
      setError("Couldn't read your two-factor status right now — refresh to retry.");
      setStage({ kind: "off" });
      return;
    }
    const totp = (factors?.totp ?? []) as Factor[];
    const verified = totp.find((f) => f.status === "verified");
    if (verified) {
      const { data: aal } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
      setStage({ kind: "on", factorId: verified.id, sessionProven: aal?.currentLevel === "aal2" });
      return;
    }
    setStage({ kind: "off" });
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function startEnrollment() {
    setBusy(true);
    setError(null);
    const supabase = createSupabaseBrowserClient();
    // Abandoned earlier attempts leave unverified factors behind; clear
    // them so the account never carries a stale QR code.
    const { data: factors } = await supabase.auth.mfa.listFactors();
    for (const f of (factors?.totp ?? []) as Factor[]) {
      if (f.status === "unverified") await supabase.auth.mfa.unenroll({ factorId: f.id });
    }
    const { data, error: enrollError } = await supabase.auth.mfa.enroll({ factorType: "totp", friendlyName: FRIENDLY_NAME });
    if (enrollError || !data) {
      setError("Couldn't start setup — refresh and try again.");
      setBusy(false);
      return;
    }
    setStage({ kind: "enrolling", factorId: data.id, qrCode: data.totp.qr_code, secret: data.totp.secret });
    setBusy(false);
  }

  async function confirmEnrollment(e: React.FormEvent) {
    e.preventDefault();
    if (stage.kind !== "enrolling") return;
    setBusy(true);
    setError(null);
    const supabase = createSupabaseBrowserClient();
    const { error: verifyError } = await supabase.auth.mfa.challengeAndVerify({ factorId: stage.factorId, code: code.trim() });
    if (verifyError) {
      setError("That code didn't match. Scan the QR code again if needed, then enter the current 6-digit code.");
      setBusy(false);
      return;
    }
    setCode("");
    setJustEnabled(true);
    setBusy(false);
    await load();
    // The session is now AAL2; server components re-read under it.
    router.refresh();
  }

  async function disable() {
    if (stage.kind !== "on") return;
    if (!window.confirm("Turn off two-factor authentication? Your password alone will open the dashboard again.")) return;
    setBusy(true);
    setError(null);
    const supabase = createSupabaseBrowserClient();
    const { error: unenrollError } = await supabase.auth.mfa.unenroll({ factorId: stage.factorId });
    if (unenrollError) {
      setError("Couldn't turn it off. Sign out, sign back in with your code, and try again.");
      setBusy(false);
      return;
    }
    setJustEnabled(false);
    setBusy(false);
    await load();
    router.refresh();
  }

  if (stage.kind === "loading") return <p className="muted">Checking your two-factor status…</p>;

  if (stage.kind === "on") {
    return (
      <section>
        <p>
          <strong>Two-factor authentication is on.</strong>
          {justEnabled ? " Your authenticator app is linked; you'll be asked for a code at each sign-in." : ""}
        </p>
        {required ? (
          <p className="muted">It stays on for this account because it manages more than one business.</p>
        ) : stage.sessionProven ? (
          <button type="button" onClick={disable} disabled={busy}>
            {busy ? "Working…" : "Turn off two-factor"}
          </button>
        ) : (
          <p className="muted">To turn it off, sign out and sign back in with your code first.</p>
        )}
        {error !== null && <p className="error">{error}</p>}
      </section>
    );
  }

  if (stage.kind === "enrolling") {
    return (
      <section>
        <ol>
          <li>Open an authenticator app (Google Authenticator, 1Password, Authy, or Apple Passwords).</li>
          <li>
            Scan this code:
            <div>
              {/* data: URL from Supabase; allowed by the dashboard's img-src policy */}
              <img src={stage.qrCode} alt="QR code for your authenticator app" width={200} height={200} />
            </div>
            <span className="muted">
              Can&apos;t scan? Enter this key by hand: <code>{stage.secret}</code>
            </span>
          </li>
          <li>Enter the 6-digit code the app shows to finish.</li>
        </ol>
        <form onSubmit={confirmEnrollment}>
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
            {busy ? "Checking…" : "Turn on two-factor"}
          </button>
        </form>
        {error !== null && <p className="error">{error}</p>}
      </section>
    );
  }

  return (
    <section>
      <p>
        <strong>Two-factor authentication is off.</strong>
      </p>
      <button type="button" onClick={startEnrollment} disabled={busy}>
        {busy ? "Starting…" : "Set up two-factor"}
      </button>
      {error !== null && <p className="error">{error}</p>}
    </section>
  );
}
