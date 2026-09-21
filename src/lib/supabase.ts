import { createClient, type SupabaseClient } from "@supabase/supabase-js";

// ---------------------------------------------------------------------------
// Row types — kept in exact sync with supabase/migrations/20260805000000_initial_schema.sql
// and supabase/migrations/20260805100000_multi_tenant_foundation.sql.
// No live Supabase project exists yet to codegen these from (`supabase gen
// types typescript`), so they're hand-written here; regenerate/replace once
// a real project is available, rather than letting these drift from the
// migration silently.
//
// Deliberately `type`, not `interface`, for every one of these (confirmed
// against the currently installed @supabase/supabase-js@2.112.0 +
// typescript@6.0.3): declaring a table's Row/Insert/Update as a named
// `interface` breaks generic inference on `.from(table).insert(...)` —
// TypeScript silently resolves the accepted argument type to `never[]`
// instead of the real Insert shape, with no error at the type's own
// declaration site, only at every future call site. An identically-shaped
// `type` alias does not have this problem. Verified directly by bisecting a
// minimal reproduction against this project's exact dependency versions
// before writing scripts/verify-rls.ts, which is the first code in this
// project to actually call `.insert()`/`.update()` through this typed
// client. Do not "clean up" these back to `interface`.
// ---------------------------------------------------------------------------

export type CallerCategory =
  "buyer" | "seller" | "existing_client" | "vendor" | "wrong_number" | "spam" | "unclear";

export type CallOutcome = "message_taken" | "no_action_needed" | "incomplete" | "error";

export type ReviewStatus = "unreviewed" | "reviewed" | "flagged";

export type ExistingOrNew = "existing" | "new";

// "no_response": a completely silent call — connected, caller never
// spoke, no extracted field yielded any value (20260808230000). A
// placeholder record, not a real lead.
export type LeadType = "buyer" | "seller" | "other" | "no_response";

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
export type DeliveryStatus = "pending" | "sent" | "failed" | "undelivered";

export type WebhookEventType =
  "post_call_transcription" | "post_call_audio" | "call_initiation_failure";
// post_call_transcription and call_initiation_failure are both recorded
// via record_webhook_event — the former with its full raw payload after
// passing the version/environment approval check, the latter with only
// an explicit field allowlist (agent_id/conversation_id/failure_reason),
// no approval check (it never carried those fields). post_call_audio is
// never recorded at all — see src/routes/webhooks.ts's header comment
// for the deliberate scope reduction (its payload shape has never been
// confirmed against a real ElevenLabs delivery). A short-lived
// `awaiting_correlation`/`rejected` quarantine mechanism for
// post_call_audio existed briefly (20260805196000–20260805197500) and
// was removed by 20260805198000 once it turned out to be built against
// that same unconfirmed payload shape.
export type WebhookProcessingStatus = "received" | "processed" | "failed";

// Matches the migration's businesses_operating_days_valid CHECK constraint.
export type OperatingDay = "Mon" | "Tue" | "Wed" | "Thu" | "Fri" | "Sat" | "Sun";

export type CallsRow = {
  call_id: string;
  business_id: string;
  elevenlabs_conversation_id: string;
  elevenlabs_call_sid: string | null;
  start_time: string;
  end_time: string | null;
  duration_seconds: number | null;
  caller_phone: string | null;
  called_phone: string;
  // Deterministic link to the callers profile this call created/updated
  // (20260808130000) — set server-side by record_post_call_result from the
  // caller upsert in the same transaction, never by calling code. Null for
  // wrong_number/spam and for callers who gave no contact method.
  caller_id: string | null;
  caller_category: CallerCategory;
  confidence: number | null;
  call_outcome: CallOutcome;
  review_status: ReviewStatus;
  // The caller asked not to be contacted (20260913120000); views hide
  // caller_phone and show a marker.
  callback_permission_withdrawn: boolean;
  recording_url: string | null;
  transcript: unknown | null;
  summary: string | null;
  created_at: string;
};
// business_id is deliberately required here, not optional — the migration
// gives it no database default (see the multi-tenant foundation
// migration's fix removing the earlier Bo-business default), so omitting
// it must be a TypeScript compile error, not something that silently
// falls through to a runtime NOT NULL violation.
export type CallsInsert = Omit<
  CallsRow,
  "call_id" | "call_outcome" | "review_status" | "created_at" | "caller_id"
> &
  Partial<Pick<CallsRow, "call_id" | "call_outcome" | "review_status" | "created_at" | "caller_id">>;
export type CallsUpdate = Partial<CallsInsert>;

// Primary key is the surrogate caller_id (20260808130000); (business_id,
// phone) stays UNIQUE where phone is not null — the same phone number can
// call two different businesses and must resolve to two separate caller
// profiles, never one shared row. phone is nullable as of that migration
// (an email-only caller is a real profile), with a CHECK that at least
// one of phone/email exists; email-only rows are deduplicated on
// (business_id, email) where phone is null.
export type CallersRow = {
  caller_id: string;
  business_id: string;
  phone: string | null;
  name: string | null;
  email: string | null;
  preferred_contact_time: string | null;
  existing_or_new: ExistingOrNew | null;
  created_at: string;
  last_contact_at: string;
};
// business_id required — see the comment on CallsInsert above.
export type CallersInsert = Omit<CallersRow, "caller_id" | "created_at" | "last_contact_at"> &
  Partial<Pick<CallersRow, "caller_id" | "created_at" | "last_contact_at">>;
