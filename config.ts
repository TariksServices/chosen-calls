/**
 * Pilot configuration.
 *
 * Every default in this file is a PLACEHOLDER pending Bo's sign-off — see
 * PILOT_CONFIG.md for the full explanation of each value and what still
 * needs confirmation. Application code must import `config` from here
 * rather than hardcoding any of these values directly.
 *
 * Override any value via environment variables (see each field below).
 * No real secrets or real contact info belong in this file's fallbacks —
 * only obviously-fake placeholders (e.g. reserved 555 phone numbers).
 */

function getEnvString(name: string, fallback: string): string {
  const value = process.env[name];
  return value === undefined || value === "" ? fallback : value;
}

function getEnvBool(name: string, fallback: boolean): boolean {
  const value = process.env[name];
  if (value === undefined || value === "") return fallback;
  return value.toLowerCase() === "true";
}

function getEnvNumber(name: string, fallback: number): number {
  const value = process.env[name];
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  return Number.isNaN(parsed) ? fallback : parsed;
}

function getEnvList(name: string, fallback: string[]): string[] {
  const value = process.env[name];
  if (value === undefined || value === "") return fallback;
  return value.split(",").map((item) => item.trim()).filter(Boolean);
}

export const config = {
  callHandling: {
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO
    businessName: getEnvString("BUSINESS_NAME", "Checkmate Group"),
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO
    greeting: getEnvString(
      "CALL_GREETING",
      "Thank you for calling Checkmate Group, this is an automated assistant. How can I help you today?"
    ),
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO
    identifiesAsAutomatedAssistant: getEnvBool(
      "IDENTIFIES_AS_AUTOMATED",
      true
    ),
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO — needs consent/legal review
    callsRecorded: getEnvBool("CALLS_RECORDED", true),
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO
    operatingHours: {
      days: getEnvList("OPERATING_DAYS", ["Mon", "Tue", "Wed", "Thu", "Fri"]),
      start: getEnvString("OPERATING_HOURS_START", "09:00"),
      end: getEnvString("OPERATING_HOURS_END", "18:00"),
    },
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO
    transferHours: {
      days: getEnvList("TRANSFER_DAYS", ["Mon", "Tue", "Wed", "Thu", "Fri"]),
      start: getEnvString("TRANSFER_HOURS_START", "09:00"),
      end: getEnvString("TRANSFER_HOURS_END", "18:00"),
    },
  },

  transfers: {
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO
    immediateTransferCategories: getEnvList("TRANSFER_CATEGORIES", [
      "qualified_buyer",
      "qualified_seller",
      "existing_client_urgent",
    ]),
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO
    // Fallback is an obviously-fake, reserved-for-fiction number.
    // Never replace this fallback with a real number — set TRANSFER_PHONE_NUMBER instead.
    transferPhoneNumber: getEnvString("TRANSFER_PHONE_NUMBER", "+15555550100"),
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO
    backupTransferPhoneNumber: getEnvString("BACKUP_TRANSFER_PHONE_NUMBER", ""),
  },

  notifications: {
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO
    channels: getEnvList("NOTIFICATION_CHANNELS", ["sms", "email"]),
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO
    notifyOnCategories: getEnvList("NOTIFY_ON_CATEGORIES", [
      "buyer",
      "seller",
      "existing_client",
      "vendor",
    ]),
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO
    urgentCategories: getEnvList("URGENT_CATEGORIES", [
      "existing_client_urgent",
      "failed_transfer",
      "callback_from_bo",
    ]),
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO — no real contact info hardcoded
    recipientPhone: getEnvString("NOTIFICATION_RECIPIENT_PHONE", ""),
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO — no real contact info hardcoded
    recipientEmail: getEnvString("NOTIFICATION_RECIPIENT_EMAIL", ""),
  },

  buyerQualification: {
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO
    requiredQuestions: getEnvList("BUYER_REQUIRED_QUESTIONS", [
      "name",
      "phone_number",
      "already_working_with_agent",
      "preapproval_status",
      "area_or_price_range",
      "reason_for_calling",
    ]),
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO
    optionalQuestions: getEnvList("BUYER_OPTIONAL_QUESTIONS", [
      "timeline",
      "financing_type",
      "specific_property_interest",
    ]),
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO
    askWhetherBuyerHasAgent: getEnvBool("BUYER_ASK_HAS_AGENT", true),
  },

  sellerQualification: {
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO
    requiredQuestions: getEnvList("SELLER_REQUIRED_QUESTIONS", [
      "name",
      "phone_number",
      "property_address",
      "reason_for_selling_or_timeline",
      "already_listed_with_agent",
    ]),
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO
    askPropertyConditionOrValue: getEnvBool(
      "SELLER_ASK_CONDITION_OR_VALUE",
      false
    ),
  },

  faq: {
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO — exactly Section 12's list, no more, no less
    approvedTopics: getEnvList("FAQ_APPROVED_TOPICS", [
      "general_steps_buying_a_home",
      "meaning_of_mortgage_preapproval",
      "general_purpose_of_inspection",
      "general_purpose_of_appraisal",
      "basic_explanation_of_earnest_money",
      "how_to_contact_checkmate_group",
      "service_areas",
      "business_hours",
      "how_to_request_a_consultation",
    ]),
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO — required verbatim fallback for unapproved questions
    unapprovedQuestionResponse: getEnvString(
      "FAQ_UNAPPROVED_RESPONSE",
      "I don't want to give you inaccurate information. I can take your details and have a member of the team follow up."
    ),
  },

  appointmentsAndCrm: {
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO
    aiSchedulesAppointments: getEnvBool("AI_SCHEDULES_APPOINTMENTS", false),
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO
    calendarSystem: getEnvString("CALENDAR_SYSTEM", ""),
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO
    crmEnabled: getEnvBool("CRM_ENABLED", false),
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO
    leadsAutoEnterCrm: getEnvBool("LEADS_AUTO_ENTER_CRM", false),
  },

  data: {
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO — needs legal review before treated as final
    retentionDays: getEnvNumber("DATA_RETENTION_DAYS", 90),
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO
    storeRecordings: getEnvBool("STORE_RECORDINGS", true),
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO
    storeTranscripts: getEnvBool("STORE_TRANSCRIPTS", true),
    // ⚠️ PLACEHOLDER — CONFIRM WITH BO
    storeSummaries: getEnvBool("STORE_SUMMARIES", true),
  },
} as const;

export type PilotConfig = typeof config;
