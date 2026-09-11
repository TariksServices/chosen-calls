import { describe, it, expect } from "vitest";
import { boundSmsBody, MAX_SMS_BODY_CHARS } from "./notificationProviders";
import {
  composeCallNotificationMessage,
  composeCallFailureNotificationMessage,
  type NotificationMessageInputs,
} from "./notificationMessage";

const baseInputs: NotificationMessageInputs = {
  category: "buyer",
  urgency: "low",
  callbackReason: "unclear",
  qualified: false,
  flaggedForReview: false,
  callerName: null,
  callerPhone: null,
  callerEmail: null,
  buyerArea: null,
  buyerBudget: null,
  buyerTimeline: null,
  buyerPreapproval: null,
  sellerPropertyAddress: null,
  sellerListingStatus: null,
  sellerReasonOrTimeline: null,
  reasonForCalling: null,
};

describe("composeCallNotificationMessage", () => {
  it("formats a qualified buyer with every field: name, phone, category, details, reason, urgency, next action", () => {
    const message = composeCallNotificationMessage({
      ...baseInputs,
      category: "buyer",
      urgency: "medium",
      callbackReason: "qualified_buyer",
      qualified: true,
      callerName: "Tyrone",
      callerPhone: "+15551234567",
      buyerArea: "Fairfax",
      buyerBudget: "~$1M",
      buyerTimeline: "next 3 months",
      buyerPreapproval: "preapproved",
      reasonForCalling: "wants to buy a single-family home",
    });

    expect(message.subject).toBe("New call: Qualified Buyer — Medium urgency");
    expect(message.body).toBe(
      [
        "Qualified Buyer (Medium urgency)",
        "Caller: Tyrone, +15551234567",
        "Area: Fairfax",
        "Budget: ~$1M",
        "Timeline: next 3 months",
        "Preapproval: preapproved",
        "Reason: wants to buy a single-family home",
        "Next: Qualified buyer — call back at +15551234567 to follow up.",
        "Reply STOP to opt out.",
      ].join("\n")
    );
  });

  it("formats a seller with seller-specific details", () => {
    const message = composeCallNotificationMessage({
      ...baseInputs,
      category: "seller",
      callerName: "Pat",
      callerPhone: "+15559876543",
      sellerPropertyAddress: "123 Main St",
      sellerListingStatus: "not already listed",
      sellerReasonOrTimeline: "relocating this fall",
    });
    expect(message.body).toContain("Property: 123 Main St");
    expect(message.body).toContain("Listing status: not already listed");
    expect(message.body).toContain("Reason/timeline: relocating this fall");
  });

  it("elevates the next action for a high-urgency existing client", () => {
    const message = composeCallNotificationMessage({
      ...baseInputs,
      category: "existing_client",
      urgency: "high",
      callerName: "Dana",
      callerPhone: "+15550001111",
      reasonForCalling: "our closing is Friday and this is urgent",
    });
    expect(message.subject).toContain("HIGH urgency");
    expect(message.body).toContain("Next: The caller's own words indicate urgency — call back at +15550001111 as soon as possible.");
  });

  it("says so plainly when no contact method was collected", () => {
    const message = composeCallNotificationMessage({ ...baseInputs, category: "unclear" });
    expect(message.body).toContain("Caller: name not given, no contact collected");
    expect(message.body).toContain("Next: No callback contact was collected — review the call record for context.");
  });

  it("flags a possible misclassification explicitly and routes the next action to review", () => {
    const message = composeCallNotificationMessage({
      ...baseInputs,
      category: "spam",
      flaggedForReview: true,
      callerPhone: null,
      callerEmail: "maybe-real@example.com",
    });
    expect(message.body).toContain("Flagged for review: classification may be wrong — treat as a possible real lead.");
    expect(message.body).toContain("Review this call — it was flagged as possibly misclassified");
    expect(message.body).toContain("email maybe-real@example.com");
  });

  it("withdrawal outranks flagged-for-review: no contact printed, next action is do-NOT-contact (audit #3)", () => {
    const message = composeCallNotificationMessage({
      ...baseInputs,
      category: "spam",
      flaggedForReview: true,
      callbackPermissionWithdrawn: true,
      callerPhone: null,
      callerEmail: null,
      misclassifiedExtractedPhone: "+15551234567",
      misclassifiedExtractedEmail: "recovered@example.com",
    });
    expect(message.body).toContain("Caller WITHDREW callback permission — do not call this person.");
    expect(message.body).toContain("Next: Caller WITHDREW callback permission — do NOT contact them.");
    expect(message.body).not.toContain("if it is a real lead");
    // The recovered contact never prints for a withdrawn-consent call,
    // even if a caller passes it in (defense in depth).
    expect(message.body).not.toContain("+15551234567");
    expect(message.body).not.toContain("recovered@example.com");
  });

  it("uses email as the callback method when only an email exists", () => {
    const message = composeCallNotificationMessage({
      ...baseInputs,
      category: "vendor",
      callerName: "Sam",
      callerEmail: "sam@vendorco.example.com",
    });
    expect(message.body).toContain("Caller: Sam, sam@vendorco.example.com");
    expect(message.body).toContain("Next: A callback was promised — email sam@vendorco.example.com.");
  });
});

