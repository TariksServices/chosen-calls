/**
 * Emergency per-agent call kill switch / restore (2026-09-05).
 *
 * Sets the live agent's platform_settings.call_limits.daily_limit —
 * ElevenLabs' per-agent daily CALL cap, the one platform-side knob that
 * can stop a runaway agent today (there is no native monthly limit).
 *
 *   npm run agent:daily-limit -- 0            -> demo agent answers NO new calls
 *   npm run agent:daily-limit -- 50           -> restore the demo standing value
 *   npm run agent:daily-limit -- 0 sabrina    -> kill SABRINA's line
 *   npm run agent:daily-limit -- 50 sabrina   -> restore Sabrina's line
 *
 * Second argument picks the agent (demo | sabrina), defaulting to demo
 * for backward compatibility with the usage-alert instructions written
 * before client #1 existed (review 2026-09-08: the kill switch was
 * hardcoded to the demo agent — unusable for Sabrina's line).
 *
 * Companion to the monthly minute-cap usage alerts
 * (src/lib/usageAlerts.ts): the 100% text tells the operator to run
 * exactly this.
 *
 * Only call_limits is touched — fetched whole, one field changed, sent
 * back whole, so sibling limit settings (bursting_enabled, concurrency)
 * are preserved exactly (same pattern as update-agent-limits.ts).
 *
 * GATE INTERACTION — why this script also re-arms the webhook gate:
 * ANY agent PATCH creates a new agent version_id, and the webhook
 * pipeline fail-closes on businesses.approved_agent_version_id. After a
 * successful PATCH this script updates that column for the business
 * row pointing at this agent, so a kill/restore never silently strands
 * webhook events. If the re-arm step fails (e.g. no Supabase env), the
 * manual fix is printed — run it before the next real call.
 *
 * DRIFT GUARD (review pass 13, 2026-09-08): re-arming blesses the
 * ENTIRE live config at the new version — so this script only re-arms
 * when the live agent's version BEFORE the patch was the approved one.
 * If they differed, the live config contains unapproved changes (a
 * dashboard edit, an unarmed script run); auto-arming would convert the
 * gate's correct fail-closed state into silent approval of that drift.
 * The kill/restore PATCH itself is NEVER blocked by this — stopping a
 * runaway agent comes first — but on drift the gate deliberately stays
 * on the old version (still fail-closed) and the script exits nonzero
 * with instructions to run verify:agent and arm manually.
 *
 * Requires ELEVENLABS_ADMIN_API_KEY (temp ElevenAgents-Write key —
 * create, run, delete; same ritual as every update-agent script).
 *
 * Usage: npm run agent:daily-limit -- <non-negative integer>
 */

import "dotenv/config";
import { AGENT_KILL_SWITCH_LABELS, agentIdForKillSwitchLabel } from "../src/lib/agentLabels";

