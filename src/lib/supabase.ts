import { createClient, type SupabaseClient } from "@supabase/supabase-js";

// ---------------------------------------------------------------------------
// Row types — kept in exact sync with supabase/migrations/20260805000000_initial_schema.sql.
// No live Supabase project exists yet to codegen these from (`supabase gen
// types typescript`), so they're hand-written here; regenerate/replace once
// a real project is available, rather than letting these drift from the
// migration silently.
// ---------------------------------------------------------------------------

export type CallerCategory =
  | "buyer"
  | "seller"
  | "existing_client"
  | "vendor"
  | "wrong_number"
  | "spam"
  | "unclear";

export type CallOutcome = "message_taken" | "no_action_needed" | "incomplete" | "error";

export type ReviewStatus = "unreviewed" | "reviewed" | "flagged";

export type ExistingOrNew = "existing" | "new";

export type LeadType = "buyer" | "seller" | "other";

export type Urgency = "low" | "medium" | "high";

// Mirrors ARCHITECTURE.md §4's proposed callback_reason vocabulary, plus
// "unclear" as an explicit fail-closed fallback (same role it plays for
// CallerCategory above) — not yet enforced anywhere in config.ts (see the
// migration's comment on the leads table), but already the real constraint
// at the database level.
export type CallbackReason =
  | "qualified_buyer"
  | "qualified_seller"
  | "existing_client_urgent"
  | "callback_from_bo"
  | "bo_requested_transfer"
  | "unclear";

export type NotificationType = "sms" | "email";
export type DeliveryStatus = "pending" | "sent" | "failed";

export type WebhookEventType = "post_call_transcription" | "post_call_audio" | "call_initiation_failure";
export type WebhookProcessingStatus = "received" | "processed" | "failed";

export interface CallsRow {
  call_id: string;
  elevenlabs_conversation_id: string;
  elevenlabs_call_sid: string | null;
  start_time: string;
  end_time: string | null;
  duration_seconds: number | null;
  caller_phone: string | null;
  called_phone: string;
  caller_category: CallerCategory;
  confidence: number | null;
  call_outcome: CallOutcome;
  review_status: ReviewStatus;
  recording_url: string | null;
  transcript: unknown | null;
  summary: string | null;
  created_at: string;
}
export type CallsInsert = Omit<CallsRow, "call_id" | "call_outcome" | "review_status" | "created_at"> &
  Partial<Pick<CallsRow, "call_id" | "call_outcome" | "review_status" | "created_at">>;
export type CallsUpdate = Partial<CallsInsert>;

export interface CallersRow {
  phone: string;
  name: string | null;
  email: string | null;
  preferred_contact_time: string | null;
  existing_or_new: ExistingOrNew | null;
  created_at: string;
}
export type CallersInsert = Omit<CallersRow, "created_at"> & Partial<Pick<CallersRow, "created_at">>;
export type CallersUpdate = Partial<CallersInsert>;

export interface LeadsRow {
  lead_id: string;
  call_id: string;
  lead_type: LeadType;
  areas_of_interest: string | null;
  budget: string | null;
  timeline: string | null;
  preapproval_status: string | null;
  property_address: string | null;
  listing_status: string | null;
  urgency: Urgency | null;
  callback_reason: CallbackReason | null;
  follow_up_action: string | null;
  created_at: string;
}
export type LeadsInsert = Omit<LeadsRow, "lead_id" | "created_at"> &
  Partial<Pick<LeadsRow, "lead_id" | "created_at">>;
export type LeadsUpdate = Partial<LeadsInsert>;

export interface NotificationsRow {
  notification_id: string;
  call_id: string;
  type: NotificationType;
  recipient: string;
  sent_time: string | null;
  delivery_status: DeliveryStatus;
  failure_reason: string | null;
  created_at: string;
}
export type NotificationsInsert = Omit<
  NotificationsRow,
  "notification_id" | "delivery_status" | "created_at"
> &
  Partial<Pick<NotificationsRow, "notification_id" | "delivery_status" | "created_at">>;
export type NotificationsUpdate = Partial<NotificationsInsert>;

export interface WebhookEventsRow {
  webhook_event_id: string;
  event_type: WebhookEventType;
  elevenlabs_conversation_id: string;
  received_at: string;
  processed_at: string | null;
  raw_payload: unknown;
  processing_status: WebhookProcessingStatus;
}
export type WebhookEventsInsert = Omit<
  WebhookEventsRow,
  "webhook_event_id" | "received_at" | "processing_status"
> &
  Partial<Pick<WebhookEventsRow, "webhook_event_id" | "received_at" | "processing_status">>;
export type WebhookEventsUpdate = Partial<WebhookEventsInsert>;

