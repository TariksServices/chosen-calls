/**
 * Phase 14 dashboard data-isolation verification — runs the EXACT query
 * functions the dashboard ships (dashboard/lib/queries.ts) as two real
 * authenticated users against the live database, and asserts that no
 * identity can ever see the other business's rows — by count AND by
 * sentinel value — for every query in the dashboard's surface, plus an
 * adversarial layer the dashboard itself would never run.
 *
 * Test-what-ships: this script imports DASHBOARD_QUERIES and iterates
 * it; a query added to the module is covered automatically, and a
 * completeness check fails if the module's surface changes without this
 * script's expectations being updated. A separate source scan fails if
 * any dashboard page bypasses the module with an inline .from().
 *
 * Reuses the seeding/cleanup machinery from verify-rls.ts (two
 * businesses, two auth users, cleanup stack that survives partial
 * failure). While seeded, the businesses table transiently holds 3 rows,
 * which trips the backend's exactly-one-row consistency gate (503s on
 * the web tier, one failed cron tick) — accepted, announced in the
 * output with precise timestamps.
 *
 * Requires SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY.
 * Usage: npm run verify:dashboard-isolation
 */

import "dotenv/config";
import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { supabase as adminClient } from "../src/lib/supabase";
import { newAnonClient, seedBusiness, type CleanupAction, type SeededBusiness } from "./verify-rls";
import {
  DASHBOARD_QUERIES,
  getCallDetail,
  getCallerForCall,
  getLeadForCall,
  getMyBusiness,
  getNotificationsForCall,
  listCalls,
  listSeenCallIds,
  markCallSeen,
  type DashboardClient,
} from "../dashboard/lib/queries";

type Result = { step: string; description: string; pass: boolean; detail?: string };
const results: Result[] = [];

function record(step: string, description: string, pass: boolean, detail?: string): void {
  results.push({ step, description, pass, detail });
  const tag = pass ? "PASS" : "FAIL";
  const line = `[${tag}] ${step}: ${description}`;
  console.log(detail ? `${line} — ${detail}` : line);
}

// Sentinel values planted in every content-bearing field so a leak is
// caught by VALUE anywhere in a response, not just by row count.
type Sentinels = {
  transcript: string;
  summary: string;
  callerName: string;
};

type SeededTenant = SeededBusiness & {
  sentinels: Sentinels;
  contentCallId: string;
};

