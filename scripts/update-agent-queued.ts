/**
 * One-shot agent updater — the 2026-09-02 queued patch (ROADMAP's
 * "Queued for the NEXT agent prompt patch" list plus two field-mapping
 * fixes), all in ONE PATCH:
 *
 *   1. prompt.prompt <- the repo's spoken region (carries the two new
 *      rules: Section 7a's repeated-off-task-requests wrap-up and
 *      Section 6's re-ask-after-a-deflection rule).
 *   2. asr.keywords += the Maryland market + lead-source phrases
 *      (existing keywords kept; duplicates skipped).
 *   3. buyer_property_requirements description now FORBIDS restating
 *      budget or area (observed live: "two-bedroom, two-bathroom
 *      apartment in Maryland" while buyer_area = "Maryland").
 *   4. caller_notes description now names the fields it must never
 *      repeat, instead of a generic "another field".
 *
 * Requires ELEVENLABS_ADMIN_API_KEY (temp ElevenAgents-Write key —
 * create, run, delete). After a successful run: re-arm the gate on the
 * printed new version, run verify:agent, then delete the temp key.
 *
 * Usage: npm run update:agent-queued
 */

import "dotenv/config";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { extractSpokenPrompt } from "../src/lib/liveAgentConsistency";

const AGENT_ID = "agent_3301kzecrhn3ea4rvtc06p89z10m";

const NEW_KEYWORDS = [
  // Maryland market (the prospecting target since 2026-08-29)
  "Maryland",
  "Hanover",
  "Severn",
  "Odenton",
  "Crofton",
  "Glen Burnie",
  "Columbia",
  "Annapolis",
  "Pasadena",
  "Elkridge",
  "Jessup",
  "Laurel",
  "Anne Arundel",
  "Howard County",
  "Baltimore",
  // Lead-source phrases (every test caller says one of these)
  "saw an ad",
  "Zillow",
  "Google",
];

const PROPERTY_REQUIREMENTS_DESCRIPTION =
  "What the buyer is looking for in a property — bedrooms, bathrooms, property type, " +
  "must-have features (garage, yard, single-level living) — in the caller's own words, " +
  "whether they were asked or volunteered it unprompted at any point in the call. " +
  "NEVER include the price range, budget, or any area/city/state here — price belongs ONLY in " +
  "buyer_budget and location ONLY in buyer_area, even when the caller said them in the same sentence." +
  " ANSWER-STATE CONVENTION: If this question was never asked on the call, leave this field completely empty. " +
  "If the caller was asked and declined to answer, output exactly DECLINED. " +
  "If the caller answered but the answer does not fit the format described above, output the caller's own words verbatim (one short sentence maximum) — " +
  "never leave this field empty when the caller said anything relevant to it.";

const CALLER_NOTES_DESCRIPTION =
  "Anything relevant the caller said that fits NO other field — a constraint, circumstance, " +
  "or request (e.g. relocating for work, needs wheelchair access, prefers evening calls). " +
  "One to three short sentences, using the caller's own words where possible. " +
  "This is NOT a summary of the call — never repeat the caller's name, phone number, budget, " +
  "area, property requirements, timeline, or preapproval status here; those live in their own fields. " +
  "Most calls have nothing that belongs here; leave it completely empty in that case.";

async function main(): Promise<void> {
  const adminKey = process.env.ELEVENLABS_ADMIN_API_KEY?.trim() ?? "";
  if (adminKey === "") {
    console.error(
      "ELEVENLABS_ADMIN_API_KEY is not set — create a temp ElevenAgents-Write key, add it to .env, re-run, then delete the key."
    );
    process.exit(1);
  }

  const get = await fetch(`https://api.elevenlabs.io/v1/convai/agents/${AGENT_ID}`, {
    headers: { "xi-api-key": adminKey },
  });
  if (!get.ok) throw new Error(`agent read failed: HTTP ${get.status}`);
  const agent = (await get.json()) as {
    conversation_config?: { asr?: { keywords?: string[] } };
    platform_settings?: { data_collection?: Record<string, { type?: string; description?: string }> };
  };

  // ASR keywords: merge, preserving everything already there.
  const asr = agent.conversation_config?.asr ?? {};
  const existing = Array.isArray(asr.keywords) ? asr.keywords : [];
  const have = new Set(existing.map((k) => k.toLowerCase()));
  const added = NEW_KEYWORDS.filter((k) => !have.has(k.toLowerCase()));
  const keywords = [...existing, ...added];

  // Field descriptions: edit in place, everything else untouched.
  const dc = agent.platform_settings?.data_collection ?? {};
  const fieldEdits: string[] = [];
  if (dc.buyer_property_requirements !== undefined) {
    dc.buyer_property_requirements.description = PROPERTY_REQUIREMENTS_DESCRIPTION;
    fieldEdits.push("buyer_property_requirements");
  }
  if (dc.caller_notes !== undefined) {
    dc.caller_notes.description = CALLER_NOTES_DESCRIPTION;
    fieldEdits.push("caller_notes");
  }
  if (fieldEdits.length !== 2) {
    throw new Error(
      `expected both buyer_property_requirements and caller_notes to exist in data_collection; found only [${fieldEdits.join(", ")}] — refusing to PATCH a surprising field set`
    );
  }

  // Throws on marker drift or an empty region — never PATCHes "" live.
  const promptFile = join(__dirname, "..", "agent", "checkmate-group", "system-prompt.md");
  const spokenPrompt = extractSpokenPrompt(readFileSync(promptFile, "utf8"));

  const patch = await fetch(`https://api.elevenlabs.io/v1/convai/agents/${AGENT_ID}`, {
    method: "PATCH",
    headers: { "xi-api-key": adminKey, "Content-Type": "application/json" },
    body: JSON.stringify({
      conversation_config: {
        agent: { prompt: { prompt: spokenPrompt } },
        asr: { ...asr, keywords },
      },
      platform_settings: { data_collection: dc },
    }),
  });
  const result = (await patch.json()) as { version_id?: string; detail?: unknown };
  if (!patch.ok) throw new Error(`PATCH failed: ${JSON.stringify(result.detail ?? result).slice(0, 300)}`);

  console.log(`PATCH OK — prompt updated; keywords added: ${added.length} (total ${keywords.length}); descriptions updated: ${fieldEdits.join(", ")}`);
  console.log(`new version_id: ${result.version_id}`);
  console.log("NEXT: re-arm the approval gate on this version, run verify:agent, then delete the temp key.");
}

main().catch((err) => {
  console.error("update:agent-queued failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
