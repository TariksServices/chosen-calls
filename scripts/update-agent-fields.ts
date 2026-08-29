/**
 * One-shot agent updater — property requirements + caller notes fields
 * (2026-08-29, the open-house caller gap): a buyer's "3 bed, 2.5 bath" opener
 * was acknowledged on the call but captured nowhere. One PATCH:
 *
 *   1. NEW data-collection field buyer_property_requirements — the
 *      dedicated buyer qualifier (beds/baths/type/must-haves, caller's
 *      own words), carrying the ANSWER-STATE CONVENTION so
 *      not_asked/declined/verbatim all work.
 *   2. NEW data-collection field caller_notes — the general catch-all
 *      for anything volunteered that fits no other field. Deliberately
 *      NO convention: empty is the normal case and absence carries no
 *      answer-state meaning. The description explicitly forbids
 *      call-summary bloat.
 *   3. prompt.prompt <- the repo's spoken region (carries the new §4.1
 *      optional question about what kind of home they're looking for).
 *
 * Requires ELEVENLABS_ADMIN_API_KEY (temp ElevenAgents-Write key —
 * create, run, delete). After a successful run: re-arm the gate on the
 * printed new version, run verify:agent, then delete the temp key.
 *
 * Usage: npm run update:agent-fields
 */

import "dotenv/config";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { extractSpokenPrompt } from "../src/lib/liveAgentConsistency";

const AGENT_ID = "agent_3301kzecrhn3ea4rvtc06p89z10m";

const CONVENTION =
  " ANSWER-STATE CONVENTION: If this question was never asked on the call, leave this field completely empty. " +
  "If the caller was asked and declined to answer, output exactly DECLINED. " +
  "If the caller answered but the answer does not fit the format described above, output the caller's own words verbatim (one short sentence maximum) — " +
  "never leave this field empty when the caller said anything relevant to it.";

const NEW_FIELDS: Record<string, { type: string; description: string }> = {
  buyer_property_requirements: {
    type: "string",
    description:
      "What the buyer is looking for in a property — bedrooms, bathrooms, property type, " +
      "must-have features (garage, yard, single-level living) — in the caller's own words, " +
      "whether they were asked or volunteered it unprompted at any point in the call." +
      CONVENTION,
  },
  caller_notes: {
    type: "string",
    description:
      "Anything relevant the caller said that fits NO other field — a constraint, circumstance, " +
      "or request (e.g. relocating for work, needs wheelchair access, prefers evening calls). " +
      "One to three short sentences, using the caller's own words where possible. " +
      "This is NOT a summary of the call — never repeat information that belongs in another field. " +
      "Most calls have nothing that belongs here; leave it completely empty in that case.",
  },
};

async function main(): Promise<void> {
  const adminKey = process.env.ELEVENLABS_ADMIN_API_KEY?.trim() ?? "";
  if (adminKey === "") {
    console.error("ELEVENLABS_ADMIN_API_KEY is not set — create a temp ElevenAgents-Write key, add it to .env, re-run, then delete the key.");
    process.exit(1);
  }

  const get = await fetch(`https://api.elevenlabs.io/v1/convai/agents/${AGENT_ID}`, {
    headers: { "xi-api-key": adminKey },
  });
  if (!get.ok) throw new Error(`agent read failed: HTTP ${get.status}`);
  const agent = (await get.json()) as {
    platform_settings?: { data_collection?: Record<string, unknown> };
  };

  const dc = agent.platform_settings?.data_collection ?? {};

  // Tier cap: max 25 data-collection fields (hit live 2026-08-29 at
  // 24 + 2). buyer_financing_type is retired to make room — it was
  // never stored in leads, never in the SMS, never on the dashboard;
  // its only consumer is the buyer/seller signal-present list, where a
  // null is one absent signal among fifteen. Financing details a caller
  // volunteers now land in caller_notes or property_requirements.
  if (dc.buyer_financing_type !== undefined) {
    delete dc.buyer_financing_type;
    console.log("retired buyer_financing_type (unused downstream) to stay within the 25-field tier cap");
  }

  let added = 0;
  for (const [fieldId, spec] of Object.entries(NEW_FIELDS)) {
    if (dc[fieldId] !== undefined) {
      console.log(`field ${fieldId} already exists — leaving it untouched`);
      continue;
    }
    dc[fieldId] = spec;
    added += 1;
  }

  const promptFile = join(__dirname, "..", "agent", "checkmate-group", "system-prompt.md");
  const spokenPrompt = extractSpokenPrompt(readFileSync(promptFile, "utf8"));

  const patch = await fetch(`https://api.elevenlabs.io/v1/convai/agents/${AGENT_ID}`, {
    method: "PATCH",
    headers: { "xi-api-key": adminKey, "Content-Type": "application/json" },
    body: JSON.stringify({
      conversation_config: { agent: { prompt: { prompt: spokenPrompt } } },
      platform_settings: { data_collection: dc },
    }),
  });
  const result = (await patch.json()) as { version_id?: string; detail?: unknown };
  if (!patch.ok) throw new Error(`PATCH failed: ${JSON.stringify(result.detail ?? result).slice(0, 300)}`);

  console.log(`PATCH OK — new fields added: ${added}/2 (existing left untouched); prompt updated`);
  console.log(`new version_id: ${result.version_id}`);
  console.log("NEXT: re-arm the approval gate on this version, run verify:agent, then delete the temp key.");
}

main().catch((err) => {
  console.error("update:agent-fields failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
