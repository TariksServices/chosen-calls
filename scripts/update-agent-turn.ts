/**
 * Turn-taking patch, BOTH agents (2026-09-07): turn_eagerness
 * "normal" -> "patient".
 *
 * WHY: on Sabrina's first test call the agent prompted three times in
 * seven seconds while the caller hesitated ("Um..." at 0:42 drew an
 * immediate re-prompt at 0:43, another at 0:49, talking over the
 * caller both times). The turn model (turn_v3) was treating a filler
 * as a COMPLETED turn and handing the agent the floor. ElevenLabs'
 * own docs recommend "patient" eagerness precisely for agents
 * collecting structured information (names, phone numbers) — ours in
 * a nutshell. turn_timeout stays 7s; this changes how eagerly a
 * PAUSE/filler is treated as end-of-turn, not the hard silence
 * timeout. The demo agent has the identical setting (Sabrina's config
 * was copied from it), so both agents are patched — the demo's
 * fast-answering operator just never triggered it.
 *
 * Pattern per agent: fetch turn object whole, change one field, send
 * back whole (sibling settings preserved — same discipline as
 * update-agent-limits.ts). Any agent PATCH creates a new version, so
 * this script auto re-arms each business's approved_agent_version_id
 * (same reasoning as agent-daily-limit.ts) — prompts are untouched,
 * so verify:agent must still PASS afterward on the new versions.
 *
 * Requires ELEVENLABS_ADMIN_API_KEY (temp ElevenAgents-Write key —
 * create, run, delete). After: npm run verify:agent, delete the key.
 *
 * Usage: npx tsx scripts/update-agent-turn.ts
 */

import "dotenv/config";

const AGENTS = [
  { id: "agent_3301kzecrhn3ea4rvtc06p89z10m", label: "demo (Harborview)" },
  { id: "agent_8101m1y03f22fnwb4q5z5vjpa7vm", label: "Sabrina" },
] as const;

async function main(): Promise<void> {
  const adminKey = process.env.ELEVENLABS_ADMIN_API_KEY?.trim() ?? "";
  if (adminKey === "") {
    console.error("ELEVENLABS_ADMIN_API_KEY is not set — create a temp ElevenAgents-Write key, add it to .env, re-run, then delete the key.");
    process.exit(1);
  }

  const armUpdates: { agentId: string; versionId: string }[] = [];
  for (const { id, label } of AGENTS) {
    const get = await fetch(`https://api.elevenlabs.io/v1/convai/agents/${id}`, {
      headers: { "xi-api-key": adminKey },
    });
    if (!get.ok) throw new Error(`${label}: agent read failed: HTTP ${get.status}`);
    const agent = (await get.json()) as { conversation_config?: { turn?: Record<string, unknown> } };
    const turn = agent.conversation_config?.turn;
    if (!turn) throw new Error(`${label}: conversation_config.turn missing`);
    const before = turn.turn_eagerness;
    turn.turn_eagerness = "patient";

    const patch = await fetch(`https://api.elevenlabs.io/v1/convai/agents/${id}`, {
      method: "PATCH",
      headers: { "xi-api-key": adminKey, "Content-Type": "application/json" },
      body: JSON.stringify({ conversation_config: { turn } }),
    });
    const result = (await patch.json()) as { version_id?: string; detail?: unknown };
    if (!patch.ok) throw new Error(`${label}: PATCH failed: ${JSON.stringify(result.detail ?? result).slice(0, 300)}`);
    const versionId = String(result.version_id ?? "");
    console.log(`${label}: turn_eagerness ${String(before)} -> patient | new version: ${versionId}`);
    if (versionId === "") {
      console.error(`${label}: no version_id in response — re-arm this agent's gate manually.`);
      continue;
    }
    armUpdates.push({ agentId: id, versionId });
  }

  // Re-arm the webhook gates (dynamic import AFTER the patches, so a
  // Supabase env problem can never block the agent fix itself).
  try {
    const { supabase } = await import("../src/lib/supabase");
    for (const { agentId, versionId } of armUpdates) {
      const { data, error } = await supabase
        .from("businesses")
        .update({ approved_agent_version_id: versionId })
        .eq("agent_id", agentId)
        .select("business_id");
      if (error) throw new Error(`${agentId}: ${error.message}`);
      console.log(`gate re-armed on ${data?.length ?? 0} business row(s): ${agentId} -> ${versionId}`);
    }
  } catch (err) {
    console.error(`gate re-arm FAILED (${err instanceof Error ? err.message : String(err)}) — update businesses.approved_agent_version_id manually before the next real call.`);
    process.exitCode = 1;
  }
  console.log("NEXT: npm run verify:agent (both must PASS), then delete the temp key.");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