describe("booked consultation surfacing (2026-09-04)", () => {
  // 2026-09-07T21:00:00.000Z is 5:00 PM Eastern (EDT, UTC-4) — the real
  // timestamp Cal.com returned for the first live booking.
  const bookedIso = "2026-09-07T21:00:00.000Z";

  it("prints the Appointment line in Eastern time and replaces the generic callback Next line", () => {
    const message = composeCallNotificationMessage({
      ...baseInputs,
      category: "buyer",
      callbackReason: "qualified_buyer",
      qualified: true,
      callerName: "Tarik",
      callerPhone: "+15555550142",
      bookedConsultationAt: bookedIso,
    });
    expect(message.body).toContain("Appointment: Mon, Sep 7, 5:00 PM ET");
    expect(message.body).toContain(
      "Next: Consultation already booked for Mon, Sep 7, 5:00 PM ET — no call needed before then unless you want to reach out sooner."
    );
    expect(message.body).not.toContain("call back at +15555550142 to follow up");
  });

  it("HIGH urgency still outranks the booking in the Next line, but the Appointment line still prints", () => {
    const message = composeCallNotificationMessage({
      ...baseInputs,
      urgency: "high",
      callerPhone: "+15555550142",
      bookedConsultationAt: bookedIso,
    });
    expect(message.body).toContain("Appointment: Mon, Sep 7, 5:00 PM ET");
    expect(message.body).toContain("Next: The caller's own words indicate urgency");
  });

  it("self-number and withdrawal branches still outrank the booking recommendation", () => {
    const selfNumber = composeCallNotificationMessage({
      ...baseInputs,
      callerPhone: "+15717081709",
      selfNumberCallback: true,
      bookedConsultationAt: bookedIso,
    });
    expect(selfNumber.body).toContain("Next: The callback number given is the business's own line");
    const withdrawn = composeCallNotificationMessage({
      ...baseInputs,
      callbackPermissionWithdrawn: true,
      bookedConsultationAt: bookedIso,
    });
    expect(withdrawn.body).toContain("Next: Caller WITHDREW callback permission");
  });

  it("absent booking changes nothing — no Appointment line, generic Next preserved", () => {
    const message = composeCallNotificationMessage({
      ...baseInputs,
      callerPhone: "+15555550142",
    });
    expect(message.body).not.toContain("Appointment:");
    expect(message.body).toContain("Next: A callback was promised — call back at +15555550142.");
  });

  it("an unparseable timestamp falls back to the raw string rather than dropping the appointment", () => {
    const message = composeCallNotificationMessage({
      ...baseInputs,
      bookedConsultationAt: "not-a-date",
    });
    expect(message.body).toContain("Appointment: not-a-date");
  });
});

describe("composeCallFailureNotificationMessage", () => {
  it("carries the failure reason and an operational next step", () => {
    const message = composeCallFailureNotificationMessage("no_agent_available");
    expect(message.subject).toBe("Call failure: an incoming call could not be connected");
    expect(message.body).toContain("Reported reason: no_agent_available");
    expect(message.body).toContain("your phone line/agent configuration needs attention");
  });
});

