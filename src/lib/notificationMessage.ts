/**
 * Pure notification-message composer — builds the FROZEN message content
 * that record_post_call_result stores into the notifications outbox
 * (message_body/message_subject, 20260808180000) in the same transaction
 * as the call/lead insert. Frozen deliberately: the message describes
 * what was true when the call was processed; composing it later, at send
 * time, from the (mutable) calls/leads/callers rows could silently say
 * something different.
 *
 * No env/config dependency — pure and unit-testable, same posture as
 * postCallExtraction.ts. The one body is used verbatim for both SMS and
 * email (email additionally gets the subject); it is therefore written
 * SMS-first: front-loaded, plain text, no markup, most important facts
 * first so truncation by an SMS gateway degrades gracefully.
 */

import type { CallerCategory, CallbackReason, LeadUrgency } from "./postCallExtraction";
import { SMS_OPT_OUT_LINE, toGsmSafePunctuation } from "./notificationProviders";

export type NotificationMessageInputs = {
  category: CallerCategory;
  urgency: LeadUrgency;
  callbackReason: CallbackReason;
  qualified: boolean;
  // Flagged by the spam/wrong_number misclassification safety net or a
  // buyer/seller field conflict — the reason this call notifies despite
  // its category, so the message must say so.
  flaggedForReview: boolean;
  // Present ONLY when the spam/wrong_number misclassification safety net
  // fired: the contact info the extraction found but processing refused
  // to store (Section 5.3 discipline). Surfaced in the message so the
  // flagged "possible real lead" is actually recoverable by Bo — without
  // it, the alert says "review this" while destroying the only way to
  // act on it (audit #16). Optional so unrelated composition sites and
  // tests default to absent.
  misclassifiedExtractedPhone?: string | null;
  misclassifiedExtractedEmail?: string | null;
  // The caller explicitly withdrew callback permission during the call —
  // the number was dropped by processing, and this message must tell Bo
  // NOT to call, never "a callback was promised." Optional so existing
  // composition sites/tests without the concept default to false.
  callbackPermissionWithdrawn?: boolean;
  // The caller stated the business's OWN line as their callback number
  // (2026-08-30) — the number is stored but can never reach them, so the
  // message must warn instead of recommending a call to it. Distinct
  // from flaggedForReview (classification suspect). Optional, same
  // default-absent reasoning as above.
  selfNumberCallback?: boolean;
  callerName: string | null;
  // The caller-stated (agent-confirmed) callback number — NOT carrier
  // caller ID (see postCallProcessing.ts on why these differ).
  callerPhone: string | null;
  callerEmail: string | null;
  // Buyer detail (null when not a buyer call)
  buyerArea: string | null;
  buyerBudget: string | null;
  buyerTimeline: string | null;
  buyerPreapproval: string | null;
  // What the buyer is looking for — beds/baths/type/must-haves
  // (2026-08-29). Optional so existing composition sites/tests without
  // the concept default to absent.
  buyerPropertyRequirements?: string | null;
  // Seller detail (null when not a seller call)
  sellerPropertyAddress: string | null;
  sellerListingStatus: string | null;
  sellerReasonOrTimeline: string | null;
  // Free-text reason/context (buyer reason-for-calling, existing-client
  // urgency words, vendor company+summary, unclear summary — whatever
  // buildLeadFollowUpAction produced for this category)
  reasonForCalling: string | null;
  // Caller-volunteered details that fit no other field — any category.
  // Optional, same reasoning as above.
  callerNotes?: string | null;
  // A consultation the agent ACTUALLY booked during the call (2026-09-04)
  // — an ISO timestamp from Cal.com's own tool response, never model
  // output. When present, the message prints an Appointment line and the
  // Next recommendation stops telling the owner to call someone they're
  // already scheduled with. Optional so existing composition sites and
  // tests default to absent.
  bookedConsultationAt?: string | null;
};