export type CallersUpdate = Partial<CallersInsert>;

export type LeadsRow = {
  lead_id: string;
  business_id: string;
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
  // Answer-state provenance for null-valued qualitative fields
  // (20260825110000): {lead_column: "declined" | "not_asked"}. A field
  // with a value is answered by definition and is not listed here.
  field_provenance: Record<string, string> | null;
  property_requirements: string | null;
  notes: string | null;
  // Tool-confirmed Cal.com booking made during the call (2026-09-04):
  // parsed from the book_meeting tool result, never model output.
  // NULL = no booking was confirmed on this call.
  booked_consultation_at: string | null;
  booking_uid: string | null;
  created_at: string;
};
// business_id required — see the comment on CallsInsert above. Also must
// match the referenced call's business_id at the database level (the
// composite foreign key added in the multi-tenant foundation migration) —
// this type only enforces presence, not that agreement; the database is
// the actual source of truth for that invariant.
export type LeadsInsert = Omit<LeadsRow, "lead_id" | "created_at" | "field_provenance"> &
  Partial<Pick<LeadsRow, "lead_id" | "created_at" | "field_provenance">>;
export type LeadsUpdate = Partial<LeadsInsert>;

export type NotificationsRow = {
  notification_id: string;
  business_id: string;
  call_id: string;
  type: NotificationType;
  recipient: string;
  // Frozen message content (20260808180000), composed at queue time by
  // notificationMessage.ts inside record_post_call_result's transaction.
  // Null only for rows queued before that migration — the sender marks
  // those failed with an explicit reason rather than improvising a body.
  message_body: string | null;
  message_subject: string | null;
  attempts: number;
  last_attempt_at: string | null;
  // Claim lease (20260808180000) — set by claim_pending_notifications(),
  // same FOR UPDATE SKIP LOCKED + lease pattern as the recording queue.
  claimed_at: string | null;
  claimed_by: string | null;
  sent_time: string | null;
  delivery_status: DeliveryStatus;
  failure_reason: string | null;
  // Next retry eligibility (20260808200000), written in DB time by
  // release_notification_for_retry.
  next_attempt_at: string | null;
  // The provider's own identifier for an accepted send (Twilio Message
  // SID / SendGrid X-Message-Id, 20260808190000) — the hook for future
  // delivery-status reconciliation; acceptance is not confirmed delivery.
  provider_message_id: string | null;
  // Provider delivery receipt (20260911100000): delivered_at is the
  // carrier's confirmation time; provider_status the last reported
  // status verbatim. 'undelivered' delivery_status = accepted by the
  // provider, then reported not delivered (sent_time stays).
  delivered_at: string | null;
  provider_status: string | null;
  created_at: string;
};
// business_id required — see the comment on CallsInsert above, and the
// same composite-foreign-key caveat as LeadsInsert (must match the
// referenced call's business_id; enforced by the database, not this type).
export type NotificationsInsert = Omit<
  NotificationsRow,
  | "notification_id"
  | "delivery_status"
  | "created_at"
  | "attempts"
  | "last_attempt_at"
  | "claimed_at"
  | "claimed_by"
  | "provider_message_id"
  | "next_attempt_at"
  | "delivered_at"
  | "provider_status"
> &
  Partial<
    Pick<
      NotificationsRow,
      | "notification_id"
      | "delivery_status"
      | "created_at"
      | "attempts"
      | "last_attempt_at"
      | "claimed_at"
      | "claimed_by"
      | "provider_message_id"
      | "next_attempt_at"
      | "delivered_at"
      | "provider_status"
    >
  >;
export type NotificationsUpdate = Partial<NotificationsInsert>;

export type WebhookEventsRow = {
  webhook_event_id: string;
  business_id: string;
  event_type: WebhookEventType;
  elevenlabs_conversation_id: string;
  received_at: string;
  processed_at: string | null;
  raw_payload: unknown;
  processing_status: WebhookProcessingStatus;
  processing_claimed_at: string | null;
  processing_claimed_by: string | null;
};
// business_id required — see the comment on CallsInsert above.
export type WebhookEventsInsert = Omit<
  WebhookEventsRow,
  | "webhook_event_id"
  | "received_at"
  | "processing_status"
  | "processing_claimed_at"
  | "processing_claimed_by"
> &
  Partial<
    Pick<
      WebhookEventsRow,
      | "webhook_event_id"
      | "received_at"
      | "processing_status"
      | "processing_claimed_at"
      | "processing_claimed_by"
    >
  >;
export type WebhookEventsUpdate = Partial<WebhookEventsInsert>;

