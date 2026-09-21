import Link from "next/link";
import { createSupabaseServerClient } from "../../lib/supabase/server";
import { getMyBusiness } from "../../lib/queries";
import { ChangePasswordForm } from "./change-password-form";

export const dynamic = "force-dynamic";

// Account settings: who you're signed in as, which business(es) the
// account belongs to, and a change-password form. Reads go through
// lib/queries (the isolation-tested module) and supabase.auth only —
// no inline table reads. The password change itself happens in the
// client form (change-password-form.tsx) because it must re-verify the
// CURRENT password against the auth API in the visitor's own session.
export default async function SettingsPage() {
  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  // Middleware already redirects signed-out visitors; this is the
  // belt-and-suspenders for a race (session expired mid-navigation).
  if (!user || !user.email) {
    return (
      <main>
        <h1>Settings</h1>
        <p className="muted">
          Your session has expired — <Link href="/login">sign in again</Link>.
        </p>
      </main>
    );
  }

  const business = await getMyBusiness(supabase);

  return (
    <main>
      <p className="muted">
        <Link href="/calls">← All calls</Link>
      </p>
      <h1>Settings</h1>

      <h2>Account</h2>
      <dl className="detail">
        <dt>Email</dt>
        <dd>{user.email}</dd>
        <dt>{business.error === null && business.data.length > 1 ? "Businesses" : "Business"}</dt>
        <dd>
          {business.error !== null
            ? "Couldn't load right now — refresh to retry."
            : business.data.length === 0
              ? "Not linked to a business yet — contact the service operator."
              : business.data.map((b) => b.name).join(" · ")}
        </dd>
      </dl>

      <h2>Two-factor authentication</h2>
      <p className="muted">
        {business.error === null && business.data.length > 1
          ? "Required for this account (it manages more than one business). "
          : "Recommended. "}
        <Link href="/settings/two-factor">Manage two-factor authentication</Link>
      </p>

      <h2>Change password</h2>
      <ChangePasswordForm email={user.email} />
    </main>
  );
}