export type ComposedNotificationMessage = {
  subject: string;
  // The full message: email body and the dashboard's record.
  body: string;
  // The SMS body (2026-09-11): a short, GSM-7-safe alert — category,
  // urgency, who called and how to reach them, the one next step, and a
  // pointer to the dashboard for the rest. The full body used to ride
  // the SMS too, and a carrier refused one as spam (Twilio 30007): eight
  // segments of "$400K", "preapproved" and "urgent" in one text reads
  // as loan spam to a carrier filter, while any one of those alone was
  // delivered in the same test. Everything the SMS omits is in the
  // dashboard and the email copy.
  smsBody: string;
};

// Carrier-required opt-out language (A2P 10DLC): must appear on every
// outbound SMS. The single frozen body serves both SMS and email, so the
// line rides along on email too — accepted, per the SMS-first posture
// documented in the header.
// SMS_OPT_OUT_LINE is defined beside the SMS truncation in
// notificationProviders.ts, which preserves it as the final line when a
// body must be cut (review pass 15).

// AI-derived lead fields are free text with no upstream length bound.
// Clipped so one verbose extraction can neither balloon the stored body
// nor push the SMS past the provider cap (the truncation keeps the
// opt-out line either way; this keeps the rest readable).
const MAX_LEAD_FIELD_CHARS = 160;
function clipField(value: string): string {
  return value.length > MAX_LEAD_FIELD_CHARS ? `${value.slice(0, MAX_LEAD_FIELD_CHARS)}…` : value;
}

const CATEGORY_LABELS: Record<CallerCategory, string> = {
  buyer: "Buyer",
  seller: "Seller",
  existing_client: "Existing client",
  vendor: "Vendor",
  wrong_number: "Wrong number",
  spam: "Possible spam",
  unclear: "Unclassified caller",
};

function urgencyLabel(urgency: LeadUrgency): string {
  return urgency === "high" ? "HIGH urgency" : urgency === "medium" ? "Medium urgency" : "Low urgency";
}

// "Mon, Sep 7, 5:00 PM ET" from the ISO timestamp Cal.com returned.
// Eastern is hardcoded deliberately: the composer is pure/config-free and
// the platform's market is single-timezone today (a per-business timezone
// is Phase 2 territory, alongside the per-business agent registry). Falls
// back to the raw string rather than dropping the fact if the date is
// somehow unparseable — a malformed timestamp must not erase a real
// appointment from the owner's message.
function formatBookedConsultation(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    return iso;
  }
  const formatted = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(parsed);
  return `${formatted} ET`;
}

// The recommended next action is derived from the same validated signals
// the rest of the pipeline runs on (urgency, callback_reason, contact
// availability) — a fixed rule, not free text the model wrote.
function recommendNextAction(inputs: NotificationMessageInputs): string {
  const contact =
    inputs.callerPhone !== null
      ? `call back at ${inputs.callerPhone}`
      : inputs.callerEmail !== null
        ? `email ${inputs.callerEmail}`
        : "no contact method was collected — review the call record";

  // Withdrawal outranks EVERY other branch, including flagged-for-review
  // (audit #3, 2026-08-13 fourth pass): a flagged call whose caller
  // withdrew permission must never produce "if it is a real lead, call
  // back at ..." — consent beats lead recovery.
  if (inputs.callbackPermissionWithdrawn === true) {
    return "Caller WITHDREW callback permission — do NOT contact them. No contact method was stored; await their re-contact and review the call record.";
  }
  // Outranks flaggedForReview: a "call back at <number>" recommendation
  // would point at the business's own line.
  if (inputs.selfNumberCallback === true) {
    return "The callback number given is the business's own line and cannot reach the caller — review the call record.";
  }
  if (inputs.flaggedForReview) {
    return `Review this call — it was flagged as possibly misclassified; if it is a real lead, ${contact}.`;
  }
  if (inputs.callbackReason === "callback_from_bo" || inputs.callbackReason === "bo_requested_transfer") {
    return `Caller says this call relates to you directly — ${contact} as soon as possible.`;
  }
  if (inputs.urgency === "high") {
    return `The caller's own words indicate urgency — ${contact} as soon as possible.`;
  }
  // Below urgency on purpose: an urgent caller with a Monday booking
  // still deserves a call today. Above the qualified/default branches so
  // the owner is never told to "call back to follow up" with someone
  // they're already scheduled to meet.
  if (inputs.bookedConsultationAt != null) {
    return `Consultation already booked for ${formatBookedConsultation(inputs.bookedConsultationAt)} — no call needed before then unless you want to reach out sooner.`;
  }
  if (inputs.callerPhone === null && inputs.callerEmail === null) {
    return "No callback contact was collected — review the call record for context.";
  }
  if ((inputs.category === "buyer" || inputs.category === "seller") && inputs.qualified) {
    return `Qualified ${inputs.category} — ${contact} to follow up.`;
  }
  return `A callback was promised — ${contact}.`;
}

