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
 *     covered value), then arm. assertArmable() exposes the same check
 *     for scripts to run BEFORE they patch the live agent, so a PATCH
 *     can never land on a tenant whose arm would then be refused.
 *   - Version, signature and signed_at land in ONE update, so the
 *     covered-change trigger (which clears a signature that isn't
 *     replaced in the same statement) passes it through.
 *   - Arming the version that is ALREADY armed writes nothing (review
 *     pass 15, 2026-09-10). The recomputed signature would be identical
 *     to the stored one, and the trigger — which fires on any write to
 *     the version column and only asks "did the signature change?" —
 *     would clear it, leaving the business UNSIGNED and fail-closed
 *     while the caller printed success. Proven on the live database
 *     with a rolled-back probe. Belt and braces: the update also reads
 *     the signature back and refuses to report success unless it is
 *     the one that was written.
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

export type ArmAgentVersionResult =
  | { outcome: "armed"; businessId: string; signedAt: string }
  // The row was already armed on this exact version with a valid
  // signature — nothing was written (see header). Success, not an error.
  | { outcome: "already_armed"; businessId: string };

export function manualArmRemedy(agentId: string, versionId: string): string {
  return `npm run arm:agent-version -- ${agentId} ${versionId}`;
}

// One line for scripts to print after arming — so every caller reports
// the no-write case the same honest way instead of claiming "re-signed".
export function describeArmResult(result: ArmAgentVersionResult, agentId: string, versionId: string): string {
  return result.outcome === "armed"
    ? `webhook gate armed (re-signed) on business ${result.businessId}: ${agentId} -> ${versionId} (signed at ${result.signedAt})`
    : `webhook gate already armed on business ${result.businessId}: ${agentId} -> ${versionId} (signature valid, nothing written)`;
}

async function loadSignedRow(supabase: SupabaseClient<Database>, agentId: string): Promise<SignedBusinessRow> {
  const { data, error } = await supabase.from("businesses").select(SIGNED_BUSINESS_SELECT).eq("agent_id", agentId);
  if (error) throw new Error(`business read failed: ${error.message}`);
  if ((data?.length ?? 0) !== 1) {
    throw new Error(`expected exactly 1 business row for agent ${agentId}, found ${data?.length ?? 0} — wrong agent_id or wrong database?`);
  }
  return data![0] as unknown as SignedBusinessRow;
}

function refuseUnlessSigned(row: SignedBusinessRow, hmacKey: string): void {
  const verdict = verifyBusinessSignature(row, hmacKey);
  if (!verdict.ok) {
    throw new Error(
      `refusing to arm: business ${row.business_id} approved-config signature is ${verdict.reason} — arming must extend a valid approval, never create one. Run: npm run approve:business -- ${row.business_id}   (then re-run the arm)`
    );
  }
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

// Pre-flight for scripts that PATCH the live agent and then arm the new
// version (review pass 15): the exact refusal armApprovedAgentVersion
// would raise AFTER the patch, raised BEFORE it instead — so a business
// whose signature is unsigned/invalid never ends up with a live agent on
// a new version and a gate stuck on the old one. Returns the currently
// approved version so the caller's drift guard (live === approved) can
// use the same read.
export async function assertArmable(args: {
  supabase: SupabaseClient<Database>;
  agentId: string;
  hmacKey: string;
}): Promise<{ businessId: string; approvedVersionId: string | null }> {
  const row = await loadSignedRow(args.supabase, args.agentId);
  refuseUnlessSigned(row, args.hmacKey);
  return { businessId: row.business_id, approvedVersionId: row.approved_agent_version_id };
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

  const row = await loadSignedRow(supabase, agentId);
  refuseUnlessSigned(row, hmacKey);

  if (row.approved_agent_version_id === versionId) {
    // Already armed on this version under a valid signature. Writing the
    // (identical) signature again would make the covered-change trigger
    // clear it — see header. Nothing to do, and saying so is the truth.
    return { outcome: "already_armed", businessId: row.business_id };
  }

  const signedAt = (args.now ?? new Date()).toISOString();
  // The version being replaced stays accepted for conversations that
  // started before this instant (src/lib/approvalGate.ts, review pass
  // 17 #1). Both fields are signed, so they travel in this same update.
  const next: SignedBusinessRow = {
    ...row,
    approved_agent_version_id: versionId,
    previous_approved_agent_version_id: row.approved_agent_version_id,
    approved_agent_version_armed_at: signedAt,
  };
  const signature = computeApprovedConfigSignature(next, hmacKey);
  const { data: updated, error: updateError } = await supabase
    .from("businesses")
    .update({
      approved_agent_version_id: versionId,
      previous_approved_agent_version_id: row.approved_agent_version_id,
      approved_agent_version_armed_at: signedAt,
      approved_config_signature: signature,
      approved_config_signed_at: signedAt,
    })
    .eq("agent_id", agentId)
    .select("business_id, approved_config_signature");
  if (updateError) throw new Error(`arm update failed: ${updateError.message}`);
  if ((updated?.length ?? 0) !== 1) {
    throw new Error(`arm update matched ${updated?.length ?? 0} business rows (expected exactly 1) — the gate is still on the previous version`);
  }
  const stored = (updated![0] as { approved_config_signature: string | null }).approved_config_signature;
  if (stored !== signature) {
    // The write happened but the row did not keep the signature we sent
    // (the covered-change trigger cleared it, or something else rewrote
    // it). The business is now UNSIGNED: every webhook for it
    // fail-closes until a human re-approves. Never report this as armed.
    throw new Error(
      `arm update was accepted but business ${row.business_id} did not keep the new signature (stored: ${stored === null ? "NULL" : "different value"}) — the business is now UNSIGNED and fail-closed. Run: npm run approve:business -- ${row.business_id}`
    );
  }
  return { outcome: "armed", businessId: row.business_id, signedAt };
}
