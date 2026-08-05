/**
 * Live RLS verification — implements the 7-step plan in
 * AUTH_ARCHITECTURE.md §3 ("How this gets verified — not just written").
 *
 * Runs real @supabase/supabase-js calls against a real Supabase project
 * (never mocked, per §3 point 7): seeds two businesses, creates two real
 * Supabase Auth users, signs in as each via the actual client-side codepath,
 * and asserts row isolation, cross-tenant probes, write rejection, and
 * logged-out access all behave exactly as the RLS policies in
 * supabase/migrations/20260805110000_auth_rls_policies.sql intend.
 *
 * Requires SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, and SUPABASE_ANON_KEY
 * in the environment (see .env.example). Cleans up every row and both auth
 * users it creates, whether the run passes or fails, so nothing it creates
 * is left behind in the project.
 *
 * Usage: npm run verify:rls
 */

import "dotenv/config";
import { randomUUID } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { supabase as adminClient, type Database } from "../src/lib/supabase";

function getRequiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`${name} is required to run this script. See .env.example.`);
  }
  return value;
}

const SUPABASE_URL = getRequiredEnv("SUPABASE_URL");
const SUPABASE_ANON_KEY = getRequiredEnv("SUPABASE_ANON_KEY");

function newAnonClient(): SupabaseClient<Database> {
  // A fresh instance per "user" — each keeps its own in-memory session
  // (or none, for the logged-out case) independently of the others.
  // persistSession: false since this is a script, not a browser; the
  // client still holds the session in memory once signed in, which is all
  // a single query round-trip within this script needs.
  return createClient<Database>(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

// ---------------------------------------------------------------------------
// Result tracking
// ---------------------------------------------------------------------------

type Result = { step: string; description: string; pass: boolean; detail?: string };
const results: Result[] = [];

function record(step: string, description: string, pass: boolean, detail?: string): void {
  results.push({ step, description, pass, detail });
  const tag = pass ? "PASS" : "FAIL";
  const line = `[${tag}] ${step}: ${description}`;
  console.log(detail ? `${line} — ${detail}` : line);
}

// ---------------------------------------------------------------------------
// Seed data captured per test business, used throughout
// ---------------------------------------------------------------------------

interface SeededBusiness {
  label: "A" | "B";
  businessId: string;
  callId: string;
  leadId: string;
  notificationId: string;
  callerPhone: string;
  userEmail: string;
  userPassword: string;
  userId: string;
}

const CLIENT_SCOPED_TABLES = ["calls", "leads", "notifications", "callers"] as const;

async function seedBusiness(label: "A" | "B"): Promise<SeededBusiness> {
  const suffix = randomUUID();

  const { data: business, error: businessError } = await adminClient
    .from("businesses")
    .insert({
      name: `RLS Verify Business ${label} (${suffix})`,
      greeting: `Thanks for calling test business ${label}.`,
      notification_recipient_phone: "+15555550100",
      notification_recipient_email: `rls-verify-${label.toLowerCase()}@example.com`,
    })
    .select("business_id")
    .single();
  if (businessError || !business) {
    throw new Error(`seed business ${label} failed: ${businessError?.message}`);
  }
  const businessId = business.business_id;

  const { data: call, error: callError } = await adminClient
    .from("calls")
    .insert({
      business_id: businessId,
      elevenlabs_conversation_id: `rls-verify-${label}-${suffix}`,
      elevenlabs_call_sid: null,
      start_time: new Date().toISOString(),
      end_time: null,
      duration_seconds: null,
      caller_phone: null,
      called_phone: "+15555550100",
      caller_category: "buyer",
      confidence: null,
      recording_url: null,
      transcript: null,
      summary: null,
    })
    .select("call_id")
    .single();
  if (callError || !call) {
    throw new Error(`seed call for business ${label} failed: ${callError?.message}`);
  }
  const callId = call.call_id;

  const { data: lead, error: leadError } = await adminClient
    .from("leads")
    .insert({
      business_id: businessId,
      call_id: callId,
      lead_type: "buyer",
      areas_of_interest: null,
      budget: null,
      timeline: null,
      preapproval_status: null,
      property_address: null,
      listing_status: null,
      urgency: null,
      callback_reason: null,
      follow_up_action: null,
    })
    .select("lead_id")
    .single();
  if (leadError || !lead) {
    throw new Error(`seed lead for business ${label} failed: ${leadError?.message}`);
  }

  const { data: notification, error: notificationError } = await adminClient
    .from("notifications")
    .insert({
      business_id: businessId,
      call_id: callId,
      type: "sms",
      recipient: "+15555550100",
      sent_time: null,
      failure_reason: null,
    })
    .select("notification_id")
    .single();
  if (notificationError || !notification) {
    throw new Error(
      `seed notification for business ${label} failed: ${notificationError?.message}`
    );
  }

  const callerPhone = label === "A" ? "+15555551111" : "+15555552222";
  const { error: callerError } = await adminClient.from("callers").insert({
    business_id: businessId,
    phone: callerPhone,
    name: null,
    email: null,
    preferred_contact_time: null,
    existing_or_new: null,
  });
  if (callerError) {
    throw new Error(`seed caller for business ${label} failed: ${callerError.message}`);
  }

  const userEmail = `rls-verify-${label.toLowerCase()}-${suffix}@example.com`;
  const userPassword = `${randomUUID()}Aa1!`;
  const { data: userData, error: userError } = await adminClient.auth.admin.createUser({
    email: userEmail,
    password: userPassword,
    email_confirm: true,
  });
  if (userError || !userData.user) {
    throw new Error(`create auth user for business ${label} failed: ${userError?.message}`);
  }

  const { error: memberError } = await adminClient
    .from("business_members")
    .insert({ user_id: userData.user.id, business_id: businessId });
  if (memberError) {
    throw new Error(`seed business_members for business ${label} failed: ${memberError.message}`);
  }

  return {
    label,
    businessId,
    callId,
    leadId: lead.lead_id,
    notificationId: notification.notification_id,
    callerPhone,
    userEmail,
    userPassword,
    userId: userData.user.id,
  };
}

async function cleanupBusiness(seeded: SeededBusiness): Promise<void> {
  // service_role bypasses RLS entirely — plain deletes, most-dependent
  // tables first even though the FKs would cascade some of this anyway
  // (notifications/leads -> calls is ON DELETE CASCADE; business_members
  // -> businesses is ON DELETE CASCADE), so deleting the business alone
  // would suffice, but being explicit here means a partial failure doesn't
  // silently leave orphaned rows in other tables.
  //
  // Every deletion below is attempted regardless of earlier ones failing
  // (best-effort cleanup — one failed delete shouldn't stop the rest from
  // being attempted), but every error is collected and thrown at the end.
  // Silently discarding these (the previous behavior) meant a real
  // deletion failure against a real project would still print "Cleanup
  // complete" — indistinguishable from an actually-clean run.
  const failures: string[] = [];

  const { error: notificationError } = await adminClient
    .from("notifications")
    .delete()
    .eq("notification_id", seeded.notificationId);
  if (notificationError) failures.push(`notifications: ${notificationError.message}`);

  const { error: leadError } = await adminClient
    .from("leads")
    .delete()
    .eq("lead_id", seeded.leadId);
  if (leadError) failures.push(`leads: ${leadError.message}`);

  const { error: callerError } = await adminClient
    .from("callers")
    .delete()
    .eq("business_id", seeded.businessId)
    .eq("phone", seeded.callerPhone);
  if (callerError) failures.push(`callers: ${callerError.message}`);

  const { error: callError } = await adminClient
    .from("calls")
    .delete()
    .eq("call_id", seeded.callId);
  if (callError) failures.push(`calls: ${callError.message}`);

  const { error: memberError } = await adminClient
    .from("business_members")
    .delete()
    .eq("user_id", seeded.userId)
    .eq("business_id", seeded.businessId);
  if (memberError) failures.push(`business_members: ${memberError.message}`);

  const { error: businessError } = await adminClient
    .from("businesses")
    .delete()
    .eq("business_id", seeded.businessId);
  if (businessError) failures.push(`businesses: ${businessError.message}`);

  const { error: userError } = await adminClient.auth.admin.deleteUser(seeded.userId);
  if (userError) failures.push(`auth user ${seeded.userId}: ${userError.message}`);

  if (failures.length > 0) {
    throw new Error(
      `cleanup for business ${seeded.label} (${seeded.businessId}) left ${failures.length} row(s)/resource(s) behind: ${failures.join("; ")}`
    );
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  // Declared outside the try so the finally block can clean up whatever
  // was actually created even if seeding itself fails partway through
  // (e.g. business A seeds fine but business B's insert fails) — seeding
  // used to run before the try/finally entirely, which meant a failure
  // there left business A's rows and auth user permanently orphaned in a
  // real project with no cleanup attempt at all.
  let businessA: SeededBusiness | undefined;
  let businessB: SeededBusiness | undefined;

  try {
    console.log(
      "Seeding two test businesses (A, B) with one row in every client-scoped table each..."
    );
    businessA = await seedBusiness("A");
    businessB = await seedBusiness("B");
    // Local consts, narrowed to SeededBusiness (not | undefined), for
    // every read below. TypeScript can't carry the outer `let` variables'
    // narrowing into the closures further down (writeAttempts' `run`
    // functions, the `.every` callback) since it can't prove they run
    // before some later reassignment — these consts sidestep that.
    const seededA = businessA;
    const seededB = businessB;
    console.log(
      `Seeded business A (${seededA.businessId}) and business B (${seededB.businessId}).\n`
    );

    // -----------------------------------------------------------------
    // Step 3/4: sign in as user A via the real client-side codepath, then
    // for every client-scoped table run an unfiltered select * and assert
    // only business A's row(s) come back.
    // -----------------------------------------------------------------
    const clientA = newAnonClient();
    const { error: signInAError } = await clientA.auth.signInWithPassword({
      email: seededA.userEmail,
      password: seededA.userPassword,
    });
    record(
      "step 3",
      "sign in as user A via signInWithPassword",
      !signInAError,
      signInAError?.message
    );

    for (const table of ["businesses", "business_members", ...CLIENT_SCOPED_TABLES] as const) {
      const { data, error } = await clientA.from(table).select("*");
      const ids = (data ?? []).map((r) => (r as { business_id: string }).business_id);
      const onlyBusinessA =
        !error && ids.length > 0 && ids.every((id) => id === seededA.businessId);
      record(
        "step 4",
        `user A's unfiltered select on "${table}" returns only business A's row(s)`,
        onlyBusinessA,
        error
          ? error.message
          : `${ids.length} row(s), business_ids: ${JSON.stringify([...new Set(ids)])}`
      );
    }

    // -----------------------------------------------------------------
    // Step 5: explicitly probe cross-tenant access by exact known id —
    // assert an empty array, not an error.
    // -----------------------------------------------------------------
    const crossTenantProbes: {
      table: (typeof CLIENT_SCOPED_TABLES)[number];
      column: string;
      value: string;
    }[] = [
      { table: "calls", column: "call_id", value: seededB.callId },
      { table: "leads", column: "lead_id", value: seededB.leadId },
      { table: "notifications", column: "notification_id", value: seededB.notificationId },
    ];
    for (const probe of crossTenantProbes) {
      const { data, error } = await clientA
        .from(probe.table)
        .select("*")
        .eq(probe.column, probe.value);
      const passed = !error && Array.isArray(data) && data.length === 0;
      record(
        "step 5",
        `user A querying business B's known "${probe.table}" row by id returns empty array, not an error`,
        passed,
        error ? `unexpected error: ${error.message}` : `${data?.length ?? "?"} row(s) returned`
      );
    }
    {
      const { data, error } = await clientA
        .from("callers")
        .select("*")
        .eq("business_id", seededB.businessId)
        .eq("phone", seededB.callerPhone);
      const passed = !error && Array.isArray(data) && data.length === 0;
      record(
        "step 5",
        `user A querying business B's known "callers" row by id returns empty array, not an error`,
        passed,
        error ? `unexpected error: ${error.message}` : `${data?.length ?? "?"} row(s) returned`
      );
    }

    // -----------------------------------------------------------------
    // Step 6: attempt writes as an authenticated user against every table
    // and assert every one is rejected.
    // -----------------------------------------------------------------
    const writeAttempts: {
      table: keyof Database["public"]["Tables"];
      op: string;
      run: () => Promise<{ error: unknown }>;
    }[] = [
      {
        table: "businesses",
        op: "insert",
        run: async () => {
          const { error } = await clientA.from("businesses").insert({
            name: "should not insert",
            greeting: "should not insert",
            notification_recipient_phone: "+15555550100",
            notification_recipient_email: "nope@example.com",
          });
          return { error };
        },
      },
      {
        table: "businesses",
        op: "update",
        run: async () => {
          const { error } = await clientA
            .from("businesses")
            .update({ name: "hijacked" })
            .eq("business_id", seededA.businessId);
          return { error };
        },
      },
      {
        table: "businesses",
        op: "delete",
        run: async () => {
          const { error } = await clientA
            .from("businesses")
            .delete()
            .eq("business_id", seededB.businessId);
          return { error };
        },
      },
      {
        table: "business_members",
        op: "insert",
        run: async () => {
          const { error } = await clientA
            .from("business_members")
            .insert({ user_id: seededA.userId, business_id: seededB.businessId });
          return { error };
        },
      },
      {
        table: "calls",
        op: "insert",
        run: async () => {
          const { error } = await clientA.from("calls").insert({
            business_id: seededA.businessId,
            elevenlabs_conversation_id: `should-not-insert-${randomUUID()}`,
            elevenlabs_call_sid: null,
            start_time: new Date().toISOString(),
            end_time: null,
            duration_seconds: null,
            caller_phone: null,
            called_phone: "+15555550100",
            caller_category: "buyer",
            confidence: null,
            recording_url: null,
            transcript: null,
            summary: null,
          });
          return { error };
        },
      },
      {
        table: "calls",
        op: "update",
        run: async () => {
          const { error } = await clientA
            .from("calls")
            .update({ summary: "hijacked" })
            .eq("call_id", seededA.callId);
          return { error };
        },
      },
      {
        table: "calls",
        op: "delete",
        run: async () => {
          const { error } = await clientA.from("calls").delete().eq("call_id", seededB.callId);
          return { error };
        },
      },
      {
        table: "leads",
        op: "update",
        run: async () => {
          const { error } = await clientA
            .from("leads")
            .update({ budget: "hijacked" })
            .eq("lead_id", seededA.leadId);
          return { error };
        },
      },
      {
        table: "notifications",
        op: "update",
        run: async () => {
          const { error } = await clientA
            .from("notifications")
            .update({ delivery_status: "sent" })
            .eq("notification_id", seededA.notificationId);
          return { error };
        },
      },
      {
        table: "callers",
        op: "update",
        run: async () => {
          const { error } = await clientA
            .from("callers")
            .update({ name: "hijacked" })
            .eq("business_id", seededA.businessId)
            .eq("phone", seededA.callerPhone);
          return { error };
        },
      },
    ];
    for (const attempt of writeAttempts) {
      const { error } = await attempt.run();
      record(
        "step 6",
        `authenticated ${attempt.op} on "${String(attempt.table)}" is rejected`,
        Boolean(error),
        error
          ? String((error as { message?: string }).message ?? error)
          : "no error — write was NOT rejected"
      );
    }

    // -----------------------------------------------------------------
    // Extra: webhook_events is deliberately not exposed to authenticated
    // at all (see the migration's comment) — confirm that holds too.
    // -----------------------------------------------------------------
    {
      const { error } = await clientA.from("webhook_events").select("*");
      record(
        "extra",
        `authenticated select on "webhook_events" is rejected (deliberately not exposed)`,
        Boolean(error),
        error ? error.message : "no error — table was reachable"
      );
    }

    // -----------------------------------------------------------------
    // Step 7: repeat the read tests fully logged out (anon key, no
    // session) — assert zero rows everywhere, including businesses. This
    // is a real assertion, not cleanup, so it belongs in the try block —
    // it previously lived in `finally`, which meant it silently ran even
    // after an earlier step threw, muddying what "cleanup" vs
    // "verification" actually means in this script.
    // -----------------------------------------------------------------
    const loggedOutClient = newAnonClient();
    for (const table of ["businesses", "business_members", ...CLIENT_SCOPED_TABLES] as const) {
      const { data, error } = await loggedOutClient.from(table).select("*");
      const passed = !error ? Array.isArray(data) && data.length === 0 : true; // permission-denied error also counts as zero access
      record(
        "step 7",
        `logged-out (anon) select on "${table}" returns zero rows`,
        passed,
        error ? `rejected outright: ${error.message}` : `${data?.length ?? "?"} row(s) returned`
      );
    }
  } finally {
    // -----------------------------------------------------------------
    // Cleanup — runs whether the try block passed, failed an assertion,
    // or threw. Only cleans up whichever of businessA/businessB actually
    // got seeded. Each cleanup's outcome is recorded as a real PASS/FAIL
    // result (not just logged), and a failure here does NOT abort before
    // attempting the other business's cleanup — best-effort, both
    // attempted, both outcomes surfaced.
    // -----------------------------------------------------------------
    console.log("\nCleaning up seeded test data and auth users...");
    if (businessA) {
      try {
        await cleanupBusiness(businessA);
        record("cleanup", "business A cleanup left no residual test data", true);
      } catch (err) {
        record(
          "cleanup",
          "business A cleanup left no residual test data",
          false,
          err instanceof Error ? err.message : String(err)
        );
      }
    }
    if (businessB) {
      try {
        await cleanupBusiness(businessB);
        record("cleanup", "business B cleanup left no residual test data", true);
      } catch (err) {
        record(
          "cleanup",
          "business B cleanup left no residual test data",
          false,
          err instanceof Error ? err.message : String(err)
        );
      }
    }
  }
}

main()
  .then(() => {
    const failed = results.filter((r) => !r.pass);
    console.log("\n" + "=".repeat(72));
    console.log(
      `RLS VERIFICATION SUMMARY: ${results.length - failed.length}/${results.length} passed`
    );
    if (failed.length > 0) {
      console.log(`\n${failed.length} FAILURE(S):`);
      for (const f of failed) {
        console.log(`  [FAIL] ${f.step}: ${f.description}${f.detail ? ` — ${f.detail}` : ""}`);
      }
    }
    console.log("=".repeat(72));
    process.exitCode = failed.length > 0 ? 1 : 0;
  })
  .catch((err) => {
    console.error("\nRLS verification script crashed before completing:", err);
    process.exitCode = 1;
  });