async function plantSentinels(
  seeded: SeededBusiness,
  cleanupStack: CleanupAction[]
): Promise<SeededTenant> {
  const label = seeded.label;
  const sentinels: Sentinels = {
    transcript: `${label}-transcript-sentinel-${randomUUID()}`,
    summary: `${label}-summary-sentinel-${randomUUID()}`,
    callerName: `${label}-caller-name-sentinel-${randomUUID()}`,
  };

  // Enable content storage for the TEST businesses only (flipping ON
  // never triggers the storage-preference purge workflow — that fires on
  // disabling) so a content-bearing call can exist and content isolation
  // is actually exercised, matching a future client that stores
  // transcripts. The businesses_recording_requires_legal_review and
  // recording-fingerprint constraints (20260813101000) demand that any
  // content storage carries legal-review confirmation plus a sha256
  // fingerprint over the 7 policy fields — computed here from the row's
  // ACTUAL values (not assumed defaults) with the two flags flipped, the
  // same digest the DB constraint recomputes on write.
  const { data: policyRows, error: policyError } = await adminClient
    .from("businesses")
    .select(
      "calls_recorded, store_recordings, data_retention_days, identifies_as_automated_assistant, required_automated_disclosure_phrase"
    )
    .eq("business_id", seeded.businessId);
  if (policyError || !policyRows || policyRows.length !== 1) {
    throw new Error(`read policy fields for ${label} failed: ${policyError?.message ?? "row count"}`);
  }
  const p = policyRows[0];
  const fingerprintInput = [
    `calls_recorded=${p.calls_recorded}`,
    `store_recordings=${p.store_recordings}`,
    `store_transcripts=true`,
    `store_summaries=true`,
    `data_retention_days=${p.data_retention_days}`,
    `identifies_as_automated_assistant=${p.identifies_as_automated_assistant}`,
    `required_automated_disclosure_phrase=${p.required_automated_disclosure_phrase}`,
  ].join("|");
  const fingerprint = createHash("sha256").update(fingerprintInput, "utf8").digest("hex");
  const { error: flagError } = await adminClient
    .from("businesses")
    .update({
      store_transcripts: true,
      store_summaries: true,
      recording_legal_review_confirmed: true,
      recording_legal_review_approved_fingerprint: fingerprint,
    })
    .eq("business_id", seeded.businessId);
  if (flagError) {
    throw new Error(`enable content storage for ${label} failed: ${flagError.message}`);
  }

  const { data: call2, error: call2Error } = await adminClient
    .from("calls")
    .insert({
      business_id: seeded.businessId,
      elevenlabs_conversation_id: `dashboard-isolation-${label}-${randomUUID()}`,
      elevenlabs_call_sid: null,
      start_time: seeded.callStartTime,
      end_time: null,
      duration_seconds: null,
      caller_phone: seeded.callerPhone,
      called_phone: seeded.businessPhoneNumber,
      caller_category: "buyer",
      confidence: null,
      recording_url: null,
      transcript: { sentinel: sentinels.transcript },
      summary: sentinels.summary,
    })
    .select("call_id")
    .single();
  if (call2Error || !call2) {
    throw new Error(`seed content call for ${label} failed: ${call2Error?.message}`);
  }
  cleanupStack.push({
    business: label,
    resource: "calls (content sentinel)",
    run: async () => {
      const { error } = await adminClient.from("calls").delete().eq("call_id", call2.call_id);
      return { error: error?.message ?? null };
    },
  });

  // Link the content call to the seeded caller and plant the name
  // sentinel (caller row already has a cleanup action from seeding).
  const { data: callerRows, error: callerReadError } = await adminClient
    .from("callers")
    .select("caller_id")
    .eq("business_id", seeded.businessId)
    .eq("phone", seeded.callerPhone);
  if (callerReadError || !callerRows || callerRows.length !== 1) {
    throw new Error(`locate seeded caller for ${label} failed: ${callerReadError?.message ?? "row count"}`);
  }
  const callerId = callerRows[0].caller_id;
  const { error: nameError } = await adminClient
    .from("callers")
    .update({ name: sentinels.callerName })
    .eq("caller_id", callerId);
  if (nameError) {
    throw new Error(`plant caller-name sentinel for ${label} failed: ${nameError.message}`);
  }
  const { error: linkError } = await adminClient
    .from("calls")
    .update({ caller_id: callerId })
    .eq("call_id", call2.call_id);
  if (linkError) {
    throw new Error(`link content call to caller for ${label} failed: ${linkError.message}`);
  }

  return { ...seeded, sentinels, contentCallId: call2.call_id };
}

async function signedInClient(tenant: SeededTenant): Promise<DashboardClient> {
  const client = newAnonClient();
  const { error } = await client.auth.signInWithPassword({
    email: tenant.userEmail,
    password: tenant.userPassword,
  });
  if (error) {
    throw new Error(`sign-in as user ${tenant.label} failed: ${error.message}`);
  }
  return client as unknown as DashboardClient;
}