// One row per client business — see the multi-tenant foundation migration.
// faq_content mirrors config.ts's faq.approvedAnswers shape (topic ->
// {approved, text}); the topic allowlist itself is still fixed, code-level
// (config.ts's APPROVED_FAQ_TOPICS), not typed as a closed set of keys
// here, since per-business topic customization isn't built yet.
export type BusinessesRow = {
  business_id: string;
  name: string;
  // ElevenLabs provisioning — nullable, still entirely manual (see
  // CLAUDE.md). See the migration's comment on businesses.agent_id/
  // phone_number for what these are for.
  agent_id: string | null;
  phone_number: string | null;
  // The ElevenLabs agent config version approved to send this business
  // events — see 20260805192000's comment. null means "nothing approved
  // yet"; src/routes/webhooks.ts treats that the same as a mismatch
  // (fails closed), not as "skip the check."
  approved_agent_version_id: string | null;
  approved_agent_environment: string | null;
  greeting: string;
  identifies_as_automated_assistant: boolean;
  required_automated_disclosure_phrase: string;
  time_zone: string;
  operating_days: OperatingDay[];
  operating_hours_start: string;
  operating_hours_end: string;
  operating_hours_overnight: boolean;
  faq_content: Record<string, { approved: boolean; text: string | null }>;
  notification_channels: NotificationType[];
  notification_recipient_phone: string;
  notification_recipient_email: string;
  // Enabling any of these four requires recording_legal_review_confirmed —
  // enforced by the migration's businesses_recording_requires_legal_review
  // CHECK constraint, not by this type.
  calls_recorded: boolean;
  store_recordings: boolean;
  store_transcripts: boolean;
  store_summaries: boolean;
  recording_legal_review_confirmed: boolean;
  // The fingerprint of calls_recorded/store_recordings/store_transcripts/
  // store_summaries/data_retention_days that was actually approved — must
  // match a fresh recomputation of that fingerprint whenever
  // recording_legal_review_confirmed is true (enforced by the migration's
  // businesses_recording_approval_fingerprint_matches CHECK constraint,
  // not by this type). null until an approval has ever been recorded.
  recording_legal_review_approved_fingerprint: string | null;
  data_retention_days: number;
  // Included call minutes per UTC calendar month for OPERATOR usage
  // alerts (20260905100000) — NULL = no cap tracked. Alert-only:
  // nothing stops calls at the cap (see src/lib/usageAlerts.ts).
  // Deliberately excluded from APPROVED_CONFIG_SIGNED_FIELDS.
  monthly_minute_cap: number | null;
  // The team lead's spoken name (20260908100000) — what the
  // callback_from_bo/bo_requested_transfer evidence check matches in
  // call summaries (postCallExtraction.buildTeamLeadEvidenceRegex).
  // NULL = urgent owner-callback claims can never verify for this
  // tenant (fail-safe). Urgency-labeling only, so deliberately
  // excluded from APPROVED_CONFIG_SIGNED_FIELDS.
  team_lead_name: string | null;
  // Dedicated Twilio "front-door" number (20260908180000) — the number
  // this business's Google Voice forwards to; the twilio-frontdoor
  // webhook bridges its calls to phone_number (the ElevenLabs line).
  // NULL = no front-door provisioned. Routing plumbing, so deliberately
  // excluded from APPROVED_CONFIG_SIGNED_FIELDS (see the migration).
  frontdoor_number: string | null;
  previous_approved_agent_version_id: string | null;
  approved_agent_version_armed_at: string | null;
  // Multi-tenant approved-config signature (20260825100000): HMAC over
  // the security-critical fields, env-keyed. NULL = business not
  // approved; every use site fail-closes for it alone.
  approved_config_signature: string | null;
  approved_config_signed_at: string | null;
  created_at: string;
};
// name, greeting, notification_recipient_phone, and notification_recipient_email
// have no database default and must be supplied — every other column does
// (see the migration) and is optional here.
export type BusinessesInsert = Omit<
  BusinessesRow,
  | "business_id"
  | "agent_id"
  | "phone_number"
  | "approved_agent_version_id"
  | "approved_agent_environment"
  | "identifies_as_automated_assistant"
  | "required_automated_disclosure_phrase"
  | "time_zone"
  | "operating_days"
  | "operating_hours_start"
  | "operating_hours_end"
  | "operating_hours_overnight"
  | "faq_content"
  | "notification_channels"
  | "calls_recorded"
  | "store_recordings"
  | "store_transcripts"
  | "store_summaries"
  | "recording_legal_review_confirmed"
  | "recording_legal_review_approved_fingerprint"
  | "monthly_minute_cap"
  | "team_lead_name"
  | "frontdoor_number"
  | "previous_approved_agent_version_id"
  | "approved_agent_version_armed_at"
  | "approved_config_signature"
  | "approved_config_signed_at"
  | "data_retention_days"
  | "created_at"
> &
  Partial<
    Pick<
      BusinessesRow,
      | "business_id"
      | "agent_id"
      | "phone_number"
      | "approved_agent_version_id"
      | "approved_agent_environment"
      | "identifies_as_automated_assistant"
      | "required_automated_disclosure_phrase"
      | "time_zone"
      | "operating_days"
      | "operating_hours_start"
      | "operating_hours_end"
      | "operating_hours_overnight"
      | "faq_content"
      | "notification_channels"
      | "calls_recorded"
      | "store_recordings"
      | "store_transcripts"
      | "store_summaries"
      | "recording_legal_review_confirmed"
      | "recording_legal_review_approved_fingerprint"
      | "monthly_minute_cap"
  | "team_lead_name"
      | "frontdoor_number"
      | "previous_approved_agent_version_id"
      | "approved_agent_version_armed_at"
      | "approved_config_signature"
      | "approved_config_signed_at"
      | "data_retention_days"
      | "created_at"
    >
  >;
export type BusinessesUpdate = Partial<BusinessesInsert>;