describe("smsBody — the short, GSM-safe alert (2026-09-11 carrier-filter incident)", () => {
  const full: NotificationMessageInputs = {
    ...baseInputs,
    urgency: "high",
    callbackReason: "qualified_buyer",
    qualified: true,
    callerName: "James",
    callerPhone: "+15555550142",
    buyerArea: "Fairfax, Virginia",
    buyerBudget: "around $400K",
    buyerTimeline: "as soon as possible",
    buyerPreapproval: "preapproved by Philip",
    buyerPropertyRequirements: "a 4-bedroom house, 3 bathrooms",
    reasonForCalling: "interested in buying a home as soon as possible",
    callerNotes: "Caller knows the name of the person who preapproved them (Philip) but not the lender's name.",
  };

  it("carries who/where/next and points to the dashboard — never budget, preapproval, timeline, reason or notes", () => {
    const message = composeCallNotificationMessage(full);
    expect(message.smsBody).toBe(
      [
        "Qualified Buyer (HIGH urgency)",
        "Caller: James, +15555550142",
        "Area: Fairfax, Virginia",
        "Next: Call back as soon as possible.",
        "Full details (budget, timeline, notes) are in your Chosen Calls dashboard.",
        "Reply STOP to opt out.",
      ].join("\n")
    );
    // The full body (email + dashboard) still has everything.
    expect(message.body).toContain("Budget: around $400K");
    expect(message.body).toContain("Preapproval: preapproved by Philip");
    expect(message.body).toContain("Notes: Caller knows");
  });

  it("is GSM-7 safe, short, and the phone number appears once", () => {
    const sms = composeCallNotificationMessage(full).smsBody;
    expect(sms).not.toMatch(/[\u2014\u2013\u2026\u201C\u201D\u2018\u2019\u26A0]/);
    expect(sms.length).toBeLessThanOrEqual(306); // two GSM-7 segments
    expect(sms.match(/\+15555550142/g)).toHaveLength(1);
  });

  it("keeps the safety flags in the short form: withdrawn consent, self-number, flagged-for-review with recovered contact", () => {
    const withdrawn = composeCallNotificationMessage({ ...full, callbackPermissionWithdrawn: true, callerPhone: null }).smsBody;
    expect(withdrawn).toContain("WARNING: caller WITHDREW callback permission");
    expect(withdrawn).toContain("Next: Caller WITHDREW callback permission - do NOT contact them.");
    const self = composeCallNotificationMessage({ ...full, selfNumberCallback: true }).smsBody;
    expect(self).toContain("WARNING: the callback number given is your own line");
    const flagged = composeCallNotificationMessage({ ...full, category: "spam", callerPhone: null, flaggedForReview: true, misclassifiedExtractedPhone: "+15550001111" }).smsBody;
    expect(flagged).toContain("Flagged for review");
    expect(flagged).toContain("Extracted contact (unverified): +15550001111");
    expect(flagged).toContain("Next: Review this call - possibly misclassified");
  });

  it("seller gets the property line; a caller with no contact says so; opt-out is always last", () => {
    const seller = composeCallNotificationMessage({ ...baseInputs, category: "seller", qualified: true, callerName: "Dana", callerEmail: "dana@example.com", sellerPropertyAddress: "12 Oak St, Bethesda" }).smsBody;
    expect(seller).toContain("Caller: Dana, dana@example.com");
    expect(seller).toContain("Property: 12 Oak St, Bethesda");
    expect(seller).toContain("Next: Qualified seller - call back to follow up.");
    const none = composeCallNotificationMessage({ ...baseInputs }).smsBody;
    expect(none).toContain("Caller: name not given, no contact collected");
    expect(none).toContain("Next: No callback contact was collected - review the call record.");
    for (const body of [seller, none]) expect(body.split("\n").at(-1)).toBe("Reply STOP to opt out.");
  });

  it("the call-failure message has a short GSM-safe SMS form too", () => {
    const m = composeCallFailureNotificationMessage("no available capacity — line busy");
    expect(m.smsBody).not.toContain("\u2014");
    expect(m.smsBody).toContain("Reported reason: no available capacity - line busy");
    expect(m.smsBody.split("\n").at(-1)).toBe("Reply STOP to opt out.");
    expect(m.body).toContain("no available capacity — line busy");
  });
});

describe("A2P opt-out line", () => {
  // Carrier requirement (A2P 10DLC): every outbound SMS must carry
  // opt-out language. The composers append it as the final line of every
  // message — including edge branches, so a regression on any one path
  // fails here.
  const OPT_OUT = "Reply STOP to opt out.";

  it("survives an over-long lead message: fields are clipped and the SMS cut keeps the line last (review pass 15)", () => {
    const long = "very ".repeat(400);
    const message = composeCallNotificationMessage({
      ...baseInputs,
      category: "buyer",
      buyerPropertyRequirements: long,
      buyerArea: long,
      buyerBudget: long,
      buyerTimeline: long,
      buyerPreapproval: long,
      reasonForCalling: long,
      callerNotes: long,
    });
    expect(message.body.split("\n").at(-1)).toBe(OPT_OUT);
    // Each lead field is clipped (160 chars + ellipsis), never printed whole.
    for (const label of ["Looking for: ", "Area: ", "Budget: ", "Timeline: ", "Preapproval: "]) {
      const line = message.body.split("\n").find((l) => l.startsWith(label));
      expect(line, label).toBeDefined();
      expect(line!.length).toBeLessThanOrEqual(label.length + 161);
      expect(line!.endsWith("…")).toBe(true);
    }
    const bounded = boundSmsBody(message.body);
    expect(bounded.length).toBeLessThanOrEqual(MAX_SMS_BODY_CHARS);
    expect(bounded.split("\n").at(-1)).toBe(OPT_OUT);
  });

  it("is the last line of a plain call notification", () => {
    const message = composeCallNotificationMessage({ ...baseInputs });
    expect(message.body.split("\n").at(-1)).toBe(OPT_OUT);
  });

  it("is the last line even after the withdrawal branch", () => {
    const message = composeCallNotificationMessage({
      ...baseInputs,
      callbackPermissionWithdrawn: true,
    });
    expect(message.body.split("\n").at(-1)).toBe(OPT_OUT);
  });

  it("is the last line even on a flagged-for-review message with recovered contact", () => {
    const message = composeCallNotificationMessage({
      ...baseInputs,
      category: "spam",
      flaggedForReview: true,
      misclassifiedExtractedPhone: "+15552223333",
    });
    expect(message.body.split("\n").at(-1)).toBe(OPT_OUT);
  });

  it("is the last line of a call-failure notification", () => {
    const message = composeCallFailureNotificationMessage("no_agent_available");
    expect(message.body.split("\n").at(-1)).toBe(OPT_OUT);
  });
});
