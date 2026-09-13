/**
 * Dashboard data access — THE single place the client dashboard reads
 * data from Supabase.
 *
 * Contract (Phase 14):
 *   - Every page goes through these functions; no inline .from() in page
 *     code (enforced by scripts/verify-dashboard-isolation.ts, which
 *     greps for violations, and by review).
 *   - Callers pass a Supabase client built with the ANON key and the
 *     signed-in user's session. Tenant isolation comes from the Phase
 *     6.5 RLS policies (20260805110000_auth_rls_policies.sql) — these
 *     functions add NO business_id filtering of their own, deliberately:
 *     if RLS is wrong, the isolation test must fail loudly rather than
 *     be masked by frontend filtering.
 *   - scripts/verify-dashboard-isolation.ts imports THESE functions and
 *     runs the full identity x query matrix against the live database —
 *     the test exercises exactly what ships. Add a query here and the
 *     matrix picks it up via DASHBOARD_QUERIES below; a query that
 *     bypasses this module fails the grep check.
 *   - Almost read-only: the ONE write is markCallSeen (2026-08-27) —
 *     an append-only, per-user UI-state insert into call_seen_marks,
 *     the only table where authenticated holds any write grant at all
 *     (INSERT only; user_id forced to auth.uid() by RLS WITH CHECK; the
 *     composite FK makes a forged foreign call_id fail even with a
 *     lying business_id). Every OTHER table remains SELECT-only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

// Loosely-typed client on purpose: the dashboard is a separate app from
// the backend and must not import the backend's Database type (which
// carries service-role-only tables and RPC argument shapes). Row shapes
// are declared here, narrowed to exactly what the dashboard renders.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type DashboardClient = SupabaseClient<any, "public", any>;

export type BusinessSummary = {
  business_id: string;
  name: string;
  phone_number: string | null;
  // IANA timezone the business operates in — the dashboard renders all
  // call times in this zone, never raw UTC.
  time_zone: string | null;
  // leads columns the call-detail page hides for THIS business when the
  // value is NULL — question paths that deliberately never ask them
  // (20260907100000). A field with a value always shows.
  dashboard_hidden_lead_fields: string[] | null;
  // Storage preferences (2026-09-08): when false, the call-detail page
  // hides the Transcript/Summary sections entirely for empty calls —
  // a permanently "not stored" row reads as breakage. A call that HAS
  // a stored value (recorded before a setting changed) still shows it.
  store_transcripts: boolean | null;
  store_summaries: boolean | null;
};

export type CallListItem = {
  call_id: string;
  // Included so a user who belongs to SEVERAL businesses (the operator
  // account) gets each call rendered under its own business's name and
  // timezone (2026-09-08) — RLS returns every membership's calls in one
  // list, and without this column the page can only guess.
  business_id: string;
  start_time: string;
  caller_phone: string | null;
  // The caller asked not to be contacted: the number is hidden and a
  // marker shown instead (review pass 17, #7).
  callback_permission_withdrawn: boolean;
  caller_category: string;
  call_outcome: string;
  duration_seconds: number | null;
  // Nested lead urgency (RLS applies to the embedded leads read the
  // same as to a direct one). At most one lead exists per call (unique
  // on call_id), but PostgREST types embeds as arrays. Optional because
  // getCallDetail reuses this shape without fetching the embed.
  leads?: { urgency: string | null }[] | null;
};

export type CallDetail = CallListItem & {
  // Included so the detail page can record a seen mark against the
  // call's OWN business (a user may belong to several businesses).
  business_id: string;
  end_time: string | null;
  duration_seconds: number | null;
  called_phone: string;
  confidence: number | null;
  review_status: string;
  transcript: unknown | null;
  summary: string | null;
  caller_id: string | null;
};

export type CallerInfo = {
  caller_id: string;
  name: string | null;
  phone: string | null;
  email: string | null;
  preferred_contact_time: string | null;
  existing_or_new: string | null;
  last_contact_at: string | null;
};

export type LeadInfo = {
  lead_id: string;
  lead_type: string;
  areas_of_interest: string | null;
  budget: string | null;
  timeline: string | null;
  preapproval_status: string | null;
  property_address: string | null;
  listing_status: string | null;
  urgency: string | null;
  callback_reason: string | null;
  follow_up_action: string | null;
  property_requirements: string | null;
  notes: string | null;
  // Consultation the AI booked during the call via the calendar tool
  // (2026-09-04) — from Cal.com's own response, not model output. Null =
  // no confirmed booking on this call.
  booked_consultation_at: string | null;
  booking_uid: string | null;
  // Answer state for NULL columns only: {"timeline": "declined" | "not_asked"}.
  // Answered columns carry their value and are omitted from this map.
  field_provenance: Record<string, string> | null;
};

export type NotificationInfo = {
  notification_id: string;
  type: string;
  delivery_status: string;
  sent_time: string | null;
  failure_reason: string | null;
};

export type QueryResult<T> = { data: T; error: null } | { data: null; error: string };

function wrap<T>(data: T | null, error: { message: string } | null): QueryResult<T> {
  if (error) return { data: null, error: error.message };
  return { data: data as T, error: null };
}

// The signed-in member's business (RLS: members see only their own).
// Returns an array — a user with no membership sees [], which the UI
// renders as "no business linked to this account", never an error page.
export async function getMyBusiness(client: DashboardClient): Promise<QueryResult<BusinessSummary[]>> {
  const { data, error } = await client
    .from("businesses")
    .select("business_id, name, phone_number, time_zone, dashboard_hidden_lead_fields, store_transcripts, store_summaries")
    .order("name");
  return wrap(data as BusinessSummary[] | null, error);
}

// Calls list page: newest first, paged.
export async function listCalls(
  client: DashboardClient,
  opts: { limit?: number; offset?: number } = {}
): Promise<QueryResult<CallListItem[]>> {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const offset = Math.max(opts.offset ?? 0, 0);
  const { data, error } = await client
    .from("calls")
    .select("call_id, business_id, start_time, caller_phone, callback_permission_withdrawn, caller_category, call_outcome, duration_seconds, leads(urgency)")
    .order("start_time", { ascending: false })
    .range(offset, offset + limit - 1);
  return wrap(data as CallListItem[] | null, error);
}

// Call detail page: full call row. Returns [] when the call doesn't
// exist OR belongs to another business — RLS makes those two cases
// indistinguishable on purpose (no existence leak).
export async function getCallDetail(client: DashboardClient, callId: string): Promise<QueryResult<CallDetail[]>> {
  const { data, error } = await client
    .from("calls")
    .select(
      "call_id, business_id, start_time, end_time, duration_seconds, caller_phone, callback_permission_withdrawn, called_phone, caller_category, confidence, call_outcome, review_status, transcript, summary, caller_id"
    )
    .eq("call_id", callId);
  return wrap(data as CallDetail[] | null, error);
}

// Caller profile for a call: resolved via the call's caller_id, both
// steps RLS-scoped. [] when the call is foreign/unknown or has no
// linked caller.
export async function getCallerForCall(client: DashboardClient, callId: string): Promise<QueryResult<CallerInfo[]>> {
  const call = await getCallDetail(client, callId);
  if (call.error !== null) return { data: null, error: call.error };
  const callerId = call.data[0]?.caller_id ?? null;
  if (callerId === null) return { data: [], error: null };
  const { data, error } = await client
    .from("callers")
    .select("caller_id, name, phone, email, preferred_contact_time, existing_or_new, last_contact_at")
    .eq("caller_id", callerId);
  return wrap(data as CallerInfo[] | null, error);
}

export async function getLeadForCall(client: DashboardClient, callId: string): Promise<QueryResult<LeadInfo[]>> {
  const { data, error } = await client
    .from("leads")
    .select(
      "lead_id, lead_type, areas_of_interest, budget, timeline, preapproval_status, property_address, listing_status, urgency, callback_reason, follow_up_action, field_provenance, property_requirements, notes, booked_consultation_at, booking_uid"
    )
    .eq("call_id", callId);
  return wrap(data as LeadInfo[] | null, error);
}

export async function getNotificationsForCall(
  client: DashboardClient,
  callId: string
): Promise<QueryResult<NotificationInfo[]>> {
  const { data, error } = await client
    .from("notifications")
    .select("notification_id, type, delivery_status, sent_time, failure_reason")
    .eq("call_id", callId)
    .order("type");
  return wrap(data as NotificationInfo[] | null, error);
}

// The current user's seen marks among the given call ids (RLS already
// scopes to auth.uid() + own businesses; the .in() just keeps the
// response bounded to the page being rendered).
export async function listSeenCallIds(client: DashboardClient, callIds: string[]): Promise<QueryResult<string[]>> {
  if (callIds.length === 0) return { data: [], error: null };
  const { data, error } = await client.from("call_seen_marks").select("call_id").in("call_id", callIds);
  return wrap(
    data === null ? null : (data as { call_id: string }[]).map((row) => row.call_id),
    error
  );
}

// The module's one write — records "this user opened this call".
// Idempotent: a repeat visit hits the primary key and DO NOTHING
// (authenticated deliberately holds no UPDATE grant). user_id comes
// from auth.uid() server-side, never from the client.
export async function markCallSeen(
  client: DashboardClient,
  callId: string,
  businessId: string
): Promise<QueryResult<null>> {
  const { error } = await client
    .from("call_seen_marks")
    .upsert({ call_id: callId, business_id: businessId }, { onConflict: "call_id,user_id", ignoreDuplicates: true });
  if (error) return { data: null, error: error.message };
  return { data: null, error: null };
}

// The complete query surface, enumerated so the isolation test can
// assert coverage: a function added above but not listed here fails the
// test's completeness check (and vice versa).
export const DASHBOARD_QUERIES = {
  getMyBusiness,
  listCalls,
  getCallDetail,
  getCallerForCall,
  getLeadForCall,
  getNotificationsForCall,
  listSeenCallIds,
  markCallSeen,
} as const;