async function main(): Promise<void> {
  const raw = process.argv[2]?.trim() ?? "";
  const limit = Number(raw);
  const agentLabel = process.argv[3]?.trim().toLowerCase() || "demo";
  // Labels come from the shared registry (src/lib/agentLabels.ts) so the
  // 100% usage text and this script can never disagree about a name.
  const AGENT_ID = agentIdForKillSwitchLabel(agentLabel);
  if (raw === "" || !Number.isInteger(limit) || limit < 0 || AGENT_ID === null) {
    const labels = Object.values(AGENT_KILL_SWITCH_LABELS).join("|");
    console.error(`Usage: npm run agent:daily-limit -- <non-negative integer> [${labels}]   (0 = kill switch; default agent: demo)`);
    process.exit(1);
  }
  console.log(`target agent: ${agentLabel} (${AGENT_ID})`);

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
    version_id?: string;
    platform_settings?: { call_limits?: Record<string, unknown> };
  };
  const callLimits = agent.platform_settings?.call_limits;
  if (!callLimits) throw new Error("platform_settings.call_limits missing from agent response");
  const liveVersionBefore = typeof agent.version_id === "string" ? agent.version_id : null;
  const before = callLimits.daily_limit;
  callLimits.daily_limit = limit;

  // Drift guard: read the approved version BEFORE patching. A failed
  // read must never block the kill itself — it just disables auto
  // re-arm below ("unknown" is treated like drift: don't bless).
  let approvedVersionBefore: string | null | "unknown" = "unknown";
  try {
    const { supabase } = await import("../src/lib/supabase");
    const { data, error } = await supabase
      .from("businesses")
      .select("approved_agent_version_id")
      .eq("agent_id", AGENT_ID);
    if (error) throw new Error(error.message);
    if ((data?.length ?? 0) !== 1) throw new Error(`expected exactly 1 business row for this agent_id, found ${data?.length ?? 0}`);
    approvedVersionBefore = data![0].approved_agent_version_id;
  } catch (err) {
    console.error(
      `WARNING: could not read the approved version before patching (${err instanceof Error ? err.message : String(err)}) — auto re-arm disabled for this run.`
    );
  }

  const patch = await fetch(`https://api.elevenlabs.io/v1/convai/agents/${AGENT_ID}`, {
    method: "PATCH",
    headers: { "xi-api-key": adminKey, "Content-Type": "application/json" },
    body: JSON.stringify({ platform_settings: { call_limits: callLimits } }),
  });
  const result = (await patch.json()) as { version_id?: string; detail?: unknown };
  if (!patch.ok) throw new Error(`PATCH failed: ${JSON.stringify(result.detail ?? result).slice(0, 300)}`);

  console.log(`PATCH OK — daily_limit ${String(before)} -> ${limit}${limit === 0 ? " (KILL SWITCH: agent answers no new calls)" : ""}`);
  const versionId = result.version_id;
  if (typeof versionId !== "string" || versionId === "") {
    console.error("WARNING: no version_id in the PATCH response — re-arm the webhook gate manually:");
    console.error(`  update businesses set approved_agent_version_id = '<new version>' where agent_id = '${AGENT_ID}';`);
    process.exitCode = 1;
    return;
  }
  console.log(`new version_id: ${versionId}`);

  // Drift guard verdict (see header): only re-arm when the pre-patch
  // live version WAS the approved version — then the new version differs
  // from an approved state by exactly this one field, and arming it
  // blesses nothing unreviewed.
  if (approvedVersionBefore === "unknown" || liveVersionBefore === null || liveVersionBefore !== approvedVersionBefore) {
    console.error(
      approvedVersionBefore === "unknown" || liveVersionBefore === null
        ? "gate NOT re-armed: could not compare the live and approved versions."
        : `gate NOT re-armed: the live agent was at version ${liveVersionBefore} but the approved version is ${String(approvedVersionBefore)} — the live config contains UNAPPROVED changes, and auto-arming would silently bless them.`
    );
    console.error(
      "The daily-limit change itself is applied. The gate stays fail-closed on the old version (webhook events for this agent will be rejected until re-armed)."
    );
    console.error("Review the drift (npm run verify:agent), then arm manually once the config is confirmed approved:");
    console.error(`  update businesses set approved_agent_version_id = '${versionId}' where agent_id = '${AGENT_ID}';`);
    process.exitCode = 1;
    return;
  }

  // Re-arm the gate. Imported dynamically so a broken/missing Supabase
  // env can never block the kill itself — the PATCH above already
  // happened by the time this runs.
  try {
    const { supabase } = await import("../src/lib/supabase");
    const { data, error } = await supabase
      .from("businesses")
      .update({ approved_agent_version_id: versionId })
      .eq("agent_id", AGENT_ID)
      .select("business_id");
    if (error) throw new Error(error.message);
    // Zero rows matched = the gate is still armed on the OLD version and
    // every subsequent webhook fail-closes — that must never scroll past
    // as success (review pass 13). agent_id is UNIQUE, so >1 is impossible.
    if ((data?.length ?? 0) !== 1) {
      throw new Error(`update matched ${data?.length ?? 0} business rows (expected exactly 1) — wrong agent_id constant or wrong database?`);
    }
    console.log(`webhook gate re-armed on 1 business row -> ${versionId}`);
  } catch (err) {
    console.error(`gate re-arm FAILED (${err instanceof Error ? err.message : String(err)}) — run manually before the next real call:`);
    console.error(`  update businesses set approved_agent_version_id = '${versionId}' where agent_id = '${AGENT_ID}';`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
