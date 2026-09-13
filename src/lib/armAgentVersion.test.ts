/**
 * Tests for src/lib/armAgentVersion.ts — the only sanctioned writer of
 * businesses.approved_agent_version_id now that it is a signed field.
 *   - arming a validly-signed row writes version + a NEW signature that
 *     verifies against the updated row, in one update
 *   - an unsigned / invalid row is REFUSED (arming extends approval,
 *     never creates it)
 *   - zero or multiple matching rows refuse; a zero-row update refuses
 *   - the signature binds the version: the old signature no longer
 *     verifies once the version changed
 */

import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "./supabase";
import { computeApprovedConfigSignature, verifyBusinessSignature, type SignedBusinessRow } from "./approvedConfigSignature";
import { armApprovedAgentVersion, assertArmable, readApprovedAgentVersion } from "./armAgentVersion";

const KEY = "3f7a1c9e5b2d8460fa1b3c5d7e9f0a2b4c6d8e0f1a3b5c7d9e0f2a4b6c8d0e1f";
const AGENT = "agent_test";

function signedRow(overrides: Partial<SignedBusinessRow> = {}): SignedBusinessRow {
  const row: SignedBusinessRow = {
    business_id: "11111111-1111-4111-8111-111111111111",
    greeting: "Thank you for calling, this is an automated assistant.",
    notification_recipient_phone: "+15555550100",
    notification_recipient_email: "owner@example.com",
    notification_channels: ["sms"],
    store_transcripts: false,
    store_recordings: false,
    store_summaries: false,
    data_retention_days: 90,
    identifies_as_automated_assistant: true,
    required_automated_disclosure_phrase: "automated assistant",
    calls_recorded: false,
    recording_legal_review_confirmed: false,
    agent_id: AGENT,
    approved_agent_version_id: "agtvrsn_old",
    approved_agent_environment: "production",
    previous_approved_agent_version_id: null,
    approved_agent_version_armed_at: null,
    frontdoor_number: null,
    phone_number: "+15555550100",
    approved_config_signature: null,
    ...overrides,
  };
  if (overrides.approved_config_signature === undefined) {
    row.approved_config_signature = computeApprovedConfigSignature(row, KEY);
  }
  return row;
}

// The fake mirrors the covered-change trigger (20260825100000 +
// 20260909100000): any write to a covered column whose statement does
// NOT change the signature clears signature + signed_at. forceClear
// simulates any other DB-side rewrite of the signature after the update.
function fakeSupabase(rows: SignedBusinessRow[], opts: { updateMatches?: number; forceClear?: boolean } = {}) {
  const updates: Record<string, unknown>[] = [];
  const supabase = {
    from: (table: string) => {
      if (table !== "businesses") throw new Error("unexpected table");
      return {
        select: () => ({
          eq: async (_col: string, agentId: string) => ({
            data: rows.filter((r) => r.agent_id === agentId),
            error: null,
          }),
        }),
        update: (payload: Record<string, unknown>) => ({
          eq: (_col: string, agentId: string) => ({
            select: async () => {
              updates.push(payload);
              const matched = rows.filter((r) => r.agent_id === agentId);
              const n = opts.updateMatches ?? matched.length;
              for (const r of matched.slice(0, n)) {
                const touchesCovered = "approved_agent_version_id" in payload;
                const signatureUnchanged = payload.approved_config_signature === r.approved_config_signature;
                Object.assign(r, payload);
                if ((touchesCovered && signatureUnchanged) || opts.forceClear === true) {
                  r.approved_config_signature = null;
                }
              }
              return {
                data: matched.slice(0, n).map((r) => ({ business_id: r.business_id, approved_config_signature: r.approved_config_signature })),
                error: null,
              };
            },
          }),
        }),
      };
    },
  } as unknown as SupabaseClient<Database>;
  return { supabase, updates, rows };
}

