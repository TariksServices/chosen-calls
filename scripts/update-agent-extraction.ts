/**
 * One-shot agent updater for the answer-state convention cycle
 * (2026-08-25): pushes BOTH pending agent-side changes via the API in a
 * single PATCH, avoiding the manual dashboard paste entirely:
 *
 *   1. prompt.prompt <- the repo's spoken region (extractSpokenPrompt on
 *      agent/checkmate-group/system-prompt.md), so the live prompt is
 *      byte-derived from the same source the live-agent gate checks —
 *      the hang-up rule edit ships this way.
 *   2. Appends the ANSWER-STATE CONVENTION to the 10 qualitative
 *      data-collection field descriptions (idempotent — skips fields
 *      already carrying the marker). Phones/emails/enums/booleans stay
 *      strict and are deliberately NOT touched.
 *
 * Requires ELEVENLABS_ADMIN_API_KEY (temp convai_write key — create,
 * run, delete, same ritual as the ASR keywords). After a successful run:
 * re-arm the gate on the printed new version.
 *
 * Usage: npm run update:agent-extraction
 */

import "dotenv/config";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { extractSpokenPrompt } from "../src/lib/liveAgentConsistency";

const AGENT_ID = "agent_3301kzecrhn3ea4rvtc06p89z10m";
const CONVENTION_MARKER = "ANSWER-STATE CONVENTION";
const CONVENTION =
  " ANSWER-STATE CONVENTION: If this question was never asked on the call, leave this field completely empty. " +
  "If the caller was asked and declined to answer, output exactly DECLINED. " +
  "If the caller answered but the answer does not fit the format described above, output the caller's own words verbatim (one short sentence maximum) — " +
  "never leave this field empty when the caller said anything relevant to it.";

// The qualitative lead fields only — strict fields (phones, emails,
// category/callback enums, booleans) keep their exact-output contracts.
const CONVENTION_FIELDS = [
  "buyer_preapproval_status",
  "buyer_area",
  "buyer_budget",
  "buyer_timeline",
  "buyer_financing_type",
  "buyer_specific_property_interest",
  "buyer_reason_for_calling",
  "seller_property_address",
  "seller_reason_or_timeline",
  "vendor_company",
];

async function main(): Promise<void> {
  const adminKey = process.env.ELEVENLABS_ADMIN_API_KEY?.trim() ?? "";
  if (adminKey === "") {
    console.error("ELEVENLABS_ADMIN_API_KEY is not set — create a temp convai_write key, add it to .env, re-run, then delete the key.");
    process.exit(1);
  }

  const get = await fetch(`https://api.elevenlabs.io/v1/convai/agents/${AGENT_ID}`, {
    headers: { "xi-api-key": adminKey },
  });
  if (!get.ok) throw new Error(`agent read failed: HTTP ${get.status}`);
  const agent = (await get.json()) as {
    version_id?: string;
    platform_settings?: { data_collection?: Record<string, { type?: string; description?: string }> };
  };

  const dc = agent.platform_settings?.data_collection ?? {};
  let updatedFields = 0;
  for (const field of CONVENTION_FIELDS) {
    const spec = dc[field];
    if (!spec) {
      console.warn(`field ${field} not found in data_collection — skipping`);
      continue;
    }
    if ((spec.description ?? "").includes(CONVENTION_MARKER)) continue; // idempotent
    spec.description = `${(spec.description ?? "").trim()}${CONVENTION}`;
    updatedFields += 1;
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

  console.log(`PATCH OK — descriptions updated: ${updatedFields}/${CONVENTION_FIELDS.length} (rest already current)`);
  console.log(`new version_id: ${result.version_id}`);
  console.log("NEXT: re-arm the approval gate on this version, run verify:agent, then delete the temp key.");
}

main().catch((err) => {
  console.error("update:agent-extraction failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
