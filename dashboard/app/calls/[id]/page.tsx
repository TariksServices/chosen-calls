import Link from "next/link";
import { createSupabaseServerClient } from "../../../lib/supabase/server";
import {
  getCallDetail,
  getCallerForCall,
  getLeadForCall,
  getMyBusiness,
  getNotificationsForCall,
  markCallSeen,
} from "../../../lib/queries";

export const dynamic = "force-dynamic";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function formatWhen(iso: string | null, timeZone: string): string {
  if (iso === null) return "—";
  return new Date(iso).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short", timeZone });
}

// Renders a lead field with its answer state instead of an ambiguous
// dash: an answered field shows its value (verbatim caller words when
// the answer didn't fit the expected format); a NULL field says WHY it's
// empty via leads.field_provenance — the question was never asked, or
// the caller declined. A NULL field with no provenance entry (leads
// recorded before this column existed) keeps the plain dash.
function leadField(value: string | null, provenance: Record<string, string> | null, column: string): string {
  if (value !== null) return value;
  const state = provenance?.[column];
  if (state === "declined") return "caller declined to say";
  if (state === "not_asked") return "not asked on this call";
  return "—";
}

// The transcript column is jsonb; render it as readable text without
// pretending to know its exact shape.
function transcriptText(transcript: unknown): string | null {
  if (transcript === null || transcript === undefined) return null;
  if (typeof transcript === "string") return transcript;
  return JSON.stringify(transcript, null, 2);
}

