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
 * DRIFT GUARD (review pass 13, 2026-09-08): re-arming blesses the
 * ENTIRE live config at the new version, so an agent is only patched
 * (and armed) when its live version BEFORE the patch equals the
 * approved version. A drifted agent is REFUSED entirely — this is a
 * tuning script, not an emergency one; review the drift (npm run
 * verify:agent), re-approve, then re-run.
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

  // Drift guard: the approved versions are read up front — if Supabase
  // is unreachable, this script refuses to run at all (unlike the
  // emergency kill switch, nothing here is urgent enough to fly blind).
  const { supabase } = await import("../src/lib/supabase");
  // Arming re-signs the row (approved_agent_version_id is a signed field
  // since review pass 14); the key is resolved BEFORE any PATCH so a
  // missing key refuses here, never after an agent has changed. Review
  // pass 15: EVERY agent's row must also carry a valid signature before
  // ANY agent is patched — an unsigned/invalid row would make its
  // post-PATCH arm refuse, stranding that live agent on a new version
  // with the gate stuck on the old one.
  const { assertArmable, armApprovedAgentVersion, describeArmResult, manualArmRemedy } = await import("../src/lib/armAgentVersion");
  const { getOperatorScriptHmacKey } = await import("../src/lib/approvedConfigSignature");
  const hmacKey = getOperatorScriptHmacKey();
  const approvedByAgent = new Map<string, string | null>();
  for (const { id, label } of AGENTS) {
    try {
      const { approvedVersionId } = await assertArmable({ supabase, agentId: id, hmacKey });
      approvedByAgent.set(id, approvedVersionId);
    } catch (err) {
      throw new Error(`${label}: REFUSED before any PATCH — ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
  }

  for (const { id, label } of AGENTS) {
    const get = await fetch(`https://api.elevenlabs.io/v1/convai/agents/${id}`, {
      headers: { "xi-api-key": adminKey },
    });
    if (!get.ok) throw new Error(`${label}: agent read failed: HTTP ${get.status}`);
    const agent = (await get.json()) as {
      version_id?: string;
      conversation_config?: { turn?: Record<string, unknown> };
    };
    const liveVersion = typeof agent.version_id === "string" ? agent.version_id : null;
    const approvedVersion = approvedByAgent.get(id);
    if (approvedVersion === undefined) throw new Error(`${label}: no business row found for this agent_id — wrong database?`);
    if (liveVersion === null || liveVersion !== approvedVersion) {
      throw new Error(
        `${label}: REFUSED — live version ${String(liveVersion)} is not the approved version ${String(approvedVersion)}; the live config contains unapproved changes. Run npm run verify:agent, resolve the drift, then re-run.`
      );
    }
    const turn = agent.conversation_config?.turn;
    if (!turn) throw new Error(`${label}: conversation_config.turn missing`);
    const before = turn.turn_eagerness;
    turn.turn_eagerness = "patient";

    const patch = await fetch(`https://api.elevenlabs.io/v1/convai/agents/${id}`, {
      method: "PATCH",
      headers: { "xi-api-key": adminKey, "Content-Type": "application/json" },
      body: JSON.stringify({ conversation_config: { turn } }),
    });
    // Status first, then body (review pass 17, #13): a 2xx with an
    // unparseable body must not throw past the arm below.
    const rawBody = await patch.text();
    if (!patch.ok) throw new Error(`${label}: PATCH failed: HTTP ${patch.status} ${rawBody.slice(0, 300)}`);
    let result: { version_id?: string };
    try {
      result = JSON.parse(rawBody) as { version_id?: string };
    } catch {
      result = {};
    }
    const versionId = String(result.version_id ?? "");
    console.log(`${label}: turn_eagerness ${String(before)} -> patient | new version: ${versionId}`);
    if (versionId === "") {
      console.error(`${label}: no version_id in response — re-arm this agent's gate manually:`);
      console.error(`  ${manualArmRemedy(id, "<new version>")}`);
      process.exitCode = 1;
      continue;
    }
    // Arm IMMEDIATELY after this agent's PATCH (review pass 16, #6): a
    // later agent's read/compare/PATCH throwing must never leave this
    // one live on a new version with the gate on the old one and no
    // remedy printed.
    try {
      const armed = await armApprovedAgentVersion({ supabase, agentId: id, versionId, hmacKey });
      console.log(describeArmResult(armed, id, versionId));
    } catch (err) {
      console.error(`${label}: gate re-arm FAILED (${err instanceof Error ? err.message : String(err)}) — fail-closed on the previous version. Arm manually once verify:agent passes:`);
      console.error(`  ${manualArmRemedy(id, versionId)}`);
      process.exitCode = 1;
    }
  }
  console.log("NEXT: npm run verify:agent (both must PASS), then delete the temp key.");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  console.error("If an earlier agent in the list printed 'turn_eagerness ... -> patient', its gate was armed (or a remedy was printed) before this error — check the lines above.");
  process.exit(1);
});
