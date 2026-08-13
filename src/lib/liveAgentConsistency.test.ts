import { describe, it, expect } from "vitest";
import { evaluateLiveAgent, extractSpokenPrompt, significantLines } from "./liveAgentConsistency";

const APPROVED_VERSION = "agtvrsn_approved";
const PROMPT = "## 1. Identity\nYou are the assistant.\n## 2. Rules\nBe honest.";

function liveAgent(overrides: {
  version_id?: unknown;
  prompt?: unknown;
  first_message?: unknown;
  privacy?: Record<string, unknown> | null;
}): Record<string, unknown> {
  return {
    version_id: overrides.version_id !== undefined ? overrides.version_id : APPROVED_VERSION,
    conversation_config: {
      agent: {
        first_message:
          overrides.first_message !== undefined
            ? overrides.first_message
            : "Thank you for calling, this is an automated assistant.",
        prompt: { prompt: overrides.prompt !== undefined ? overrides.prompt : PROMPT },
      },
    },
    platform_settings: {
      privacy:
        overrides.privacy !== undefined
          ? overrides.privacy
          : { record_voice: false, retention_days: 90 },
    },
  };
}

const baseInputs = {
  approvedVersionId: APPROVED_VERSION,
  requiredDisclosurePhrase: "automated assistant",
  callsRecorded: false,
  dataRetentionDays: 90,
  repoSpokenPrompt: PROMPT,
};

describe("evaluateLiveAgent", () => {
  it("passes a fully consistent agent", () => {
    expect(evaluateLiveAgent({ ...baseInputs, agent: liveAgent({}) })).toEqual([]);
  });

  it("blank-line differences in the prompt are insignificant (the ElevenLabs editor strips them)", () => {
    const stripped = PROMPT.split("\n").filter((l) => l.trim() !== "").join("\n");
    const padded = PROMPT.split("\n").join("\n\n");
    expect(evaluateLiveAgent({ ...baseInputs, agent: liveAgent({ prompt: stripped }) })).toEqual([]);
    expect(evaluateLiveAgent({ ...baseInputs, agent: liveAgent({ prompt: padded }) })).toEqual([]);
  });

  it("flags a live version that is not the armed approved version, and an unarmed gate", () => {
    const wrongVersion = evaluateLiveAgent({ ...baseInputs, agent: liveAgent({ version_id: "agtvrsn_other" }) });
    expect(wrongVersion.join("\n")).toContain("NOT the approved version");
    const unarmed = evaluateLiveAgent({ ...baseInputs, approvedVersionId: null, agent: liveAgent({}) });
    expect(unarmed.join("\n")).toContain("gate is not armed");
  });

  it("flags real prompt content differences", () => {
    const changed = PROMPT.replace("Be honest.", "Improvise freely.");
    const problems = evaluateLiveAgent({ ...baseInputs, agent: liveAgent({ prompt: changed }) });
    expect(problems.join("\n")).toContain("differs from the repo spoken region");
  });

  it("flags a first_message missing the disclosure phrase", () => {
    const problems = evaluateLiveAgent({
      ...baseInputs,
      agent: liveAgent({ first_message: "Hello, how can I help?" }),
    });
    expect(problems.join("\n")).toContain("required disclosure phrase");
  });

  it("flags platform recording on while the approved policy is recording off (audit #1's live finding)", () => {
    const problems = evaluateLiveAgent({
      ...baseInputs,
      agent: liveAgent({ privacy: { record_voice: true, retention_days: -1 } }),
    });
    const joined = problems.join("\n");
    expect(joined).toContain("record_voice is true but the approved recording policy is false");
    expect(joined).toContain("retention_days is -1 (keep forever)");
  });

  it("flags retention exceeding the approved policy, and missing privacy settings entirely", () => {
    const tooLong = evaluateLiveAgent({
      ...baseInputs,
      agent: liveAgent({ privacy: { record_voice: false, retention_days: 365 } }),
    });
    expect(tooLong.join("\n")).toContain("exceeds the approved retention policy");
    const missing = evaluateLiveAgent({ ...baseInputs, agent: liveAgent({ privacy: null }) });
    expect(missing.join("\n")).toContain("recording state unverifiable");
  });
});

describe("extractSpokenPrompt", () => {
  it("keeps only the marker-bounded region and strips single- and multi-line comments", () => {
    const md = [
      "# Maintainer header",
      "<!-- spoken-prompt:start -->",
      "Spoken line one.",
      "<!-- faq-topic: hours -->",
      "FAQ answer stays.",
      "<!-- a comment",
      "spanning lines -->",
      "Spoken line two.",
      "<!-- spoken-prompt:end -->",
      "Maintainer notes below.",
    ].join("\n");
    const extracted = extractSpokenPrompt(md);
    expect(significantLines(extracted)).toEqual(["Spoken line one.", "FAQ answer stays.", "Spoken line two."]);
  });

  it("a prose MENTION of the marker text does not terminate the region (the old sed bug)", () => {
    const md = [
      "<!-- spoken-prompt:start -->",
      "This line mentions spoken-prompt:end in prose.",
      "Still inside.",
      "<!-- spoken-prompt:end -->",
    ].join("\n");
    expect(significantLines(extractSpokenPrompt(md))).toEqual([
      "This line mentions spoken-prompt:end in prose.",
      "Still inside.",
    ]);
  });
});