export function composeCallNotificationMessage(inputs: NotificationMessageInputs): ComposedNotificationMessage {
  const lines: string[] = [];
  const label = CATEGORY_LABELS[inputs.category];
  const qualifiedPrefix =
    (inputs.category === "buyer" || inputs.category === "seller") && inputs.qualified ? "Qualified " : "";

  const subject = `New call: ${qualifiedPrefix}${label} — ${urgencyLabel(inputs.urgency)}`;

  lines.push(`${qualifiedPrefix}${label} (${urgencyLabel(inputs.urgency)})`);
  lines.push(
    `Caller: ${inputs.callerName ?? "name not given"}${
      inputs.callerPhone !== null ? `, ${inputs.callerPhone}` : ""
    }${inputs.callerEmail !== null ? `, ${inputs.callerEmail}` : ""}${
      inputs.callerPhone === null && inputs.callerEmail === null ? ", no contact collected" : ""
    }`
  );

  // One field per line (2026-08-26, user request): scannable on a phone
  // lock screen, no semicolon runs. Absent fields simply have no line.
  // "unclear" included for the three generic lines (2026-09-02): a
  // RENTAL inquiry is category unclear but carries area/budget/looking-
  // for; ordinary unclear callers have all three null and print nothing.
  // Timeline and Preapproval stay buyer-only — the rental path never
  // collects them field-by-field.
  if (inputs.category === "buyer" || inputs.category === "unclear") {
    if (inputs.buyerPropertyRequirements != null) lines.push(`Looking for: ${clipField(inputs.buyerPropertyRequirements)}`);
    if (inputs.buyerArea !== null) lines.push(`Area: ${clipField(inputs.buyerArea)}`);
    if (inputs.buyerBudget !== null) lines.push(`Budget: ${clipField(inputs.buyerBudget)}`);
  }
  if (inputs.category === "buyer") {
    if (inputs.buyerTimeline !== null) lines.push(`Timeline: ${clipField(inputs.buyerTimeline)}`);
    if (inputs.buyerPreapproval !== null) lines.push(`Preapproval: ${clipField(inputs.buyerPreapproval)}`);
  }
  if (inputs.category === "seller") {
    if (inputs.sellerPropertyAddress !== null) lines.push(`Property: ${clipField(inputs.sellerPropertyAddress)}`);
    if (inputs.sellerListingStatus !== null) lines.push(`Listing status: ${clipField(inputs.sellerListingStatus)}`);
    if (inputs.sellerReasonOrTimeline !== null) lines.push(`Reason/timeline: ${clipField(inputs.sellerReasonOrTimeline)}`);
  }

  // The appointment is a fact from the booking tool's own response — it
  // prints for any category (a booking that happened is real even if
  // classification wobbled), right after the caller/detail lines so it's
  // visible without scrolling.
  if (inputs.bookedConsultationAt != null) {
    lines.push(`Appointment: ${formatBookedConsultation(inputs.bookedConsultationAt)}`);
  }

  if (inputs.reasonForCalling !== null) {
    // The one free-text (AI-derived) field in the message — bounded so an
    // unusually long summary can never balloon the frozen body (the SMS
    // adapter additionally hard-caps the whole body at the provider
    // limit; this keeps the stored/email copy sane too).
    const reason =
      inputs.reasonForCalling.length > 400 ? `${inputs.reasonForCalling.slice(0, 400)}…` : inputs.reasonForCalling;
    lines.push(`Reason: ${reason}`);
  }
  if (inputs.callerNotes != null) {
    // Bounded like the reason line — the one other free-text field.
    const notes = inputs.callerNotes.length > 300 ? `${inputs.callerNotes.slice(0, 300)}…` : inputs.callerNotes;
    lines.push(`Notes: ${notes}`);
  }
  if (inputs.callbackPermissionWithdrawn === true) {
    lines.push("⚠️ Caller WITHDREW callback permission — do not call this person.");
  }
  if (inputs.selfNumberCallback === true) {
    lines.push("⚠️ Flagged: the callback number given is the business's own line — it cannot reach this caller.");
  }
  if (inputs.flaggedForReview) {
    lines.push("Flagged for review: classification may be wrong — treat as a possible real lead.");
    // Recovered contact never prints for a withdrawn-consent call —
    // defense in depth alongside postCallProcessing.ts, which already
    // passes null for these when permission was withdrawn (audit #3).
    if (inputs.callbackPermissionWithdrawn !== true) {
      const recovered: string[] = [];
      if (inputs.misclassifiedExtractedPhone != null) recovered.push(inputs.misclassifiedExtractedPhone);
      if (inputs.misclassifiedExtractedEmail != null) recovered.push(inputs.misclassifiedExtractedEmail);
      if (recovered.length > 0) {
        lines.push(`Extracted contact (unverified — classification suspect): ${recovered.join(", ")}`);
      }
    }
  }
  lines.push(`Next: ${recommendNextAction(inputs)}`);
  lines.push(SMS_OPT_OUT_LINE);

  return { subject, body: lines.join("\n"), smsBody: composeSmsBody(inputs) };
}

