// Two-factor routing decision (security assessment 2026-09-21, #1).
// Pure: the middleware feeds it the session's assurance levels and the
// account's requirement; it answers "where must this request go?".
// The DATA gate is private.get_my_business_ids() in Postgres
// (20260921110000) — this only steers people to the right page.

export const MFA_PROMPT_PATH = "/mfa";
export const MFA_ENROLL_PATH = "/settings/two-factor";

export type AssuranceLevel = "aal1" | "aal2";

export type MfaRouting =
  | { action: "allow" }
  | { action: "redirect"; to: typeof MFA_PROMPT_PATH | `${typeof MFA_ENROLL_PATH}?required=1` };

export function decideMfaRouting(input: {
  path: string;
  currentLevel: AssuranceLevel;
  // What the session could be upgraded to: "aal2" means a verified
  // factor exists on the account.
  nextLevel: AssuranceLevel;
  // From public.my_mfa_requirement(): more than one business.
  required: boolean;
}): MfaRouting {
  const { path, currentLevel, nextLevel, required } = input;
  // Sign-out must always be reachable; a stuck user needs a way out.
  if (path === "/logout") return { action: "allow" };
  if (currentLevel === "aal2") return { action: "allow" };
  // A factor exists but this session has not proven it: code prompt
  // first, whatever the page (enrollment included — the existing
  // factor must be proven before it can be changed).
  if (nextLevel === "aal2") {
    return path === MFA_PROMPT_PATH ? { action: "allow" } : { action: "redirect", to: MFA_PROMPT_PATH };
  }
  // No factor. Required accounts may only reach enrollment.
  if (required) {
    return path === MFA_ENROLL_PATH ? { action: "allow" } : { action: "redirect", to: `${MFA_ENROLL_PATH}?required=1` };
  }
  return { action: "allow" };
}
