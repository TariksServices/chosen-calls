/**
 * Arming the webhook approval gate — the ONE way to set
 * businesses.approved_agent_version_id (review pass 14, 2026-09-09).
 *
 * WHY THIS EXISTS: agent_id, approved_agent_version_id and
 * approved_agent_environment are now covered by the per-business
 * approved-config signature (APPROVED_CONFIG_SIGNED_FIELDS). Before,
 * a database-only writer could re-point a tenant's agent_id (routing
 * another tenant's calls into its rows and texting its still-validly-
 * signed recipients) or bless any version — the only field the gate
 * and the drift cron key on — without touching a signed column.
 * Signing them closes that; the cost is that arming a new version must
 * re-sign, i.e. needs APPROVED_CONFIG_HMAC_KEY. That is the intended
 * ceremony: "this version is approved" is exactly the assertion the
 * signature exists to carry.
 *
 * Rules every caller inherits:
 *   - Arming EXTENDS a valid approval, never creates one: a business
 *     whose current signature is missing or invalid is refused — run
 *     `npm run approve:business -- <id>` first (a human reviewing every
 *     covered value), then arm.
 *   - Version, signature and signed_at land in ONE update, so the
 *     covered-change trigger (which clears a signature that isn't
 *     replaced in the same statement) passes it through.
 *   - Exactly one row must match the agent_id; zero means the gate is
 *     still on the old version and every webhook fail-closes — never
 *     reported as success.
 *   - A raw `update businesses set approved_agent_version_id = …` now
 *     CLEARS the signature (trigger) — so the manual remedy for every
 *     script is `npm run arm:agent-version -- <agent> <version>`, which
 *     runs this function, not SQL.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "./supabase";
import {
  SIGNED_BUSINESS_SELECT,
  computeApprovedConfigSignature,
  verifyBusinessSignature,
  type SignedBusinessRow,
} from "./approvedConfigSignature";

export type ArmAgentVersionResult = { businessId: string; signedAt: string };

export function manualArmRemedy(agentId: string, versionId: string): string {
  return `npm run arm:agent-version -- ${agentId} ${versionId}`;
}

// The approved version currently armed for this agent (null = unarmed).
// Throws unless exactly one business row carries the agent_id — the
// same fail-closed stance as the arm itself.
export async function readApprovedAgentVersion(
  supabase: SupabaseClient<Database>,
  agentId: string
): Promise<string | null> {
  const { data, error } = await supabase
    .from("businesses")
    .select("approved_agent_version_id")
    .eq("agent_id", agentId);
  if (error) throw new Error(`approved-version read failed: ${error.message}`);
  if ((data?.length ?? 0) !== 1) {
    throw new Error(`expected exactly 1 business row for agent ${agentId}, found ${data?.length ?? 0} — wrong agent_id or wrong database?`);
  }
  return data![0].approved_agent_version_id;
}

export async function armApprovedAgentVersion(args: {
  supabase: SupabaseClient<Database>;
  agentId: string;
  versionId: string;
  hmacKey: string;
  now?: Date;
}): Promise<ArmAgentVersionResult> {
  const { supabase, agentId, hmacKey } = args;
  const versionId = args.versionId.trim();
  if (versionId === "") throw new Error("refusing to arm: empty version_id");

  const { data, error } = await supabase.from("businesses").select(SIGNED_BUSINESS_SELECT).eq("agent_id", agentId);
  if (error) throw new Error(`business read failed: ${error.message}`);
  if ((data?.length ?? 0) !== 1) {
    throw new Error(`expected exactly 1 business row for agent ${agentId}, found ${data?.length ?? 0} — wrong agent_id or wrong database?`);
  }
  const row = data![0] as unknown as SignedBusinessRow;

  const verdict = verifyBusinessSignature(row, hmacKey);
  if (!verdict.ok) {
    throw new Error(
      `refusing to arm: business ${row.business_id} approved-config signature is ${verdict.reason} — arming must extend a valid approval, never create one. Run: npm run approve:business -- ${row.business_id}   (then re-run the arm)`
    );
  }

  const signedAt = (args.now ?? new Date()).toISOString();
  const signature = computeApprovedConfigSignature({ ...row, approved_agent_version_id: versionId }, hmacKey);
  const { data: updated, error: updateError } = await supabase
    .from("businesses")
    .update({
      approved_agent_version_id: versionId,
      approved_config_signature: signature,
      approved_config_signed_at: signedAt,
    })
    .eq("agent_id", agentId)
    .select("business_id");
  if (updateError) throw new Error(`arm update failed: ${updateError.message}`);
  if ((updated?.length ?? 0) !== 1) {
    throw new Error(`arm update matched ${updated?.length ?? 0} business rows (expected exactly 1) — the gate is still on the previous version`);
  }
  return { businessId: row.business_id, signedAt };
}