// Operator usage-alert dedupe ledger (20260905100000) — one row per
// (business, UTC month, threshold) alert. Service-role only.
export type UsageAlertsRow = {
  usage_alert_id: string;
  business_id: string;
  month: string;
  threshold_percent: number;
  minutes_used: number;
  // sent_at is the CLAIM time; delivered_at (20260906100000) is the
  // proof the provider accepted the send. NULL delivered_at past the
  // staleness window = a crashed pass's claim, retried by takeover.
  sent_at: string;
  delivered_at: string | null;
};
export type UsageAlertsInsert = Omit<UsageAlertsRow, "usage_alert_id" | "sent_at"> &
  Partial<Pick<UsageAlertsRow, "usage_alert_id" | "sent_at">>;

// Links a Supabase Auth user (auth.users, not owned/migrated by us) to the
// business/businesses they belong to — see AUTH_ARCHITECTURE.md §2 and the
// auth_rls_policies migration. user_id isn't typed as a foreign key to a
// local table since auth.users isn't part of this Database type.
export type BusinessMembersRow = {
  user_id: string;
  business_id: string;
  role: "owner" | "member";
  created_at: string;
};
// role defaults to 'member' and created_at defaults to now() at the
// database level — both optional here, matching the migration's defaults.
export type BusinessMembersInsert = Omit<BusinessMembersRow, "role" | "created_at"> &
  Partial<Pick<BusinessMembersRow, "role" | "created_at">>;
export type BusinessMembersUpdate = Partial<BusinessMembersInsert>;

// One row per phone-number assignment period — see the rewritten
// calls_called_phone_check migration (20260805140000). effective_until is
// null for the currently-active assignment.
export type BusinessPhoneNumberHistoryRow = {
  assignment_id: string;
  business_id: string;
  phone_number: string;
  effective_from: string;
  effective_until: string | null;
  created_at: string;
};
// assignment_id/effective_from/effective_until/created_at all have
// database defaults or are legitimately settable-null — only
// business_id/phone_number are required here. In practice this table is
// only ever written by sync_business_phone_number_history (a trigger on
// businesses), never directly by application code, but the type exists
// for the same reason every other table's does: kept in sync with the
// migrations regardless of which path actually writes to it today.
export type BusinessPhoneNumberHistoryInsert = Omit<
  BusinessPhoneNumberHistoryRow,
  "assignment_id" | "effective_from" | "effective_until" | "created_at"
> &
  Partial<
    Pick<
      BusinessPhoneNumberHistoryRow,
      "assignment_id" | "effective_from" | "effective_until" | "created_at"
    >
  >;
export type BusinessPhoneNumberHistoryUpdate = Partial<BusinessPhoneNumberHistoryInsert>;

// One row per deliberate data-purge action — see
// data_purge_audit_log (20260805170000).
export type DataPurgeAuditLogRow = {
  audit_id: string;
  business_id: string;
  purge_type: "storage_preference_redaction" | "retention_expiry" | "operator_cleanup";
  table_name: string;
  rows_affected: number;
  criteria_description: string;
  performed_by: string;
  performed_at: string;
};
export type DataPurgeAuditLogInsert = Omit<DataPurgeAuditLogRow, "audit_id" | "performed_at"> &
  Partial<Pick<DataPurgeAuditLogRow, "audit_id" | "performed_at">>;
export type DataPurgeAuditLogUpdate = Partial<DataPurgeAuditLogInsert>;

// A durable queue of real Supabase Storage object deletions still owed —
// see pending_recording_deletions (20260805181000). Written by
// purge_disabled_storage_for_business and purge_expired_data (pure SQL,
// cannot call the Storage API itself); drained by
// scripts/drain-recording-deletions.ts, the first code in this project to
// actually read/write this table via the typed client.
//
// storage_object_key (renamed from storage_object_path, 20260805184000)
// is a FLAT key, never a path — no business_id prefix embedded in the
// stored value. The tenant prefix is always constructed from this row's
// own (already-trusted) business_id at the point of deletion, never read
// out of stored data — see that migration's comment for why (a
// cross-tenant deletion finding).
export type PendingRecordingDeletionType = "storage_preference_redaction" | "retention_expiry";
export type PendingRecordingDeletionsRow = {
  pending_deletion_id: string;
  business_id: string;
  call_id: string | null;
  storage_object_key: string;
  reason: PendingRecordingDeletionType;
  created_at: string;
  deleted_at: string | null;
  delete_attempts: number;
  last_attempt_error: string | null;
  // Claim lease (20260805188000) — set by claim_pending_recording_deletions(),
  // not written directly by this client either; see that migration's
  // comment for the FOR UPDATE SKIP LOCKED claiming pattern.
  claimed_at: string | null;
  claimed_by: string | null;
};
// Only the drain script updates deleted_at/delete_attempts/
// last_attempt_error/claimed_at/claimed_by after the fact — inserts (from
// the SQL purge functions, not this client) never set them, but the type
// still needs an Insert/Update shape for consistency with every other
// table here.
export type PendingRecordingDeletionsInsert = Omit<
  PendingRecordingDeletionsRow,
  | "pending_deletion_id"
  | "created_at"
  | "deleted_at"
  | "delete_attempts"
  | "last_attempt_error"
  | "claimed_at"
  | "claimed_by"
> &
  Partial<
    Pick<
      PendingRecordingDeletionsRow,
      | "pending_deletion_id"
      | "created_at"
      | "deleted_at"
      | "delete_attempts"
      | "last_attempt_error"
      | "claimed_at"
      | "claimed_by"
    >
  >;
