import Link from "next/link";
import { createSupabaseServerClient } from "../../../lib/supabase/server";
import { TwoFactorSetup } from "./two-factor-setup";

export const dynamic = "force-dynamic";

// Two-factor enrollment (security assessment 2026-09-21, #1). The
// account's requirement (more than one business) is read server-side
// through public.my_mfa_requirement(); enrollment itself happens in the
// client component because the Supabase MFA API binds the factor to
// the visitor's own session.
export default async function TwoFactorPage({
  searchParams,
}: {
  searchParams: Promise<{ required?: string }>;
}) {
  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return (
      <main>
        <h1>Two-factor authentication</h1>
        <p className="muted">
          Your session has expired — <Link href="/login">sign in again</Link>.
        </p>
      </main>
    );
  }
  const params = await searchParams;
  const { data: requirement } = await supabase.rpc("my_mfa_requirement");
  const row = (Array.isArray(requirement) ? requirement[0] : requirement) as { required?: boolean } | null | undefined;
  const required = row?.required === true || params.required === "1";

  return (
    <main>
      <p className="muted">
        <Link href="/settings">← Settings</Link>
      </p>
      <h1>Two-factor authentication</h1>
      {required ? (
        <p className="notice">
          This account manages more than one business, so a second factor is <strong>required</strong>. Until it is
          set up, the dashboard shows no calls.
        </p>
      ) : (
        <p className="muted">
          Optional, and recommended: a 6-digit code from an authenticator app is asked for at every sign-in, so a
          stolen password alone cannot open your dashboard.
        </p>
      )}
      <TwoFactorSetup required={required} />
    </main>
  );
}
