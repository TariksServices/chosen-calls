/**
 * One-shot agent updater — renter rule for the caller_category
 * EXTRACTION field (2026-09-02, the missing half of rental option b):
 * Section 4.8's spoken path fired correctly on the live test call, but
 * post-call extraction classified the renter as "buyer" because the
 * caller_category data-collection description had no renter rule — the
 * extraction model never reads the spoken prompt. One PATCH, data
 * collection only.
 *
 * Requires ELEVENLABS_ADMIN_API_KEY (temp ElevenAgents-Write key).
 * After: re-arm the gate on the printed version, run verify:agent,
 * then delete the temp key.
 *
 * Usage: npm run update:agent-rentercategory
 */

import "dotenv/config";

const AGENT_ID = "agent_3301kzecrhn3ea4rvtc06p89z10m";

const RENTER_RULE =
  " RENTER RULE: a caller looking to RENT — a home, apartment, or room — is unclear, NEVER buyer; " +
  "buyer means looking to BUY. This holds even when the renter names an area, a budget, or a move-in " +
  "timeline: rental details belong in caller_summary (and caller_notes when they fit no other field), " +
  "never in buyer_* fields.";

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
    platform_settings?: { data_collection?: Record<string, { description?: string }> };
  };

  const dc = agent.platform_settings?.data_collection ?? {};
  const category = dc.caller_category;
  if (category?.description === undefined) {
    throw new Error("caller_category field not found in data_collection — refusing to PATCH a surprising field set");
  }
  if (category.description.includes("RENTER RULE")) {
    console.log("caller_category already carries the RENTER RULE — nothing to do");
    return;
  }
  category.description = category.description + RENTER_RULE;

  const patch = await fetch(`https://api.elevenlabs.io/v1/convai/agents/${AGENT_ID}`, {
    method: "PATCH",
    headers: { "xi-api-key": adminKey, "Content-Type": "application/json" },
    body: JSON.stringify({ platform_settings: { data_collection: dc } }),
  });
  const result = (await patch.json()) as { version_id?: string; detail?: unknown };
  if (!patch.ok) throw new Error(`PATCH failed: ${JSON.stringify(result.detail ?? result).slice(0, 300)}`);

  console.log("PATCH OK — caller_category description now carries the RENTER RULE");
  console.log(`new version_id: ${result.version_id}`);
  console.log("NEXT: re-arm the approval gate on this version, run verify:agent, then delete the temp key.");
}

main().catch((err) => {
  console.error("update:agent-rentercategory failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