export type PendingRecordingDeletionsUpdate = Partial<PendingRecordingDeletionsInsert>;

// Args/Returns for claim_pending_recording_deletions (20260805188000) —
// typed here so supabase.rpc(...) gets real argument/return checking,
// the first RPC call this project's typed client makes.
export type ClaimPendingRecordingDeletionsArgs = {
  p_claimant: string;
  p_limit?: number;
  p_lease_seconds?: number;
};

// Args for renew_pending_recording_deletion_claims (20260805191000).
export type RenewPendingRecordingDeletionClaimsArgs = {
  p_claimant: string;
};

// Args/Returns for record_webhook_event (replaced by 20260805194000, then
// 20260805197000/197500) — atomic insert-or-reclaim on webhook_events'
// unique constraint, called from src/routes/webhooks.ts — only for
// post_call_transcription (see that file's header comment on the
// deliberate scope reduction; post_call_audio/call_initiation_failure are
// never recorded at all). An empty array back means "already processed,
// this is a duplicate delivery" — see that migration's comment.
//
// A quarantine/correlation mechanism briefly existed here
// (p_quarantined_audio_payload, 20260805197000) to let post_call_audio
// through this same RPC without exposing its audio content until
// correlated — removed by 20260805198000 once it turned out to be built
// against an unconfirmed ElevenLabs payload shape (see
// src/routes/webhooks.ts's header comment). This is back to the plain
// 6-argument signature record_webhook_event had before that detour.
export type RecordWebhookEventArgs = {
  p_business_id: string;
  p_event_type: string;
  p_conversation_id: string;
  p_raw_payload: object;
  p_claimant: string;
  p_received_lease_seconds?: number;
};

// Args/Returns for record_post_call_result
// (20260808120000_record_post_call_result.sql) — the atomic calls/callers/
// leads/notifications writer called from src/lib/postCallProcessing.ts
// after record_webhook_event succeeds, for post_call_transcription only.
// p_call/p_caller/p_lead are jsonb on the Postgres side (loosely typed
// there deliberately — see that migration's comment); typed as plain
// `object`/`null` here rather than duplicating CallsInsert/CallersInsert/
// LeadsInsert's exact shape a second time, since postCallProcessing.ts
// builds these objects using those very types before this call and the
// duplication would only be able to drift, not add safety.
export type RecordPostCallResultArgs = {
  p_business_id: string;
  p_conversation_id: string;
  p_call: object;
  p_caller: object | null;
  p_lead: object | null;
  p_notifications: { type: NotificationType; recipient: string; message_body: string; message_subject: string }[];
};

export type RecordPostCallResultRow = {
  call_id: string;
  already_existed: boolean;
};

// Args for claim_pending_notifications (20260808180000) — same FOR UPDATE
// SKIP LOCKED + lease claiming pattern as the recording-deletions queue,
// applied to the notifications outbox; called from
// src/lib/notificationSender.ts (scripts/send-notifications.ts).
export type ReleaseNotificationForRetryArgs = {
  p_notification_id: string;
  p_claimant: string;
  p_delay_seconds: number;
  // Absolute Retry-After (HTTP-date form) — the database uses it as-is,
  // floored at its own now(); p_delay_seconds is ignored when set.
  p_retry_at?: string | null;
  // false for a long provider-instructed park: waiting is not a failed
  // attempt and must not consume the retry budget.
  p_count_attempt?: boolean;
};

export type ClaimPendingNotificationsArgs = {
  p_claimant: string;
  p_lease_seconds: number;
  p_batch_size: number;
  // The channels this worker can actually send — claim filtering happens
  // in the database so an unprovidered channel's rows can't starve the
  // queue (see the migration's comment).
  p_types: NotificationType[];
};

// Operator-alert outbox (20260912110000) — texts to the operator that
// must not be lost; drained by the notifications cron. Service-role only.
export type OperatorAlertsRow = {
  alert_id: string;
  dedupe_key: string;
  kind: string;
  recipient: string;
  body: string;
  delivery_status: "pending" | "sent" | "failed";
  attempts: number;
  next_attempt_at: string;
  last_error: string | null;
  provider_message_id: string | null;
  sent_at: string | null;
  created_at: string;
};
export type OperatorAlertsInsert = Pick<OperatorAlertsRow, "dedupe_key" | "kind" | "recipient" | "body"> &
  Partial<Omit<OperatorAlertsRow, "dedupe_key" | "kind" | "recipient" | "body">>;
export type OperatorAlertsUpdate = Partial<OperatorAlertsRow>;

// Args/result for apply_sms_delivery_receipt (20260911100000) — the
// Twilio StatusCallback receiver (src/routes/twilioSmsStatus.ts).
export type ApplySmsDeliveryReceiptArgs = {
  p_provider_message_id: string;
  p_provider_status: string;
  p_error_code: string | null;
  p_error_message: string | null;
  // Operator alert destination; null = flip the row but queue no alert
  // (20260913110000: the alert row is inserted inside the function).
  p_operator_recipient: string | null;
};
export type ApplySmsDeliveryReceiptRow = {
  notification_id: string;
  business_id: string;
  call_id: string;
  sent_time: string | null;
  transition: "delivered" | "undelivered" | "noop";
  // Set on a FIRST 'undelivered' transition when an alert row was created.
  alert_id: string | null;
};