export default async function CallDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!UUID_PATTERN.test(id)) {
    return notFoundView();
  }
  const supabase = await createSupabaseServerClient();

  const detail = await getCallDetail(supabase, id);
  if (detail.error !== null) {
    return (
      <main>
        <h1>Something went wrong</h1>
        <p className="error">Could not load this call right now. Try again in a minute.</p>
      </main>
    );
  }
  // Zero rows covers both "doesn't exist" and "not your business's call"
  // — indistinguishable by design (RLS returns empty, never an
  // existence-revealing error).
  if (detail.data.length === 0) {
    return notFoundView();
  }
  const call = detail.data[0];

  // Opening the detail page IS the "seen" event (2026-08-27). Fire-and-
  // forget alongside the other queries: a failed mark must never break
  // the page (the list simply keeps showing the call as new).
  const [caller, lead, notifications, business] = await Promise.all([
    getCallerForCall(supabase, id),
    getLeadForCall(supabase, id),
    getNotificationsForCall(supabase, id),
    getMyBusiness(supabase),
    markCallSeen(supabase, call.call_id, call.business_id),
  ]);
  // A user can belong to several businesses — resolve THIS call's
  // business for timezone and display config, not just the first row.
  // No fallback to business.data[0] (2026-09-08): applying ANOTHER
  // business's hidden-field list and storage flags to this call is
  // strictly worse than the neutral defaults null produces.
  const callBusiness =
    business.error === null
      ? (business.data.find((b) => b.business_id === call.business_id) ?? null)
      : null;
  const timeZone = callBusiness?.time_zone ?? "America/New_York";
  // Fields this business's question paths deliberately never ask
  // (20260907100000): hide the row when the value is NULL so "not asked
  // on this call" doesn't read as breakage on every single lead. A
  // field WITH a value (e.g. a volunteered budget) always shows.
  const hiddenLeadFields = new Set(callBusiness?.dashboard_hidden_lead_fields ?? []);
  const hideLeadRow = (column: string, value: string | null): boolean =>
    value === null && hiddenLeadFields.has(column);

  const transcript = transcriptText(call.transcript);

  return (
    <main>
      <p className="muted">
        <Link href="/calls">← All calls</Link>
      </p>
      <h1>Call on {formatWhen(call.start_time, timeZone)}</h1>
      <p className="muted">
        <span className={`pill pill-${call.caller_category}`}>{call.caller_category}</span> · {call.call_outcome} ·{" "}
        {call.duration_seconds !== null ? `${call.duration_seconds}s` : "duration unknown"} · review:{" "}
        {call.review_status}
      </p>

      {call.callback_permission_withdrawn ? (
        <p className="error">
          <strong>Do not contact this caller.</strong> They asked not to be called back during the call, and the
          assistant promised no one would. Their number is hidden on purpose.
        </p>
      ) : null}

      <h2>Caller</h2>
      {/* An errored sub-query must never render as a definitive absence
          claim (2026-09-08) — "no caller profile" when the read merely
          failed misleads; same for lead and notifications below. */}
      {caller.error !== null ? (
        <p className="error">Couldn&apos;t load the caller profile right now — refresh to retry.</p>
      ) : caller.data.length > 0 ? (
        <>
          {/* The callers row is the CROSS-CALL profile for this phone
              number, not a record of what this specific call collected —
              a field here (an email especially) may have been given on an
              earlier call. Per-field per-call provenance isn't stored, so
              the honest label is on the section and the email row rather
              than a computed "from this call"/"from an earlier call" per
              value (2026-09-06: a stale booking-test email was nearly
              copied off this box as if the viewed call had provided it). */}
          <p className="muted">
            Saved profile for this caller&apos;s phone number, built across all their calls — a detail
            here may have been given on an earlier call, not this one.
          </p>
          <dl className="detail">
          <dt>Name</dt>
          <dd>{caller.data[0].name ?? "not given"}</dd>
          <dt>Phone</dt>
          <dd>{call.callback_permission_withdrawn ? "hidden (do not contact)" : (caller.data[0].phone ?? "—")}</dd>
          <dt>Email</dt>
          <dd>
            {caller.data[0].email !== null ? (
              <>
                {caller.data[0].email} <span className="muted">(from the saved profile — possibly an earlier call)</span>
              </>
            ) : (
              "—"
            )}
          </dd>
          <dt>Client status</dt>
          <dd>{caller.data[0].existing_or_new ?? "—"}</dd>
          <dt>Last contact</dt>
          <dd>{formatWhen(caller.data[0].last_contact_at, timeZone)}</dd>
          </dl>
        </>
      ) : (
        <p className="muted">No caller profile linked to this call.</p>
      )}

      <h2>Lead details</h2>
      {lead.error !== null ? (
        <p className="error">Couldn&apos;t load lead details right now — refresh to retry.</p>
      ) : lead.data.length > 0 ? (
        <dl className="detail">
          <dt>Type</dt>
          <dd>{lead.data[0].lead_type}</dd>
          <dt>Urgency</dt>
          <dd>{lead.data[0].urgency ?? "—"}</dd>
          <dt>Appointment</dt>
          <dd>
            {lead.data[0].booked_consultation_at !== null
              ? `${formatWhen(lead.data[0].booked_consultation_at, timeZone)} — booked by the AI during the call`
              : "—"}
          </dd>
          {!hideLeadRow("property_requirements", lead.data[0].property_requirements) && (
            <>
              <dt>Looking for</dt>
              <dd>{leadField(lead.data[0].property_requirements, lead.data[0].field_provenance, "property_requirements")}</dd>
            </>
          )}
          {!hideLeadRow("areas_of_interest", lead.data[0].areas_of_interest) && (
            <>
              <dt>Areas of interest</dt>
              <dd>{leadField(lead.data[0].areas_of_interest, lead.data[0].field_provenance, "areas_of_interest")}</dd>
            </>
          )}
          {!hideLeadRow("budget", lead.data[0].budget) && (
            <>
              <dt>Budget</dt>
              <dd>{leadField(lead.data[0].budget, lead.data[0].field_provenance, "budget")}</dd>
            </>
          )}
          {!hideLeadRow("timeline", lead.data[0].timeline) && (
            <>
              <dt>Timeline</dt>
              <dd>{leadField(lead.data[0].timeline, lead.data[0].field_provenance, "timeline")}</dd>
            </>
          )}
          {!hideLeadRow("preapproval_status", lead.data[0].preapproval_status) && (
            <>
              <dt>Preapproval</dt>
              <dd>{leadField(lead.data[0].preapproval_status, lead.data[0].field_provenance, "preapproval_status")}</dd>
            </>
          )}
          {!hideLeadRow("property_address", lead.data[0].property_address) && (
            <>
              <dt>Property</dt>
              <dd>{leadField(lead.data[0].property_address, lead.data[0].field_provenance, "property_address")}</dd>
            </>
          )}
          {!hideLeadRow("listing_status", lead.data[0].listing_status) && (
            <>
              <dt>Listing status</dt>
              <dd>{leadField(lead.data[0].listing_status, lead.data[0].field_provenance, "listing_status")}</dd>
            </>
          )}
          <dt>Callback reason</dt>
          <dd>{lead.data[0].callback_reason ?? "—"}</dd>
          <dt>Follow-up</dt>
          <dd>{leadField(lead.data[0].follow_up_action, lead.data[0].field_provenance, "follow_up_action")}</dd>
          <dt>Notes</dt>
          <dd>{lead.data[0].notes ?? "—"}</dd>
        </dl>
      ) : (
        <p className="muted">No lead record for this call.</p>
      )}

      <h2>Notifications</h2>
      {notifications.error !== null ? (
        <p className="error">Couldn&apos;t load notifications right now — refresh to retry.</p>
      ) : notifications.data.length > 0 ? (
        <table>
          <thead>
            <tr>
              <th>Type</th>
              <th>Status</th>
              <th>Sent</th>
            </tr>
          </thead>
          <tbody>
            {notifications.data.map((n) => (
              <tr key={n.notification_id}>
                <td>{n.type}</td>
                <td>
                  {n.delivery_status}
                  {n.failure_reason !== null ? ` — ${n.failure_reason}` : ""}
                </td>
                <td>{formatWhen(n.sent_time, timeZone)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="muted">No notifications for this call.</p>
      )}

      {/* Storage-off businesses (2026-09-08): a permanently empty
          "not stored" section reads as breakage, so it hides entirely —
          same rule as hidden lead fields: disabled AND empty hides; an
          actual stored value (from before a setting changed) shows.
          The empty-but-enabled text says "not available yet", NOT
          "storage is disabled" (review pass 13): a fresh call whose
          summary hasn't landed is normal, and claiming the business's
          own setting is off would be affirmatively false. The claim of
          a disabled setting is only made when store_* is literally
          false; an unknown config (callBusiness null) gets the neutral
          text. */}
      {(call.summary !== null || callBusiness?.store_summaries !== false) && (
        <>
          <h2>Summary</h2>
          {call.summary !== null ? (
            <p>{call.summary}</p>
          ) : (
            <p className="muted">
              {callBusiness?.store_summaries === true
                ? "No summary for this call yet — it may still be processing."
                : "Not available for this call."}
            </p>
          )}
        </>
      )}

      {(transcript !== null || callBusiness?.store_transcripts !== false) && (
        <>
          <h2>Transcript</h2>
          {transcript !== null ? (
            <pre style={{ whiteSpace: "pre-wrap", background: "#f3ecdc", padding: "1rem", borderRadius: 4 }}>
              {transcript}
            </pre>
          ) : (
            <p className="muted">
              {callBusiness?.store_transcripts === true
                ? "No transcript for this call yet — it may still be processing."
                : "Not available for this call."}
            </p>
          )}
        </>
      )}
    </main>
  );
}

function notFoundView() {
  return (
    <main>
      <p className="muted">
        <Link href="/calls">← All calls</Link>
      </p>
      <h1>Call not found</h1>
      <p className="muted">This call doesn&apos;t exist or isn&apos;t part of your business.</p>
    </main>
  );
}