describe("armApprovedAgentVersion", () => {
  it("writes the new version with a fresh signature that verifies, in one update", async () => {
    const row = signedRow();
    const { supabase, updates, rows } = fakeSupabase([row]);
    const result = await armApprovedAgentVersion({ supabase, agentId: AGENT, versionId: "agtvrsn_new", hmacKey: KEY });
    expect(result).toMatchObject({ outcome: "armed", businessId: row.business_id });
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ approved_agent_version_id: "agtvrsn_new" });
    expect(typeof updates[0].approved_config_signature).toBe("string");
    expect(typeof updates[0].approved_config_signed_at).toBe("string");
    expect(rows[0].approved_agent_version_id).toBe("agtvrsn_new");
    expect(verifyBusinessSignature(rows[0], KEY)).toEqual({ ok: true });
  });

  it("the version is bound: the pre-arm signature no longer verifies after the version changed", () => {
    const row = signedRow();
    const before = row.approved_config_signature;
    const changed = { ...row, approved_agent_version_id: "agtvrsn_other", approved_config_signature: before };
    expect(verifyBusinessSignature(changed, KEY)).toEqual({ ok: false, reason: "invalid" });
  });

  it("refuses an UNSIGNED row — arming never creates an approval", async () => {
    const { supabase, updates } = fakeSupabase([signedRow({ approved_config_signature: null })]);
    await expect(
      armApprovedAgentVersion({ supabase, agentId: AGENT, versionId: "agtvrsn_new", hmacKey: KEY })
    ).rejects.toThrow(/unsigned.*approve:business/s);
    expect(updates).toHaveLength(0);
  });

  it("refuses a row whose signature is INVALID (tampered or signed with another key)", async () => {
    const { supabase, updates } = fakeSupabase([signedRow({ approved_config_signature: "deadbeef" })]);
    await expect(
      armApprovedAgentVersion({ supabase, agentId: AGENT, versionId: "agtvrsn_new", hmacKey: KEY })
    ).rejects.toThrow(/invalid/);
    expect(updates).toHaveLength(0);
  });

  it("refuses when no row (or more than one) carries the agent_id", async () => {
    const none = fakeSupabase([]);
    await expect(armApprovedAgentVersion({ supabase: none.supabase, agentId: AGENT, versionId: "v", hmacKey: KEY })).rejects.toThrow(/found 0/);
    const two = fakeSupabase([signedRow(), signedRow({ business_id: "22222222-2222-4222-8222-222222222222" })]);
    await expect(armApprovedAgentVersion({ supabase: two.supabase, agentId: AGENT, versionId: "v", hmacKey: KEY })).rejects.toThrow(/found 2/);
  });

  it("refuses an empty version id and a zero-row update", async () => {
    const { supabase } = fakeSupabase([signedRow()]);
    await expect(armApprovedAgentVersion({ supabase, agentId: AGENT, versionId: "  ", hmacKey: KEY })).rejects.toThrow(/empty version_id/);
    const zero = fakeSupabase([signedRow()], { updateMatches: 0 });
    await expect(armApprovedAgentVersion({ supabase: zero.supabase, agentId: AGENT, versionId: "v", hmacKey: KEY })).rejects.toThrow(/matched 0/);
  });
});

describe("armApprovedAgentVersion — same-version re-arm (review pass 15)", () => {
  it("arming the version that is ALREADY armed writes nothing and reports already_armed — the row stays signed", async () => {
    const row = signedRow();
    const { supabase, updates, rows } = fakeSupabase([row]);
    const result = await armApprovedAgentVersion({ supabase, agentId: AGENT, versionId: "agtvrsn_old", hmacKey: KEY });
    expect(result).toEqual({ outcome: "already_armed", businessId: row.business_id });
    expect(updates).toHaveLength(0);
    expect(verifyBusinessSignature(rows[0], KEY)).toEqual({ ok: true });
  });

  it("proves the trap the no-op guards against: the fake trigger clears an identical re-signed signature", async () => {
    // Bypass the guard by writing through the fake directly, the way a
    // pre-pass-15 helper did: same version, same signature, one update.
    const row = signedRow();
    const { supabase, rows } = fakeSupabase([row]);
    await supabase
      .from("businesses")
      .update({ approved_agent_version_id: "agtvrsn_old", approved_config_signature: row.approved_config_signature, approved_config_signed_at: "x" })
      .eq("agent_id", AGENT)
      .select("business_id, approved_config_signature");
    expect(rows[0].approved_config_signature).toBeNull();
  });

  it("still refuses a same-version arm when the current signature is invalid (arming never creates approval)", async () => {
    const { supabase, updates } = fakeSupabase([signedRow({ approved_config_signature: "deadbeef" })]);
    await expect(armApprovedAgentVersion({ supabase, agentId: AGENT, versionId: "agtvrsn_old", hmacKey: KEY })).rejects.toThrow(/invalid/);
    expect(updates).toHaveLength(0);
  });

  it("refuses to report success when the row did not keep the signature it wrote — says the business is now UNSIGNED", async () => {
    const { supabase } = fakeSupabase([signedRow()], { forceClear: true });
    await expect(armApprovedAgentVersion({ supabase, agentId: AGENT, versionId: "agtvrsn_new", hmacKey: KEY })).rejects.toThrow(
      /UNSIGNED.*approve:business/s
    );
  });
});

describe("assertArmable (pre-PATCH check for the agent scripts, review pass 15)", () => {
  it("returns the approved version for a validly signed row", async () => {
    const row = signedRow();
    const { supabase } = fakeSupabase([row]);
    expect(await assertArmable({ supabase, agentId: AGENT, hmacKey: KEY })).toEqual({
      businessId: row.business_id,
      approvedVersionId: "agtvrsn_old",
    });
  });

  it("refuses unsigned and invalid rows with the same message the arm itself would give, and refuses a missing row", async () => {
    await expect(
      assertArmable({ supabase: fakeSupabase([signedRow({ approved_config_signature: null })]).supabase, agentId: AGENT, hmacKey: KEY })
    ).rejects.toThrow(/unsigned.*approve:business/s);
    await expect(
      assertArmable({ supabase: fakeSupabase([signedRow({ approved_config_signature: "deadbeef" })]).supabase, agentId: AGENT, hmacKey: KEY })
    ).rejects.toThrow(/invalid/);
    await expect(assertArmable({ supabase: fakeSupabase([]).supabase, agentId: AGENT, hmacKey: KEY })).rejects.toThrow(/found 0/);
  });
});

describe("readApprovedAgentVersion", () => {
  it("returns the armed version, and refuses when the agent_id matches no row", async () => {
    const { supabase } = fakeSupabase([signedRow()]);
    expect(await readApprovedAgentVersion(supabase, AGENT)).toBe("agtvrsn_old");
    await expect(readApprovedAgentVersion(supabase, "agent_missing")).rejects.toThrow(/found 0/);
  });
});