// Args for renew_notification_claim (20260808180000) — pre-send lease
// renewal in DATABASE time (never the worker host's clock), doubling as
// the ownership check.
export type RenewNotificationClaimArgs = {
  p_notification_id: string;
  p_claimant: string;
};

// Matches the shape @supabase/supabase-js expects from `supabase gen types
// typescript`, so createClient<Database>() gives real `.from("calls")`
// autocomplete and type-checking without needing a live project to
// generate from. `Relationships: []` on every table and empty `Views`/
// `Functions` at the schema level are required by this package's own
// GenericTable/GenericSchema constraints (see its shipped .d.ts) — without
// them, TypeScript can't match this Database type against those generics
// and silently resolves every table's Insert/Update to `never`. That went
// unnoticed until now because no code had called `.insert()`/`.update()`
// through this typed client yet; `.select()`-only usage doesn't hit the
// same resolution path.
// Internal reconciliation watermark (20260812120000) — service workers
// only; records when a reconciliation pass last completed successfully
// per business, so the lookback can stretch over outages of any length.
export type ReconciliationStateRow = {
  business_id: string;
  last_success_at: string;
  updated_at: string;
};

// Durable operational key/value state (20260814100000) — small facts
// that must survive process restarts (e.g. the live-agent verification
// blind-streak start).
export type OperationalStateRow = {
  key: string;
  value: Record<string, unknown>;
  updated_at: string;
};

// A2P SMS opt-in evidence rows (20260824100000) — written only by the
// backend's POST /public/sms-consent; consent_text is the exact
// disclosure shown at submission time.
export type SmsConsentRecordsRow = {
  consent_id: string;
  business_name: string;
  contact_name: string;
  mobile_number: string;
  // null exactly when sms_consent is false — a declined signup agreed to
  // no text (20260825140000's shape constraint).
  consent_text: string | null;
  consented_at: string;
  source: string;
  // 'unverified' until the submitter proves control of the number via
  // SMS code; only 'verified' rows are consent evidence (20260824110000).
  // 'consent_declined' (20260825140000): the box was left unchecked —
  // contact record only, never consent evidence, never verifiable.
  verification_status: "unverified" | "verified" | "consent_declined";
  // When a Twilio Verify code was actually sent for this row (20260921100000).
  // Null = never sent (declined signup, cap reached, or send failed). The
  // per-day and per-number send caps count non-null values.
  verification_code_sent_at: string | null;
  verified_at: string | null;
  sms_consent: boolean;
};
// SMS opt-out register (20260919100000, review pass 19 #14) — service
// role only; written by /webhooks/twilio-sms-inbound and the sender.
export type SmsOptOutsRow = {
  phone: string;
  opted_out_at: string;
  source: "inbound_stop" | "provider_21610" | "operator";
  last_keyword: string | null;
  revoked_at: string | null;
  updated_at: string;
};
export type SmsOptOutsInsert = Omit<SmsOptOutsRow, "opted_out_at" | "updated_at" | "last_keyword" | "revoked_at"> &
  Partial<Pick<SmsOptOutsRow, "opted_out_at" | "updated_at" | "last_keyword" | "revoked_at">>;

export type SmsConsentRecordsInsert = {
  business_name: string;
  contact_name: string;
  mobile_number: string;
  consent_text: string | null;
  consented_at?: string;
  source?: string;
  verification_status?: "unverified" | "verified" | "consent_declined";
  verified_at?: string | null;
  sms_consent?: boolean;
  verification_code_sent_at?: string | null;
};

