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

export function newAnonClient(): SupabaseClient<Database> {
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

export interface SeededBusiness {
  label: "A" | "B";
  businessId: string;
  businessPhoneNumber: string;
  // DB-clock-derived timestamp safely inside the business's phone-number
  // assignment window — see the comment where it's computed.
  callStartTime: string;
  callId: string;
  leadId: string;
  notificationId: string;
  callerPhone: string;
  userEmail: string;
  userPassword: string;
  userId: string;
}

// A stack of undo actions, pushed one at a time as seedBusiness() creates
// each resource — not a fixed SeededBusiness object handed to a cleanup
// function afterward. This is what lets cleanup recover from a PARTIAL
// seeding failure: if (say) the 4th of 7 inserts throws, the first 3
// actions are already sitting in this array for the caller's `finally` to
// drain, even though seedBusiness() itself never returned. Draining in
// REVERSE of push order is not just "undo the most recent thing first" —
// it's what keeps every delete FK-legal without any table-specific
// ordering logic: `calls`/`callers`/`leads`/`notifications` all have a
// plain (non-cascading) business_id -> businesses FK, so `businesses`
// itself must be deleted last, and pushing it FIRST (so it drains LAST)
// guarantees that automatically, for both a full and a partial stack.
export type CleanupAction = {
  business: "A" | "B";
  resource: string;
  run: () => Promise<{ error: string | null }>;
};

const CLIENT_SCOPED_TABLES = ["calls", "leads", "notifications", "callers"] as const;

export async function seedBusiness(
  label: "A" | "B",
  cleanupStack: CleanupAction[]
): Promise<SeededBusiness> {
  const suffix = randomUUID();
  // Run-unique, label-distinct — derived from suffix (not a fixed
  // literal) so a stale leftover row from a previous failed/interrupted
  // run can never collide with this run's UNIQUE businesses.phone_number,
  // the same way suffix already guarantees uniqueness for
  // elevenlabs_conversation_id and the auth user's email below. Must
  // match calls.called_phone exactly (see the insert below) — the
  // calls_called_phone_check trigger (20260805140000) rejects a calls row
  // whose called_phone doesn't match its own business's phone_number.
  const businessPhoneNumber = `+1555${suffix
    .replace(/[^0-9]/g, "")
    .padEnd(7, "0")
    .slice(0, 7)}`;

  const { data: business, error: businessError } = await adminClient
    .from("businesses")
    .insert({
      name: `RLS Verify Business ${label} (${suffix})`,
      // Must contain the default required_automated_disclosure_phrase
      // ("automated assistant") — identifies_as_automated_assistant has
      // no explicit value here, so it takes the column's own default,
      // which is `true`. businesses_disclosure_phrase_in_greeting
      // (20260805120000) rejects any insert where a true
      // identifies_as_automated_assistant's greeting doesn't contain the
      // phrase, seed data included.
      greeting: `Thanks for calling test business ${label}, this is an automated assistant.`,
      phone_number: businessPhoneNumber,
      notification_recipient_phone: "+15555550100",
      notification_recipient_email: `rls-verify-${label.toLowerCase()}@example.com`,
    })
    .select("business_id, created_at")
    .single();
  if (businessError || !business) {
    throw new Error(`seed business ${label} failed: ${businessError?.message}`);
  }
  const businessId = business.business_id;
  // calls.start_time must fall inside the phone-number assignment window
  // (calls_called_phone_check), whose valid_from is the DATABASE's clock
  // at the insert above — a local `new Date()` can precede it whenever
  // this machine's clock lags the database's, failing the seed
  // nondeterministically (observed live: business A passed, B rejected).
  // Derived from the row's own created_at (same transaction as the
  // history row's valid_from) plus a second, so it is always inside the
  // window regardless of local clock skew.
  const callStartTime = new Date(Date.parse(business.created_at) + 1000).toISOString();
  cleanupStack.push({
    business: label,
    resource: "businesses",
    run: async () => {
      const { error } = await adminClient.from("businesses").delete().eq("business_id", businessId);
      return { error: error?.message ?? null };
    },
  });

  const { data: call, error: callError } = await adminClient
    .from("calls")
    .insert({
      business_id: businessId,
      elevenlabs_conversation_id: `rls-verify-${label}-${suffix}`,
      elevenlabs_call_sid: null,
      start_time: callStartTime,
      end_time: null,
      duration_seconds: null,
      caller_phone: null,
      called_phone: businessPhoneNumber,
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
  cleanupStack.push({
    business: label,
    resource: "calls",
    run: async () => {
      const { error } = await adminClient.from("calls").delete().eq("call_id", callId);
      return { error: error?.message ?? null };
    },
  });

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
  cleanupStack.push({
    business: label,
    resource: "leads",
    run: async () => {
      const { error } = await adminClient.from("leads").delete().eq("lead_id", lead.lead_id);
      return { error: error?.message ?? null };
    },
  });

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
  cleanupStack.push({
    business: label,
    resource: "notifications",
    run: async () => {
      const { error } = await adminClient
        .from("notifications")
        .delete()
        .eq("notification_id", notification.notification_id);
      return { error: error?.message ?? null };
    },
  });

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
  cleanupStack.push({
    business: label,
    resource: "callers",
    run: async () => {
      const { error } = await adminClient
        .from("callers")
        .delete()
        .eq("business_id", businessId)
        .eq("phone", callerPhone);
      return { error: error?.message ?? null };
    },
  });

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
  const userId = userData.user.id;
  cleanupStack.push({
    business: label,
    resource: "auth user",
    run: async () => {
      const { error } = await adminClient.auth.admin.deleteUser(userId);
      return { error: error?.message ?? null };
    },
  });

  const { error: memberError } = await adminClient
    .from("business_members")
    .insert({ user_id: userId, business_id: businessId });
  if (memberError) {
    throw new Error(`seed business_members for business ${label} failed: ${memberError.message}`);
  }
  cleanupStack.push({
    business: label,
    resource: "business_members",
    run: async () => {
      const { error } = await adminClient
        .from("business_members")
        .delete()
        .eq("user_id", userId)
        .eq("business_id", businessId);
      return { error: error?.message ?? null };
    },
  });

  return {
    label,
    businessId,
    businessPhoneNumber,
    callStartTime,
    callId,
    leadId: lead.lead_id,
    notificationId: notification.notification_id,
    callerPhone,
    userEmail,
    userPassword,
    userId,
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  // Shared across both seedBusiness() calls — populated incrementally as
  // each resource is created (see seedBusiness()'s own comment), not
  // assembled from a finished SeededBusiness afterward. This is what lets
  // the finally block below clean up whatever was actually created even if
  // seeding fails partway through a single business (e.g. business A's
  // 4th of 7 inserts throws) — the previous version only handled a failure
  // BETWEEN the two seedBusiness() calls, not WITHIN one.
  const cleanupStack: CleanupAction[] = [];

  try {
    console.log(
      "Seeding two test businesses (A, B) with one row in every client-scoped table each..."
    );
    const seededA = await seedBusiness("A", cleanupStack);
    const seededB = await seedBusiness("B", cleanupStack);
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
    //
    // Every payload below must be valid under EVERY non-RLS constraint
    // (CHECK constraints, the storage-preference/called-phone/notification-
    // recipient triggers) — not just plausible-looking. If a payload would
    // fail for a reason unrelated to RLS, the assertion below ("this write
    // was rejected") would still report PASS even if the RLS policy/grant
    // that's supposed to be doing the rejecting were accidentally broken —
    // silently proving nothing about the thing this step actually exists
    // to test. Each attempt's own comment below states which constraint(s)
    // it was specifically written to satisfy.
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
          // Every field here must be valid under every non-RLS constraint
          // (businesses_disclosure_phrase_in_greeting in particular — see
          // the comment on the writeAttempts array declaration above) so
          // an error here can ONLY mean "RLS/grant blocked this," never
          // "this would have failed anyway even with a broken policy."
          const { error } = await clientA.from("businesses").insert({
            name: "should not insert",
            greeting: "should not insert — this is an automated assistant.",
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
          // called_phone must equal seededA's actual business phone number
          // — calls_called_phone_check rejects any mismatch regardless of
          // who's writing, which would make this "fail" for the wrong
          // reason if it used an arbitrary literal instead.
          const { error } = await clientA.from("calls").insert({
            business_id: seededA.businessId,
            elevenlabs_conversation_id: `should-not-insert-${randomUUID()}`,
            elevenlabs_call_sid: null,
            // seededA's DB-derived timestamp, not the local clock — a
            // skewed local clock would make this fail at the
            // assignment-window trigger instead of at RLS, the "wrong
            // reason" the called_phone comment above already guards
            // against.
            start_time: seededA.callStartTime,
            end_time: null,
            duration_seconds: null,
            caller_phone: null,
            called_phone: seededA.businessPhoneNumber,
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
          // review_status, not summary: seededA's business has
          // store_summaries=false (the test seed data's default), and
          // calls_storage_preference_check rejects setting summary to a
          // non-null value for such a business — that would make this
          // "fail" for a reason unrelated to RLS. review_status has no
          // cross-table/storage-preference constraint at all.
          const { error } = await clientA
            .from("calls")
            .update({ review_status: "flagged" })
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
          // sent_time must be set alongside delivery_status: "sent" —
          // notifications_sent_requires_sent_time rejects "sent" with no
          // sent_time regardless of who's writing, which would make this
          // "fail" for a reason unrelated to RLS.
          const { error } = await clientA
            .from("notifications")
            .update({ delivery_status: "sent", sent_time: new Date().toISOString() })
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
    // Extra: webhook_events, business_phone_number_history,
    // data_purge_audit_log, and pending_recording_deletions are all
    // deliberately not exposed to authenticated at all (see each
    // migration's comment) — confirm that holds for all four.
    // -----------------------------------------------------------------
    for (const table of [
      "webhook_events",
      "business_phone_number_history",
      "data_purge_audit_log",
      "pending_recording_deletions",
    ] as const) {
      const { error } = await clientA.from(table).select("*");
      record(
        "extra",
        `authenticated select on "${table}" is rejected (deliberately not exposed)`,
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
    // or threw partway through seeding either business. Drains
    // cleanupStack in REVERSE of push order (see its declaration comment
    // for why that's FK-safe with no table-specific ordering logic), so
    // whatever got created — even a partial single business — has a
    // matching delete attempted. Every action runs regardless of an
    // earlier one failing (best-effort — one failed delete shouldn't stop
    // the rest), and every outcome is its own PASS/FAIL result, not
    // folded into a single per-business pass/fail the way a failed delete
    // could previously hide behind six successful ones.
    // -----------------------------------------------------------------
    console.log("\nCleaning up seeded test data and auth users...");
    cleanupStack.reverse();
    for (const action of cleanupStack) {
      const { error } = await action.run();
      record(
        "cleanup",
        `business ${action.business} ${action.resource} cleanup succeeded`,
        !error,
        error ?? undefined
      );
    }
  }
}

// Run only when executed directly (`npm run verify:rls`) — the seeding
// machinery above is also imported by verify-dashboard-isolation.ts,
// which must not trigger this whole suite as an import side effect.
if (require.main !== module) {
  // imported as a library — do nothing
} else {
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
}