// One short line per branch, mirroring recommendNextAction's precedence
// exactly (withdrawal > self-number > flagged > relates-to-owner >
// urgent > booked > no contact > qualified > default) — but without
// repeating the contact (the Caller line already has it) and without
// the money/urgency stacking that trips carrier spam scoring.
function recommendNextActionSms(inputs: NotificationMessageInputs): string {
  if (inputs.callbackPermissionWithdrawn === true) {
    return "Caller WITHDREW callback permission - do NOT contact them. Review the call record.";
  }
  if (inputs.selfNumberCallback === true) {
    return "The callback number given is your own line - review the call record.";
  }
  if (inputs.flaggedForReview) {
    return "Review this call - possibly misclassified; if it is a real lead, call back.";
  }
  if (inputs.callbackReason === "callback_from_bo" || inputs.callbackReason === "bo_requested_transfer") {
    return "This call relates to you directly - call back as soon as possible.";
  }
  if (inputs.urgency === "high") {
    return "Call back as soon as possible.";
  }
  if (inputs.bookedConsultationAt != null) {
    return `Consultation booked for ${formatBookedConsultation(inputs.bookedConsultationAt)} - no call needed before then.`;
  }
  if (inputs.callerPhone === null && inputs.callerEmail === null) {
    return "No callback contact was collected - review the call record.";
  }
  if ((inputs.category === "buyer" || inputs.category === "seller") && inputs.qualified) {
    return `Qualified ${inputs.category} - call back to follow up.`;
  }
  return "A callback was promised - call back.";
}

