/**
 * Deployment-approval gate (review pass 17, 2026-09-13, finding 1) —
 * the ONE rule the webhook route and the reconciliation replay both
 * apply to a conversation's version_id/environment.
 *
 * Before: exact match against approved_agent_version_id. Arming a new
 * version while a call was in progress lost that call deterministically:
 * ElevenLabs stamps the conversation with the version that answered it,
 * the webhook arrived carrying the OLD version, the gate refused it
 * (403), the replay skipped it as unapproved, and nothing could ever
 * approve two versions at once.
 *
 * Now: the row also carries previous_approved_agent_version_id and
 * approved_agent_version_armed_at (both SIGNED — src/lib/armAgentVersion.ts
 * writes them in the same update as the version). A conversation
 * carrying the PREVIOUS version is accepted only if it STARTED before
 * the arm (plus a small skew allowance): it was answered by config that
 * was approved at the time. A conversation that started after the arm
 * on the old version is not a race, it is drift, and stays refused.
 * Environment must always match exactly. No start time => exact match
 * only.
 */

export const PREVIOUS_VERSION_SKEW_SECONDS = 120;

export type ApprovalGateBusiness = {
  approved_agent_version_id: string | null;
  approved_agent_environment: string | null;
  previous_approved_agent_version_id?: string | null;
  approved_agent_version_armed_at?: string | null;
};

export type ApprovalGateConversation = {
  versionId: string | null;
  environment: string | null;
  startTimeUnixSecs: number | null;
};

export type ApprovalGateVerdict =
  | { ok: true; via: "approved" | "previous" }
  | { ok: false; reason: "no_approval" | "environment" | "version" };

export function evaluateDeploymentApproval(
  business: ApprovalGateBusiness,
  conversation: ApprovalGateConversation
): ApprovalGateVerdict {
  if (business.approved_agent_version_id === null || business.approved_agent_environment === null) {
    return { ok: false, reason: "no_approval" };
  }
  if (conversation.environment === null || conversation.environment !== business.approved_agent_environment) {
    return { ok: false, reason: "environment" };
  }
  if (conversation.versionId === null) return { ok: false, reason: "version" };
  if (conversation.versionId === business.approved_agent_version_id) return { ok: true, via: "approved" };

  const previous = business.previous_approved_agent_version_id ?? null;
  const armedAtRaw = business.approved_agent_version_armed_at ?? null;
  if (previous === null || armedAtRaw === null || conversation.versionId !== previous) {
    return { ok: false, reason: "version" };
  }
  const armedAtMs = Date.parse(armedAtRaw);
  if (!Number.isFinite(armedAtMs) || conversation.startTimeUnixSecs === null) {
    return { ok: false, reason: "version" };
  }
  const startedBeforeArm = conversation.startTimeUnixSecs * 1000 < armedAtMs + PREVIOUS_VERSION_SKEW_SECONDS * 1000;
  return startedBeforeArm ? { ok: true, via: "previous" } : { ok: false, reason: "version" };
}