// Matches the shape @supabase/supabase-js expects from `supabase gen types
// typescript`, so createClient<Database>() gives real `.from("calls")`
// autocomplete and type-checking without needing a live project to
// generate from.
export interface Database {
  public: {
    Tables: {
      calls: { Row: CallsRow; Insert: CallsInsert; Update: CallsUpdate };
      callers: { Row: CallersRow; Insert: CallersInsert; Update: CallersUpdate };
      leads: { Row: LeadsRow; Insert: LeadsInsert; Update: LeadsUpdate };
      notifications: {
        Row: NotificationsRow;
        Insert: NotificationsInsert;
        Update: NotificationsUpdate;
      };
      webhook_events: {
        Row: WebhookEventsRow;
        Insert: WebhookEventsInsert;
        Update: WebhookEventsUpdate;
      };
    };
  };
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------
// Backend-only: uses the service_role key, which bypasses Row Level
// Security entirely (see the migration's RLS comment). Never import this
// module, or expose SUPABASE_SERVICE_ROLE_KEY, from anything reachable by
// a browser — that key is equivalent to full, unrestricted database
// access, not a scoped credential.
//
// Validated eagerly at import time, matching config.ts's fail-loud
// convention — a missing credential should surface immediately as a clear
// startup error, not as a confusing runtime failure the first time a
// webhook handler tries to write a row.

// Trims before both the emptiness check and the returned value — a
// whitespace-only value must not pass as "present," and any accidental
// leading/trailing whitespace (a stray newline from a copy-pasted secret,
// for instance) must not linger in the value actually used to connect.
// Same pattern as config.ts's getValidatedNonEmptyString.
function getRequiredEnv(name: string): string {
  const value = process.env[name];
  const trimmed = value?.trim() ?? "";
  if (trimmed === "") {
    throw new Error(
      `Invalid Supabase configuration: ${name} is required and was not set. See .env.example.`
    );
  }
  return trimmed;
}

const supabaseUrl = getRequiredEnv("SUPABASE_URL");
const supabaseServiceRoleKey = getRequiredEnv("SUPABASE_SERVICE_ROLE_KEY");

export const supabase: SupabaseClient<Database> = createClient<Database>(
  supabaseUrl,
  supabaseServiceRoleKey,
  {
    auth: {
      // No end-user session exists in this backend context — persisting
      // or auto-refreshing a session is meaningless for a service-role
      // client and would just be wasted background work.
      persistSession: false,
      autoRefreshToken: false,
    },
  }
);

// ---------------------------------------------------------------------------
// Connectivity verification
// ---------------------------------------------------------------------------
// Two non-blank strings don't prove the URL is real, the key hasn't been
// revoked, or the key is actually a service_role key rather than an anon
// key pasted into the wrong variable — this performs one lightweight real
// query to prove all three at once, and must be awaited at startup (see
// src/index.ts), not just imported.
//
// Why a plain SELECT on `calls` is enough to catch an anon-key mix-up,
// specifically: the migration's RLS section does `revoke all on calls
// from anon, authenticated` (supabase/migrations/20260805000000_initial_schema.sql).
// That REVOKE — not RLS alone — means an anon-key query gets a genuine
// Postgres permission-denied error, not just an RLS-filtered empty result.
// RLS by itself would make this table merely *look* empty to the anon
// role (a successful query, zero rows) — indistinguishable from a
// genuinely empty table with the correct service_role key. The REVOKE is
// what turns "wrong key" into a real, catchable error here.
const CONNECTIVITY_CHECK_TIMEOUT_MS = 5000;

export async function verifySupabaseConnectivity(): Promise<void> {
  const { error, count } = await supabase
    .from("calls")
    .select("call_id", { count: "exact", head: true })
    .abortSignal(AbortSignal.timeout(CONNECTIVITY_CHECK_TIMEOUT_MS));

  // `error` alone is not enough — confirmed directly: pointing SUPABASE_URL
  // at an arbitrary HTTP server that isn't PostgREST at all (e.g. a plain
  // web server returning 204/200 for any path) produces error: null,
  // count: null, with no indication anything is wrong. A genuine PostgREST
  // response always includes a numeric count (via its Content-Range
  // header) — even 0 for an empty table — so requiring `count` to actually
  // be a number is what proves a real PostgREST/Supabase endpoint answered,
  // not just that *some* HTTP server returned a 2xx.
  if (error || typeof count !== "number") {
    const reason = error
      ? error.message
      : `no error, but no usable row count was returned (got ${JSON.stringify(count)}) — this endpoint didn't behave like a real Supabase/PostgREST API`;
    throw new Error(
      `Supabase connectivity check failed (queried the "calls" table): ${reason}. ` +
        `This can mean a revoked/incorrect SUPABASE_SERVICE_ROLE_KEY, a wrong SUPABASE_URL/project, ` +
        `an anon key mistakenly used in place of the service role key, or the migration not having been applied yet.`
    );
  }
}