const MAX_SMS_LOCATION_CHARS = 60;

export function composeSmsBody(inputs: NotificationMessageInputs): string {
  const label = CATEGORY_LABELS[inputs.category];
  const qualifiedPrefix =
    (inputs.category === "buyer" || inputs.category === "seller") && inputs.qualified ? "Qualified " : "";
  const lines: string[] = [];
  lines.push(`${qualifiedPrefix}${label} (${urgencyLabel(inputs.urgency)})`);
  lines.push(
    `Caller: ${inputs.callerName ?? "name not given"}${
      inputs.callerPhone !== null
        ? `, ${inputs.callerPhone}`
        : inputs.callerEmail !== null
          ? `, ${inputs.callerEmail}`
          : ", no contact collected"
    }`
  );
  // One location line: the buyer's area or the seller's property. Never
  // budget, preapproval, timeline, reason or notes — those are what the
  // filter scored, and they are one tap away in the dashboard.
  const location =
    inputs.category === "seller"
      ? inputs.sellerPropertyAddress
      : inputs.category === "buyer" || inputs.category === "unclear"
        ? inputs.buyerArea
        : null;
  if (location !== null && location !== undefined && location.trim() !== "") {
    const clipped = location.length > MAX_SMS_LOCATION_CHARS ? `${location.slice(0, MAX_SMS_LOCATION_CHARS)}...` : location;
    lines.push(`${inputs.category === "seller" ? "Property" : "Area"}: ${clipped}`);
  }
  if (inputs.bookedConsultationAt != null) {
    lines.push(`Appointment: ${formatBookedConsultation(inputs.bookedConsultationAt)}`);
  }
  // Safety flags are never dropped from the short form.
  if (inputs.callbackPermissionWithdrawn === true) {
    lines.push("WARNING: caller WITHDREW callback permission - do not call this person.");
  }
  if (inputs.selfNumberCallback === true) {
    lines.push("WARNING: the callback number given is your own line - it cannot reach this caller.");
  }
  if (inputs.flaggedForReview) {
    lines.push("Flagged for review: classification may be wrong - treat as a possible real lead.");
    if (inputs.callbackPermissionWithdrawn !== true) {
      const recovered: string[] = [];
      if (inputs.misclassifiedExtractedPhone != null) recovered.push(inputs.misclassifiedExtractedPhone);
      if (inputs.misclassifiedExtractedEmail != null) recovered.push(inputs.misclassifiedExtractedEmail);
      if (recovered.length > 0) lines.push(`Extracted contact (unverified): ${recovered.join(", ")}`);
    }
  }
  lines.push(`Next: ${recommendNextActionSms(inputs)}`);
  lines.push("Full details (budget, timeline, notes) are in your Chosen Calls dashboard.");
  lines.push(SMS_OPT_OUT_LINE);
  return toGsmSafePunctuation(lines.join("\n"));
}

// call_initiation_failure notifications carry an operational message, not
// a lead message — composed here so it is frozen the same way.
export function composeCallFailureNotificationMessage(failureReason: string): ComposedNotificationMessage {
  const body = [
    "An incoming call to your line failed before it could be answered.",
    `Reported reason: ${failureReason}`,
    "Next: if this repeats, your phone line/agent configuration needs attention — the caller was not helped and no callback information exists.",
    SMS_OPT_OUT_LINE,
  ].join("\n");
  const reasonShort = failureReason.length > 120 ? `${failureReason.slice(0, 120)}...` : failureReason;
  const smsBody = toGsmSafePunctuation(
    [
      "An incoming call to your line failed before it could be answered.",
      `Reported reason: ${reasonShort}`,
      "Next: if this repeats, your phone line/agent setup needs attention. Details in your Chosen Calls dashboard.",
      SMS_OPT_OUT_LINE,
    ].join("\n")
  );
  return { subject: "Call failure: an incoming call could not be connected", body, smsBody };
}