function leakCheck(step: string, payload: unknown, foreign: Sentinels, description: string): void {
  const raw = JSON.stringify(payload) ?? "";
  const leaked = [foreign.transcript, foreign.summary, foreign.callerName].filter((s) => raw.includes(s));
  record(step, `${description} — no foreign sentinel anywhere in raw response`, leaked.length === 0, leaked.length > 0 ? `LEAKED: ${leaked.join(", ")}` : undefined);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const EXPECTED_QUERY_SURFACE = [
    "getMyBusiness",
    "listCalls",
    "getCallDetail",
    "getCallerForCall",
    "getLeadForCall",
    "getNotificationsForCall",
    "listSeenCallIds",
    "markCallSeen",
  ].sort();
  const actualSurface = Object.keys(DASHBOARD_QUERIES).sort();
  record(
    "completeness",
    "DASHBOARD_QUERIES surface matches this script's expectations",
    JSON.stringify(actualSurface) === JSON.stringify(EXPECTED_QUERY_SURFACE),
    `module exports: ${actualSurface.join(", ")}`
  );

  // Source scan: no dashboard code outside lib/queries.ts may call
  // .from( — every read must go through the tested module.
  const violations: string[] = [];
  const scanDir = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (entry === "node_modules" || entry === ".next") continue;
      if (statSync(full).isDirectory()) {
        scanDir(full);
      } else if (/\.(ts|tsx|js|jsx)$/.test(entry) && !full.endsWith(join("lib", "queries.ts"))) {
        const source = readFileSync(full, "utf8");
        if (/\.from\(/.test(source)) violations.push(full);
      }
    }
  };
  scanDir(join(__dirname, "..", "dashboard"));
  record(
    "completeness",
    "no dashboard file bypasses lib/queries.ts with an inline .from()",
    violations.length === 0,
    violations.length > 0 ? violations.join(", ") : "clean"
  );

  // -------------------------------------------------------------------
  // Grants-catalog audit (2026-09-03) — the privilege layer itself, not
  // behavior through it. Every probe below tests conduct through
  // PostgREST, where RLS compensates for a bad grant: an unexercisable
  // privilege (TRUNCATE especially, which RLS does not govern at all) is
  // invisible to behavioral tests — exactly how business_members held
  // ALL for anon+authenticated through ten review passes. This reads the
  // actual catalog via the service_role-only SECURITY DEFINER function
  // (20260903110000) and pins it to an exact matrix: ANY drift — a new
  // table picking up Supabase's default over-grant, an anon grant
  // appearing anywhere, a privilege added or lost on an existing table —
  // fails this row. Runs before seeding: needs no test data and must
  // report even when seeding aborts.
  // -------------------------------------------------------------------
  const EXPECTED_CLIENT_GRANTS = [
    "business_members|authenticated|SELECT",
    "businesses|authenticated|SELECT",
    "call_seen_marks|authenticated|INSERT,SELECT",
    "callers|authenticated|SELECT",
    "calls|authenticated|SELECT",
    "leads|authenticated|SELECT",
    "notifications|authenticated|SELECT",
  ];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: grantRows, error: grantError } = await (adminClient as any).rpc(
    "audit_client_role_table_grants"
  );
  const actualGrants = ((grantRows ?? []) as Array<{ table_name: string; grantee: string; privileges: string }>)
    .map((r) => `${r.table_name}|${r.grantee}|${r.privileges}`)
    .sort();
  const unexpected = actualGrants.filter((g) => !EXPECTED_CLIENT_GRANTS.includes(g));
  const missing = EXPECTED_CLIENT_GRANTS.filter((g) => !actualGrants.includes(g));
  record(
    "grants",
    "anon/authenticated table privileges match the pinned matrix exactly",
    grantError === null && unexpected.length === 0 && missing.length === 0,
    grantError !== null
      ? `audit RPC failed: ${grantError.message}`
      : unexpected.length === 0 && missing.length === 0
        ? `${actualGrants.length} grant rows, all expected`
        : `unexpected: [${unexpected.join("; ")}] missing: [${missing.join("; ")}]`
  );

  const cleanupStack: CleanupAction[] = [];
  const gateWindowStart = new Date().toISOString();
  console.log(`\n[note] seeding starts ${gateWindowStart} — businesses table will transiently hold 3 rows; backend gate 503s and up to one failed cron tick are EXPECTED until cleanup finishes.\n`);
  try {
    const tenantA = await plantSentinels(await seedBusiness("A", cleanupStack), cleanupStack);
    const tenantB = await plantSentinels(await seedBusiness("B", cleanupStack), cleanupStack);

    const clientA = await signedInClient(tenantA);
    const clientB = await signedInClient(tenantB);
    const anon = newAnonClient() as unknown as DashboardClient;

    const identities = [
      { name: "userA", client: clientA, own: tenantA, other: tenantB },
      { name: "userB", client: clientB, own: tenantB, other: tenantA },
    ] as const;

    // -----------------------------------------------------------------
    // Matrix rows 1-2: getMyBusiness / listCalls per identity
    // -----------------------------------------------------------------
    for (const id of identities) {
      const biz = await getMyBusiness(id.client);
      record(
        `matrix/${id.name}`,
        "getMyBusiness returns exactly own business",
        biz.error === null && biz.data.length === 1 && biz.data[0].business_id === id.own.businessId,
        biz.error ?? `rows=${biz.data?.length}`
      );
      leakCheck(`matrix/${id.name}`, biz, id.other.sentinels, "getMyBusiness");

      const calls = await listCalls(id.client, {});
      const callIds = (calls.data ?? []).map((c) => c.call_id).sort();
      const expected = [id.own.callId, id.own.contentCallId].sort();
      record(
        `matrix/${id.name}`,
        "listCalls returns exactly own 2 calls",
        calls.error === null && JSON.stringify(callIds) === JSON.stringify(expected),
        calls.error ?? `rows=${callIds.length}`
      );
      leakCheck(`matrix/${id.name}`, calls, id.other.sentinels, "listCalls");
    }

    // -----------------------------------------------------------------
    // Matrix rows 3-7: detail queries — own id and FORGED foreign id
    // -----------------------------------------------------------------
    for (const id of identities) {
      const ownDetail = await getCallDetail(id.client, id.own.contentCallId);
      record(
        `matrix/${id.name}`,
        "getCallDetail(own content call) returns the row with own sentinel content",
        ownDetail.error === null &&
          ownDetail.data.length === 1 &&
          JSON.stringify(ownDetail.data[0].transcript).includes(id.own.sentinels.transcript) &&
          (ownDetail.data[0].summary ?? "").includes(id.own.sentinels.summary),
        ownDetail.error ?? `rows=${ownDetail.data?.length}`
      );

      const foreignDetail = await getCallDetail(id.client, id.other.contentCallId);
      record(
        `matrix/${id.name}`,
        "getCallDetail(FORGED foreign call_id) returns zero rows, no error",
        foreignDetail.error === null && foreignDetail.data.length === 0,
        foreignDetail.error ?? `rows=${foreignDetail.data?.length}`
      );
      leakCheck(`matrix/${id.name}`, foreignDetail, id.other.sentinels, "getCallDetail(foreign)");

      const ownCaller = await getCallerForCall(id.client, id.own.contentCallId);
      record(
        `matrix/${id.name}`,
        "getCallerForCall(own) returns own caller with sentinel name",
        ownCaller.error === null && ownCaller.data.length === 1 && ownCaller.data[0].name === id.own.sentinels.callerName,
        ownCaller.error ?? `rows=${ownCaller.data?.length}`
      );
      const foreignCaller = await getCallerForCall(id.client, id.other.contentCallId);
      record(
        `matrix/${id.name}`,
        "getCallerForCall(FORGED foreign call_id) returns zero rows",
        foreignCaller.error === null && foreignCaller.data.length === 0,
        foreignCaller.error ?? `rows=${foreignCaller.data?.length}`
      );
      leakCheck(`matrix/${id.name}`, foreignCaller, id.other.sentinels, "getCallerForCall(foreign)");

      const ownLead = await getLeadForCall(id.client, id.own.callId);
      record(
        `matrix/${id.name}`,
        "getLeadForCall(own) returns own lead",
        ownLead.error === null && ownLead.data.length === 1 && ownLead.data[0].lead_id === id.own.leadId,
        ownLead.error ?? `rows=${ownLead.data?.length}`
      );
      const foreignLead = await getLeadForCall(id.client, id.other.callId);
      record(
        `matrix/${id.name}`,
        "getLeadForCall(FORGED foreign call_id) returns zero rows",
        foreignLead.error === null && foreignLead.data.length === 0,
        foreignLead.error ?? `rows=${foreignLead.data?.length}`
      );

      const ownNotif = await getNotificationsForCall(id.client, id.own.callId);
      record(
        `matrix/${id.name}`,
        "getNotificationsForCall(own) returns own notification",
        ownNotif.error === null && ownNotif.data.length === 1 && ownNotif.data[0].notification_id === id.own.notificationId,
        ownNotif.error ?? `rows=${ownNotif.data?.length}`
      );
      const foreignNotif = await getNotificationsForCall(id.client, id.other.callId);
      record(
        `matrix/${id.name}`,
        "getNotificationsForCall(FORGED foreign call_id) returns zero rows",
        foreignNotif.error === null && foreignNotif.data.length === 0,
        foreignNotif.error ?? `rows=${foreignNotif.data?.length}`
      );

      // ---------------------------------------------------------------
      // Seen marks (2026-08-27) — the dashboard's ONE write path.
      // ---------------------------------------------------------------
      const ownMark = await markCallSeen(id.client, id.own.callId, id.own.businessId);
      record(`matrix/${id.name}`, "markCallSeen(own call) succeeds", ownMark.error === null, ownMark.error ?? undefined);
      const ownMarkRepeat = await markCallSeen(id.client, id.own.callId, id.own.businessId);
      record(
        `matrix/${id.name}`,
        "markCallSeen(own call) is idempotent on repeat",
        ownMarkRepeat.error === null,
        ownMarkRepeat.error ?? undefined
      );
      const ownSeen = await listSeenCallIds(id.client, [id.own.callId, id.own.contentCallId]);
      record(
        `matrix/${id.name}`,
        "listSeenCallIds returns exactly the marked call",
        ownSeen.error === null && JSON.stringify(ownSeen.data) === JSON.stringify([id.own.callId]),
        ownSeen.error ?? `ids=${JSON.stringify(ownSeen.data)}`
      );

      // Forgery 1: foreign call_id with the user's OWN business_id — the
      // composite FK (call_id, business_id) -> calls must reject it even
      // though the business_id passes the RLS membership check.
      const forgedFkMark = await markCallSeen(id.client, id.other.callId, id.own.businessId);
      record(
        `matrix/${id.name}`,
        "markCallSeen(FORGED foreign call_id, own business_id) is rejected",
        forgedFkMark.error !== null,
        forgedFkMark.error ?? "WRITE SUCCEEDED"
      );
      // Forgery 2: foreign call_id with its true (foreign) business_id —
      // the RLS WITH CHECK membership test must reject it.
      const forgedRlsMark = await markCallSeen(id.client, id.other.callId, id.other.businessId);
      record(
        `matrix/${id.name}`,
        "markCallSeen(foreign call_id, foreign business_id) is rejected by RLS",
        forgedRlsMark.error !== null,
        forgedRlsMark.error ?? "WRITE SUCCEEDED"
      );
      // Cross-tenant read: the other tenant's call ids yield no marks
      // (and, via RLS, could never yield another USER's marks either).
      const foreignSeen = await listSeenCallIds(id.client, [id.other.callId, id.other.contentCallId]);
      record(
        `matrix/${id.name}`,
        "listSeenCallIds(foreign call ids) returns zero rows",
        foreignSeen.error === null && foreignSeen.data.length === 0,
        foreignSeen.error ?? `rows=${foreignSeen.data?.length}`
      );
    }

    // -----------------------------------------------------------------
    // Matrix column 3: every query as ANONYMOUS — zero rows everywhere
    // -----------------------------------------------------------------
    const anonProbes: Array<[string, () => Promise<{ data: unknown[] | null; error: string | null }>]> = [
      ["getMyBusiness", () => getMyBusiness(anon)],
      ["listCalls", () => listCalls(anon, {})],
      ["getCallDetail", () => getCallDetail(anon, tenantA.contentCallId)],
      ["getCallerForCall", () => getCallerForCall(anon, tenantA.contentCallId)],
      ["getLeadForCall", () => getLeadForCall(anon, tenantA.callId)],
      ["getNotificationsForCall", () => getNotificationsForCall(anon, tenantA.callId)],
      ["listSeenCallIds", async () => listSeenCallIds(anon, [tenantA.callId])],
      [
        "markCallSeen",
        async () => {
          // A write, so "zero rows" isn't the bar — refusal is. Map to
          // the probe shape: an error counts as the expected refusal.
          const res = await markCallSeen(anon, tenantA.callId, tenantA.businessId);
          return res.error !== null ? { data: null, error: res.error } : { data: [{ WROTE: true }], error: null };
        },
      ],
    ];
    for (const [name, run] of anonProbes) {
      const result = await run();
      const empty = result.error === null ? (result.data?.length ?? 0) === 0 : true;
      record("matrix/anonymous", `${name} returns zero rows (or refusal) when signed out`, empty, result.error ?? `rows=${result.data?.length}`);
      leakCheck("matrix/anonymous", result, tenantA.sentinels, name);
      leakCheck("matrix/anonymous", result, tenantB.sentinels, name);
    }

    // -----------------------------------------------------------------
    // Adversarial layer (raw client, beyond the dashboard's surface)
    // -----------------------------------------------------------------
    const rawA = clientA as unknown as ReturnType<typeof newAnonClient>;

    const SERVICE_TABLES = [
      "webhook_events",
      "sms_consent_records",
      "operational_state",
      "reconciliation_state",
      "data_purge_audit_log",
      "pending_recording_deletions",
    ];
    for (const table of SERVICE_TABLES) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { error } = await (rawA as any).from(table).select("*").limit(1);
      // Strict (2026-09-03, tightened 2026-09-04): a PERMISSION-DENIED
      // error is required — "readable but currently empty" was the
      // original gap, and "any error" still passed vacuously on the
      // wrong failure reason (a dropped/renamed table errors with
      // "relation does not exist" and would silently stop being tested;
      // the grants matrix can't catch that either, since a vanished
      // table has zero grant rows — same as correct). Same hygiene as
      // the RPC probes below.
      // "for table": the table grant itself must be refused (Postgres
      // words a table denial "permission denied for table <name>").
      // Review pass 17 pasted the RPC probe's "for function" regex here,
      // which a table read can never produce — all six rows failed on a
      // correctly locked database (review pass 18, #6).
      const permissionDenied = error !== null && /permission denied for table/i.test(error.message ?? "");
      record(
        "adversarial",
        `service table ${table} read is permission-denied for authenticated user`,
        permissionDenied,
        error?.message?.slice(0, 80) ?? "READ SUCCEEDED (no error)"
      );
    }

    const writeAttempts: Array<[string, () => Promise<{ error: { message: string } | null }>]> = [
      ["insert calls", async () => (rawA as never as DashboardClient).from("calls").insert({ business_id: tenantA.businessId, elevenlabs_conversation_id: `adv-${randomUUID()}`, start_time: tenantA.callStartTime, called_phone: tenantA.businessPhoneNumber, caller_category: "buyer" })],
      ["update calls", async () => (rawA as never as DashboardClient).from("calls").update({ caller_category: "spam" }).eq("call_id", tenantA.callId)],
      ["delete calls", async () => (rawA as never as DashboardClient).from("calls").delete().eq("call_id", tenantA.callId)],
      ["update businesses", async () => (rawA as never as DashboardClient).from("businesses").update({ name: "hijacked" }).eq("business_id", tenantA.businessId)],
      ["update leads", async () => (rawA as never as DashboardClient).from("leads").update({ urgency: "high" }).eq("lead_id", tenantA.leadId)],
      ["update notifications", async () => (rawA as never as DashboardClient).from("notifications").update({ recipient: "+15550009999" }).eq("notification_id", tenantA.notificationId)],
      // The one table with an authenticated INSERT grant (2026-08-27) —
      // its OTHER verbs and its identity-forgery path must still refuse.
      ["insert call_seen_marks spoofing another user_id", async () => (rawA as never as DashboardClient).from("call_seen_marks").insert({ call_id: tenantA.callId, business_id: tenantA.businessId, user_id: tenantB.userId })],
      ["update call_seen_marks", async () => (rawA as never as DashboardClient).from("call_seen_marks").update({ seen_at: new Date().toISOString() }).eq("call_id", tenantA.callId)],
      ["delete call_seen_marks", async () => (rawA as never as DashboardClient).from("call_seen_marks").delete().eq("call_id", tenantA.callId)],
    ];
    for (const [name, attempt] of writeAttempts) {
      const { error } = await attempt();
      record("adversarial", `${name} as authenticated user is rejected`, error !== null, error?.message ?? "WRITE SUCCEEDED");
    }
    // Confirm the delete/update attempts truly did nothing (they may
    // "succeed" with 0 rows under RLS — verify the rows are intact).
    const { data: intact } = await adminClient
      .from("calls")
      .select("call_id, caller_category")
      .eq("call_id", tenantA.callId);
    record(
      "adversarial",
      "tenant A's call row is intact after write attempts",
      intact !== null && intact.length === 1 && intact[0].caller_category === "buyer"
    );

    // Correctly-shaped arguments, deliberately: an empty-args call fails
    // on signature MATCHING ("could not find the function"), which proves
    // nothing about grants — only a well-formed call forced through to a
    // real "permission denied" demonstrates the EXECUTE revocation works.
    const RPC_PROBES: Array<[string, Record<string, unknown>]> = [
      [
        "record_post_call_result",
        {
          p_business_id: tenantA.businessId,
          p_conversation_id: `adv-rpc-${randomUUID()}`,
          p_call: {},
          p_caller: null,
          p_lead: null,
          p_notifications: [],
        },
      ],
      ["renew_notification_claim", { p_notification_id: tenantA.notificationId, p_claimant: randomUUID() }],
      [
        "claim_pending_notifications",
        { p_claimant: randomUUID(), p_lease_seconds: 60, p_batch_size: 1, p_types: ["sms"] },
      ],
      [
        "record_webhook_event",
        {
          p_business_id: tenantA.businessId,
          p_event_type: "post_call_transcription",
          p_conversation_id: `adv-rpc-${randomUUID()}`,
          p_raw_payload: {},
          p_claimant: randomUUID(),
        },
      ],
      // The grants-audit function (20260903110000) is service_role-only;
      // a careless future EXECUTE grant would hand any signed-in user
      // the full privilege catalog. Zero-arg, so signature matching is
      // trivially satisfied and a rejection can only mean EXECUTE.
      ["audit_client_role_table_grants", {}],
      // Delivery-receipt and operator-alert functions (20260911100000,
      // 20260912110000): service_role-only; the receipt applier shipped
      // with PUBLIC execute inherited (review pass 16, #7) — pinned here.
      ["apply_sms_delivery_receipt", { p_provider_message_id: "SMprobe", p_provider_status: "delivered", p_error_code: null, p_error_message: null }],
      ["claim_pending_operator_alerts", { p_batch: 1, p_lease_seconds: 60 }],
    ];
    // my_mfa_requirement (20260921110000) is the ONE function a signed-in
    // user may call: it must answer for the caller (a single-business
    // tenant: not required, count 1, aal1) and be refused to anon. A
    // future over-grant to anon, or a body that leaks another account's
    // membership, fails here.
    {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data: mine, error: mineError } = await (rawA as any).rpc("my_mfa_requirement");
      const row = Array.isArray(mine) ? mine[0] : mine;
      record(
        "adversarial",
        "RPC my_mfa_requirement answers for the signed-in single-business tenant (not required, count 1)",
        mineError === null && row?.required === false && row?.business_count === 1 && row?.aal === "aal1",
        mineError?.message?.slice(0, 80) ?? JSON.stringify(row)
      );
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { error: anonError } = await (anon as any).rpc("my_mfa_requirement");
      record(
        "adversarial",
        "RPC my_mfa_requirement is permission-denied for anon",
        anonError !== null && /permission denied for function/i.test(anonError.message ?? ""),
        anonError?.message?.slice(0, 80) ?? "CALL SUCCEEDED"
      );
    }
    for (const [rpc, args] of RPC_PROBES) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { error } = await (rawA as any).rpc(rpc, args);
      // "for function": EXECUTE itself must be refused at the boundary.
      // A body-level "permission denied for table ..." means the grant
      // regressed and only the table lockdown saved it (review pass 17).
      const permissionDenied = error !== null && /permission denied for function/i.test(error.message ?? "");
      record(
        "adversarial",
        `RPC ${rpc} (well-formed args) permission-denied for authenticated user`,
        permissionDenied,
        error?.message?.slice(0, 80) ?? "CALL SUCCEEDED"
      );
    }

    // business_id spoof: explicit foreign filter must return nothing.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: spoof, error: spoofError } = await (rawA as any)
      .from("calls")
      .select("call_id")
      .eq("business_id", tenantB.businessId);
    record(
      "adversarial",
      "explicit .eq(business_id, B) filter as user A returns zero rows",
      spoofError === null && (spoof ?? []).length === 0,
      spoofError?.message ?? `rows=${spoof?.length}`
    );
  } finally {
    console.log("\nCleaning up seeded test data and auth users...");
    cleanupStack.reverse();
    for (const action of cleanupStack) {
      const { error } = await action.run();
      record("cleanup", `business ${action.business} ${action.resource} cleanup succeeded`, !error, error ?? undefined);
    }
    console.log(`[note] gate-blip window: ${gateWindowStart} -> ${new Date().toISOString()}`);
  }
}

main()
  .then(() => {
    const failed = results.filter((r) => !r.pass);
    console.log("\n" + "=".repeat(72));
    console.log(`DASHBOARD ISOLATION SUMMARY: ${results.length - failed.length}/${results.length} passed`);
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
    console.error("\nDashboard isolation script crashed before completing:", err);
    process.exitCode = 1;
  });
