/**
 * Emergency per-agent call kill switch / restore (2026-09-05).
 *
 * Sets the live agent's platform_settings.call_limits.daily_limit —
 * ElevenLabs' per-agent daily CALL cap, the one platform-side knob that
 * can stop a runaway agent today (there is no native monthly limit).
 *
 *   npm run agent:daily-limit -- 0     -> agent answers NO new calls
 *   npm run agent:daily-limit -- 50    -> restore the standing value
 *                                         (50 since update-agent-limits,
 *                                         2026-08-27)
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
 * successful PATCH this script updates that column for every business
 * row pointing at this agent, so a kill/restore never silently strands
 * webhook events. The prompt content is untouched, so verify:agent
 * still passes. If the re-arm step fails (e.g. no Supabase env), the
 * manual fix is printed — run it before the next real call.
 *
 * Requires ELEVENLABS_ADMIN_API_KEY (temp ElevenAgents-Write key —
 * create, run, delete; same ritual as every update-agent script).
 *
 * Usage: npm run agent:daily-limit -- <non-negative integer>
 */

import "dotenv/config";

const AGENT_ID = "agent_3301kzecrhn3ea4rvtc06p89z10m";

async function main(): Promise<void> {
  const raw = process.argv[2]?.trim() ?? "";
  const limit = Number(raw);
  if (raw === "" || !Number.isInteger(limit) || limit < 0) {
    console.error("Usage: npm run agent:daily-limit -- <non-negative integer>   (0 = kill switch, 50 = standing value)");
    process.exit(1);
  }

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
    platform_settings?: { call_limits?: Record<string, unknown> };
  };
  const callLimits = agent.platform_settings?.call_limits;
  if (!callLimits) throw new Error("platform_settings.call_limits missing from agent response");
  const before = callLimits.daily_limit;
  callLimits.daily_limit = limit;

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
    return;
  }
  console.log(`new version_id: ${versionId}`);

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
    console.log(`webhook gate re-armed on ${data?.length ?? 0} business row(s) -> ${versionId}`);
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
