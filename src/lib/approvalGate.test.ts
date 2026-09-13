import { describe, it, expect } from "vitest";
import { evaluateDeploymentApproval, PREVIOUS_VERSION_SKEW_SECONDS } from "./approvalGate";

const ARMED_AT = "2026-09-13T10:01:00.000Z";
const armedAtSecs = Date.parse(ARMED_AT) / 1000;
const biz = {
  approved_agent_version_id: "v8",
  approved_agent_environment: "production",
  previous_approved_agent_version_id: "v7",
  approved_agent_version_armed_at: ARMED_AT,
};

describe("evaluateDeploymentApproval (review pass 17, #1)", () => {
  it("accepts the approved version regardless of start time", () => {
    expect(evaluateDeploymentApproval(biz, { versionId: "v8", environment: "production", startTimeUnixSecs: null })).toEqual({ ok: true, via: "approved" });
  });

  it("accepts the PREVIOUS version for a conversation that started before the arm — the mid-call re-arm race", () => {
    expect(evaluateDeploymentApproval(biz, { versionId: "v7", environment: "production", startTimeUnixSecs: armedAtSecs - 60 })).toEqual({ ok: true, via: "previous" });
    // Small skew allowance: started "just after" the arm by the clocks still counts.
    expect(evaluateDeploymentApproval(biz, { versionId: "v7", environment: "production", startTimeUnixSecs: armedAtSecs + PREVIOUS_VERSION_SKEW_SECONDS - 1 })).toEqual({ ok: true, via: "previous" });
  });

  it("refuses the previous version for a conversation that started after the arm — that is drift, not a race", () => {
    expect(evaluateDeploymentApproval(biz, { versionId: "v7", environment: "production", startTimeUnixSecs: armedAtSecs + PREVIOUS_VERSION_SKEW_SECONDS + 1 })).toEqual({ ok: false, reason: "version" });
  });

  it("refuses the previous version with no start time, no previous recorded, no arm time, or a bad arm time", () => {
    expect(evaluateDeploymentApproval(biz, { versionId: "v7", environment: "production", startTimeUnixSecs: null })).toEqual({ ok: false, reason: "version" });
    expect(evaluateDeploymentApproval({ ...biz, previous_approved_agent_version_id: null }, { versionId: "v7", environment: "production", startTimeUnixSecs: armedAtSecs - 60 })).toEqual({ ok: false, reason: "version" });
    expect(evaluateDeploymentApproval({ ...biz, approved_agent_version_armed_at: null }, { versionId: "v7", environment: "production", startTimeUnixSecs: armedAtSecs - 60 })).toEqual({ ok: false, reason: "version" });
    expect(evaluateDeploymentApproval({ ...biz, approved_agent_version_armed_at: "garbage" }, { versionId: "v7", environment: "production", startTimeUnixSecs: armedAtSecs - 60 })).toEqual({ ok: false, reason: "version" });
    // A row without the new columns at all (older fixtures) behaves as exact-match.
    expect(evaluateDeploymentApproval({ approved_agent_version_id: "v8", approved_agent_environment: "production" }, { versionId: "v7", environment: "production", startTimeUnixSecs: armedAtSecs - 60 })).toEqual({ ok: false, reason: "version" });
  });

  it("environment must match exactly, and an unarmed business approves nothing", () => {
    expect(evaluateDeploymentApproval(biz, { versionId: "v8", environment: "staging", startTimeUnixSecs: null })).toEqual({ ok: false, reason: "environment" });
    expect(evaluateDeploymentApproval(biz, { versionId: "v8", environment: null, startTimeUnixSecs: null })).toEqual({ ok: false, reason: "environment" });
    expect(evaluateDeploymentApproval({ ...biz, approved_agent_version_id: null }, { versionId: "v8", environment: "production", startTimeUnixSecs: null })).toEqual({ ok: false, reason: "no_approval" });
    expect(evaluateDeploymentApproval(biz, { versionId: "v1", environment: "production", startTimeUnixSecs: armedAtSecs - 60 })).toEqual({ ok: false, reason: "version" });
  });
});
