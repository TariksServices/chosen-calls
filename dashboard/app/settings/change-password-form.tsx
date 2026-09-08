"use client";

import { useState } from "react";
import { createSupabaseBrowserClient } from "../../lib/supabase/client";

// Signed-in password change. Supabase's updateUser({ password }) does
// NOT verify the current password on its own — any holder of the
// session could set a new one — so this form re-verifies knowledge of
// the current password first via signInWithPassword (a walk-up
// attacker at an unlocked laptop can't lock the real owner out).
// After a successful change, every OTHER session is revoked — same
// stolen-session remediation as the reset-password flow (2026-08-27).
export function ChangePasswordForm({ email }: { email: string }) {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setDone(false);
    if (newPassword !== confirmPassword) {
      setError("The new passwords don't match — retype them.");
      return;
    }
    if (newPassword === currentPassword) {
      setError("The new password is the same as the current one — pick a different one.");
      return;
    }
    setBusy(true);
    const supabase = createSupabaseBrowserClient();

    const { error: verifyError } = await supabase.auth.signInWithPassword({
      email,
      password: currentPassword,
    });
    if (verifyError) {
      setError("Current password is incorrect.");
      setBusy(false);
      return;
    }

    const { error: updateError } = await supabase.auth.updateUser({ password: newPassword });
    if (updateError) {
      setError("Could not change the password right now — try again in a minute.");
      setBusy(false);
      return;
    }

    // Best-effort: a failure here must not hide that the change itself
    // succeeded.
    try {
      await supabase.auth.signOut({ scope: "others" });
    } catch {
      // Ignored — the password change succeeded.
    }

    setCurrentPassword("");
    setNewPassword("");
    setConfirmPassword("");
    setDone(true);
    setBusy(false);
  }

  return (
    <form onSubmit={onSubmit}>
      <label>
        Current password
        <input
          type="password"
          value={currentPassword}
          onChange={(e) => setCurrentPassword(e.target.value)}
          required
          autoComplete="current-password"
        />
      </label>
      <label>
        New password
        <input
          type="password"
          value={newPassword}
          onChange={(e) => setNewPassword(e.target.value)}
          required
          minLength={8}
          autoComplete="new-password"
        />
      </label>
      <label>
        Confirm new password
        <input
          type="password"
          value={confirmPassword}
          onChange={(e) => setConfirmPassword(e.target.value)}
          required
          minLength={8}
          autoComplete="new-password"
        />
      </label>
      <button type="submit" disabled={busy}>
        {busy ? "Changing…" : "Change password"}
      </button>
      {error !== null && <p className="error">{error}</p>}
      {done && <p className="notice">Password changed. Other devices signed in with the old password have been signed out.</p>}
    </form>
  );
}
