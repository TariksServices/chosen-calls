import { describe, it, expect, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  compareBusinessRowToApprovedConfig,
  checkConfigDbConsistency,
  type ApprovedBusinessConfig,
  type BusinessRowForConsistency,
} from "./configDbConsistency";
import type { Database } from "./supabase";

const APPROVED: ApprovedBusinessConfig = {
  greeting: "Thank you for calling Checkmate Group, this is an automated assistant. How can I help you today?",
  notificationRecipientPhone: "+15555550142",
  notificationRecipientEmail: "bo@example.com",
  notificationChannels: ["sms"],
  storeTranscripts: true,
  storeRecordings: false,
  storeSummaries: true,
  dataRetentionDays: 90,
};

function matchingRow(overrides: Partial<BusinessRowForConsistency> = {}): BusinessRowForConsistency {
  return {
    business_id: "b-1",
    greeting: APPROVED.greeting,
    notification_recipient_phone: APPROVED.notificationRecipientPhone,
    notification_recipient_email: APPROVED.notificationRecipientEmail,
    notification_channels: [...APPROVED.notificationChannels],
    store_transcripts: APPROVED.storeTranscripts,
    store_recordings: APPROVED.storeRecordings,
    store_summaries: APPROVED.storeSummaries,
    data_retention_days: APPROVED.dataRetentionDays,
    ...overrides,
  };
}

describe("compareBusinessRowToApprovedConfig", () => {
  it("returns no mismatches for an identical row", () => {
    expect(compareBusinessRowToApprovedConfig(matchingRow(), APPROVED)).toEqual([]);
  });

  it("flags every diverging field by name — recipients, storage, greeting", () => {
    const mismatches = compareBusinessRowToApprovedConfig(
      matchingRow({
        greeting: "Hello from a drifted greeting.",
        notification_recipient_phone: "+15555550100",
        store_transcripts: false,
      }),
      APPROVED
    );
    expect(mismatches.length).toBe(3);
    expect(mismatches.join("\n")).toContain("greeting");
    expect(mismatches.join("\n")).toContain("notification_recipient_phone");
    expect(mismatches.join("\n")).toContain("store_transcripts");
  });

  it("treats channel order as irrelevant, but a real channel difference as a mismatch", () => {
    const reordered = compareBusinessRowToApprovedConfig(
      matchingRow({ notification_channels: [...APPROVED.notificationChannels].reverse() }),
      { ...APPROVED, notificationChannels: ["email", "sms"] }
    );
    // db has [sms] vs approved [email,sms] — mismatch
    expect(reordered.length).toBe(1);

    const sameSet = compareBusinessRowToApprovedConfig(
      matchingRow({ notification_channels: ["email", "sms"] }),
      { ...APPROVED, notificationChannels: ["sms", "email"] }
    );
    expect(sameSet).toEqual([]);
  });

  it("a null database field never silently equals an approved non-null value", () => {
    const mismatches = compareBusinessRowToApprovedConfig(
      matchingRow({ notification_recipient_email: null, store_summaries: null }),
      APPROVED
    );
    expect(mismatches.length).toBe(2);
  });

  it("flags a drifted or null retention period — purge runs off the DB column, legal review off the env value", () => {
    const drifted = compareBusinessRowToApprovedConfig(matchingRow({ data_retention_days: 365 }), APPROVED);
    expect(drifted.length).toBe(1);
    expect(drifted[0]).toContain("data_retention_days");
    const nulled = compareBusinessRowToApprovedConfig(matchingRow({ data_retention_days: null }), APPROVED);
    expect(nulled.length).toBe(1);
  });
});

function makeSupabase(rows: unknown[] | null, error: { message: string } | null = null) {
  return {
    from: vi.fn(() => ({
      select: () => ({
        limit: async () => ({ data: rows, error }),
      }),
    })),
  } as unknown as SupabaseClient<Database>;
}

describe("checkConfigDbConsistency", () => {
  it("ok for a single matching row", async () => {
    expect(await checkConfigDbConsistency(makeSupabase([matchingRow()]), APPROVED)).toEqual({ status: "ok" });
  });

  it("mismatch with named fields for a diverged row", async () => {
    const result = await checkConfigDbConsistency(
      makeSupabase([matchingRow({ notification_recipient_phone: "+15555550100" })]),
      APPROVED
    );
    expect(result.status).toBe("mismatch");
    if (result.status === "mismatch") {
      expect(result.mismatches[0]).toContain("notification_recipient_phone");
    }
  });

  it("errors (never guesses) on zero rows, multiple rows, or a query failure", async () => {
    expect((await checkConfigDbConsistency(makeSupabase([]), APPROVED)).status).toBe("error");
    expect(
      (await checkConfigDbConsistency(makeSupabase([matchingRow(), matchingRow({ business_id: "b-2" })]), APPROVED))
        .status
    ).toBe("error");
    expect((await checkConfigDbConsistency(makeSupabase(null, { message: "boom" }), APPROVED)).status).toBe("error");
  });
});