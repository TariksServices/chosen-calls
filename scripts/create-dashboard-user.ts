/**
 * Operator tool: create a dashboard auth user and link them to a
 * business (2026-09-07, Sabrina onboarding — the missing companion to
 * set-dashboard-password.ts, which only updates EXISTING users).
 *
 * Creates the Supabase auth user with the email pre-confirmed (no
 * confirmation email is ever sent — free-tier template links get eaten
 * by mail scanners, same reason set-dashboard-password exists) and NO
 * password: sign-in is impossible until the operator runs
 * `npm run set:dashboard-password -- <email>` and hands the password
 * over out-of-band. Then inserts the business_members link.
 *
 * Idempotent: an existing user is reused, an existing membership is
 * reported rather than duplicated.
 *
 * Usage: npm run create:dashboard-user -- <email> <business_id> [owner|member]
 * Requires SUPABASE_SERVICE_ROLE_KEY (operator machine only).
 */

import "dotenv/config";
import { supabase as admin } from "../src/lib/supabase";

async function findUserId(email: string): Promise<string | null> {
  for (let page = 1; page <= 10; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 100 });
    if (error) throw new Error(error.message);
    const hit = data.users.find((u) => (u.email ?? "").toLowerCase() === email);
    if (hit) return hit.id;
    if (data.users.length < 100) break;
  }
  return null;
}

async function main(): Promise<void> {
  const email = process.argv[2]?.trim().toLowerCase();
  const businessId = process.argv[3]?.trim();
  const role = (process.argv[4]?.trim() ?? "owner") as "owner" | "member";
  if (!email || !email.includes("@") || !businessId || !/^[0-9a-f-]{36}$/i.test(businessId) || !["owner", "member"].includes(role)) {
    console.error("Usage: npm run create:dashboard-user -- <email> <business_id (uuid)> [owner|member]");
    process.exit(1);
  }

  const { data: businesses, error: bizErr } = await admin
    .from("businesses")
    .select("business_id, name")
    .eq("business_id", businessId);
  if (bizErr || !businesses || businesses.length !== 1) {
    console.error(`Business ${businessId} not found: ${bizErr?.message ?? "no such row"}`);
    process.exit(1);
  }

  let userId = await findUserId(email);
  if (userId !== null) {
    console.log(`Auth user already exists for ${email} — reusing (${userId}).`);
  } else {
    const { data, error } = await admin.auth.admin.createUser({ email, email_confirm: true });
    if (error || !data.user) throw new Error(`createUser failed: ${error?.message ?? "no user returned"}`);
    userId = data.user.id;
    console.log(`Created auth user ${userId} for ${email} (email pre-confirmed, NO password yet).`);
  }

  const { data: existing, error: memErr } = await admin
    .from("business_members")
    .select("role")
    .eq("user_id", userId)
    .eq("business_id", businessId);
  if (memErr) throw new Error(`membership lookup failed: ${memErr.message}`);
  if (existing && existing.length > 0) {
    console.log(`Membership already exists (role: ${existing[0].role}) — nothing inserted.`);
  } else {
    const { error } = await admin.from("business_members").insert({ user_id: userId, business_id: businessId, role });
    if (error) throw new Error(`business_members insert failed: ${error.message}`);
    console.log(`Linked ${email} to "${businesses[0].name}" as ${role}.`);
  }

  console.log(`NEXT: npm run set:dashboard-password -- ${email}   (interactive, hidden input — run it yourself, hand the password over out-of-band)`);
}

main().catch((err) => {
  console.error("Failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