export interface Database {
  public: {
    Tables: {
      businesses: {
        Row: BusinessesRow;
        Insert: BusinessesInsert;
        Update: BusinessesUpdate;
        Relationships: [];
      };
      business_members: {
        Row: BusinessMembersRow;
        Insert: BusinessMembersInsert;
        Update: BusinessMembersUpdate;
        Relationships: [];
      };
      business_phone_number_history: {
        Row: BusinessPhoneNumberHistoryRow;
        Insert: BusinessPhoneNumberHistoryInsert;
        Update: BusinessPhoneNumberHistoryUpdate;
        Relationships: [];
      };
      calls: { Row: CallsRow; Insert: CallsInsert; Update: CallsUpdate; Relationships: [] };
      callers: { Row: CallersRow; Insert: CallersInsert; Update: CallersUpdate; Relationships: [] };
      leads: { Row: LeadsRow; Insert: LeadsInsert; Update: LeadsUpdate; Relationships: [] };
      notifications: {
        Row: NotificationsRow;
        Insert: NotificationsInsert;
        Update: NotificationsUpdate;
        Relationships: [];
      };
      operator_alerts: {
        Row: OperatorAlertsRow;
        Insert: OperatorAlertsInsert;
        Update: OperatorAlertsUpdate;
        Relationships: [];
      };
      webhook_events: {
        Row: WebhookEventsRow;
        Insert: WebhookEventsInsert;
        Update: WebhookEventsUpdate;
        Relationships: [];
      };
      data_purge_audit_log: {
        Row: DataPurgeAuditLogRow;
        Insert: DataPurgeAuditLogInsert;
        Update: DataPurgeAuditLogUpdate;
        Relationships: [];
      };
      pending_recording_deletions: {
        Row: PendingRecordingDeletionsRow;
        Insert: PendingRecordingDeletionsInsert;
        Update: PendingRecordingDeletionsUpdate;
        Relationships: [];
      };
      operational_state: {
        Row: OperationalStateRow;
        Insert: { key: string; value: Record<string, unknown>; updated_at?: string };
        Update: Partial<OperationalStateRow>;
        Relationships: [];
      };
      reconciliation_state: {
        Row: ReconciliationStateRow;
        Insert: ReconciliationStateRow;
        Update: Partial<ReconciliationStateRow>;
        Relationships: [];
      };
      sms_consent_records: {
        Row: SmsConsentRecordsRow;
        Insert: SmsConsentRecordsInsert;
        Update: Partial<SmsConsentRecordsRow>;
        Relationships: [];
      };
      sms_opt_outs: {
        Row: SmsOptOutsRow;
        Insert: SmsOptOutsInsert;
        Update: Partial<SmsOptOutsRow>;
        Relationships: [];
      };
      usage_alerts: {
        Row: UsageAlertsRow;
        Insert: UsageAlertsInsert;
        Update: Partial<UsageAlertsRow>;
        Relationships: [];
      };
    };
    Views: Record<string, never>;
    Functions: {
      claim_pending_recording_deletions: {
        Args: ClaimPendingRecordingDeletionsArgs;
        Returns: PendingRecordingDeletionsRow[];
      };
      renew_pending_recording_deletion_claims: {
        Args: RenewPendingRecordingDeletionClaimsArgs;
        Returns: number;
      };
      record_webhook_event: {
        Args: RecordWebhookEventArgs;
        Returns: WebhookEventsRow[];
      };
      record_post_call_result: {
        Args: RecordPostCallResultArgs;
        Returns: RecordPostCallResultRow[];
      };
      claim_pending_notifications: {
        Args: ClaimPendingNotificationsArgs;
        Returns: NotificationsRow[];
      };
      renew_notification_claim: {
        Args: RenewNotificationClaimArgs;
        // Empty set = claim lost. The returned recipient is the row's
        // destination AS OF the renewal instant — the sender must use it
        // for the provider call, never its earlier claimed-batch copy
        // (20260814110000).
        Returns: { recipient: string }[];
      };
      release_notification_for_retry: {
        Args: ReleaseNotificationForRetryArgs;
        Returns: boolean;
      };
      claim_pending_operator_alerts: {
        Args: { p_batch: number; p_lease_seconds: number };
        Returns: OperatorAlertsRow[];
      };
      claim_operator_alert: {
        Args: { p_alert_id: string; p_lease_seconds: number };
        Returns: OperatorAlertsRow[];
      };
      client_role_exposure: {
        Args: Record<string, never>;
        Returns: { kind: string; object_name: string; detail: string }[];
      };
      apply_sms_delivery_receipt: {
        Args: ApplySmsDeliveryReceiptArgs;
        // Empty set = no SMS row carries that provider_message_id.
        Returns: ApplySmsDeliveryReceiptRow[];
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
// revoked, the key is actually a service_role key rather than an anon key
// pasted into the wrong variable, or the migration has actually been
// applied — this performs one lightweight real query per expected table to
// prove all of that at once.
//
// Why a plain existence check is enough to catch an anon-key mix-up,
// specifically: the migration's RLS section does `revoke all on <table>
// from anon, authenticated` for every table (supabase/migrations/
// 20260805000000_initial_schema.sql). That REVOKE — not RLS alone — means
// an anon-key query gets a genuine Postgres permission-denied error, not
// just an RLS-filtered empty result. RLS by itself would make a table
// merely *look* empty to the anon role (a successful query, zero rows) —
// indistinguishable from a genuinely empty table with the correct
// service_role key. The REVOKE is what turns "wrong key" into a real,
// catchable error here.
const CONNECTIVITY_CHECK_TIMEOUT_MS = 5000;

// One narrow, non-sensitive column per table — selected alone, never "*".
// Selecting every column would pull full row contents (transcripts,
// recording URLs, raw webhook payloads on calls/webhook_events) just to
// prove the table is reachable, which is both unnecessary query cost that
// grows with row width and, separately, a real exposure concern: this data
// doesn't need to leave Postgres, cross the network, or land in a
// log/error message anywhere near a connectivity check.
//
// Every table (including the new `businesses`) selects business_id
// specifically — a synthetic uuid FK, never sensitive on its own — rather
// than each table's own primary key as before. This proves the same
// "table is reachable" fact as previously, plus one more thing the
// multi-tenant foundation migration added: that the business_id column
// itself actually exists, catching a partially-applied migration (e.g.
// the businesses table created but the ALTER TABLE ... ADD COLUMN
// business_id statements on the other five never ran) that a check
// against each table's original primary key alone wouldn't notice.
// `callers`'s primary key is the surrogate caller_id as of 20260808130000
// (previously composite (business_id, phone)), and business_id serves
// this table either way without touching `phone` (caller PII) at all — no
// more need for a table-specific exception here.
//
// `business_members` is included for the same "catch a partially-applied
// migration" reason: it's created by the auth_rls_policies migration
// alongside the actual per-business RLS policies (see that migration's
// comment) — without this entry, a deployment where that migration never
// ran, or errored out before creating this table, would still report
// itself healthy, right up until the first real auth-scoped read fails.
const EXPECTED_TABLES = [
  { table: "businesses", existenceCheckColumn: "business_id" },
  { table: "business_members", existenceCheckColumn: "business_id" },
  { table: "business_phone_number_history", existenceCheckColumn: "business_id" },
  { table: "calls", existenceCheckColumn: "business_id" },
  { table: "callers", existenceCheckColumn: "business_id" },
  { table: "leads", existenceCheckColumn: "business_id" },
  { table: "notifications", existenceCheckColumn: "business_id" },
  { table: "webhook_events", existenceCheckColumn: "business_id" },
  { table: "data_purge_audit_log", existenceCheckColumn: "business_id" },
  { table: "pending_recording_deletions", existenceCheckColumn: "business_id" },
] as const;

// select(<existence-check column>).limit(1) instead of select("*") or an
// exact count: { count: "exact" } forces PostgREST to run a full
// COUNT(*) — for `calls`/`webhook_events` in particular, tables expected
// to grow without bound, that cost scales with table size and only gets
// worse over time. select("*") avoids the count problem but pulls full
// row width instead (see the comment on EXPECTED_TABLES above). LIMIT 1
// on a single narrow column, with no WHERE/ORDER BY, lets Postgres stop
// as soon as it finds one row (or immediately, for a genuinely empty
// table) regardless of how large the table eventually gets, and never
// touches a sensitive column at all — this is the actual point of a
// "lightweight" check.
async function verifyTableReachable(entry: (typeof EXPECTED_TABLES)[number]): Promise<void> {
  const { data, error } = await supabase
    .from(entry.table)
    .select(entry.existenceCheckColumn)
    .limit(1)
    .abortSignal(AbortSignal.timeout(CONNECTIVITY_CHECK_TIMEOUT_MS));

  // `error` alone is not enough — confirmed directly against a real (non-
  // Supabase) HTTP server: it's possible to get error: null back from a
  // 2xx response that isn't PostgREST at all. Requiring `data` to actually
  // be an array is what proves a real PostgREST endpoint answered — a
  // genuine response is always an array (possibly empty), never anything
  // else, regardless of row count. Still true with a single-column select,
  // not just with select("*").
  if (error || !Array.isArray(data)) {
    const reason = error
      ? error.message
      : `no error, but the response didn't look like a real PostgREST table response (got ${JSON.stringify(data)})`;
    throw new Error(`table "${entry.table}" is not reachable: ${reason}`);
  }
}

// Verifies every table this codebase depends on exists and is queryable —
// not just `calls` — so a partially-applied migration (e.g. the SQL file
// was run but errored out partway through) is caught before a real call
// tries to write to a table that was never actually created. Runs all
// EXPECTED_TABLES.length checks concurrently: they're independent, and
// this keeps the overall wall-clock cost close to one query's worth, not
// one per table.
export async function verifySupabaseConnectivity(): Promise<void> {
  const results = await Promise.allSettled(
    EXPECTED_TABLES.map((entry) => verifyTableReachable(entry))
  );
  const failures = results
    .filter((result): result is PromiseRejectedResult => result.status === "rejected")
    .map((result) =>
      result.reason instanceof Error ? result.reason.message : String(result.reason)
    );

  if (failures.length > 0) {
    throw new Error(
      `Supabase connectivity check failed — ${failures.length} of ${EXPECTED_TABLES.length} expected table(s) unreachable: ${failures.join("; ")}. ` +
        `This can mean a revoked/incorrect SUPABASE_SERVICE_ROLE_KEY, a wrong SUPABASE_URL/project, ` +
        `an anon key mistakenly used in place of the service role key, or the migration not having been fully applied.`
    );
  }
}

export type SupabaseConnectivityState = { status: "ok" } | { status: "error"; message: string };

// Re-probes on a short TTL instead of checking once and caching forever —
// /health (and the startup check) both call this, so reachability
// reflects CURRENT state within a bounded staleness window, not
// startup-time state that could be stale minutes or hours later. 15s is a
// middle point in the requested 10-30s range: frequent enough that a real
// outage shows up quickly, infrequent enough that a monitor polling
// /health every few seconds doesn't turn into a query per request.
const CONNECTIVITY_CACHE_TTL_MS = 15000;

let cachedState: SupabaseConnectivityState | null = null;
let cachedAt = 0;

// Shared across concurrent callers that land after the cache expires —
// without this, a burst of N requests arriving right at expiry would each
// start their own independent six-table probe (6N database queries)
// instead of all N awaiting the one probe already in progress. Assigning
// this synchronously (before any `await` below) is what makes it safe:
// JS/TS run-to-completion semantics guarantee no other call to this
// function can run between the emptiness check and the assignment, so two
// "concurrent" callers can never both decide to start their own probe.
let inFlightProbe: Promise<SupabaseConnectivityState> | null = null;

export async function getSupabaseConnectivityState(): Promise<SupabaseConnectivityState> {
  const now = Date.now();
  if (cachedState !== null && now - cachedAt < CONNECTIVITY_CACHE_TTL_MS) {
    return cachedState;
  }

  if (inFlightProbe !== null) {
    return inFlightProbe;
  }

  inFlightProbe = (async (): Promise<SupabaseConnectivityState> => {
    try {
      await verifySupabaseConnectivity();
      return { status: "ok" };
    } catch (err) {
      return { status: "error", message: err instanceof Error ? err.message : String(err) };
    }
  })();

  try {
    const result = await inFlightProbe;
    cachedState = result;
    cachedAt = Date.now();
    return result;
  } finally {
    // Cleared regardless of outcome, so the next expiry cycle starts a
    // fresh probe rather than being stuck returning this one forever.
    inFlightProbe = null;
  }
}
