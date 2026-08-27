/**
 * One-shot agent updater — abuse/spend bounds + silence backstop
 * (2026-08-27, ROADMAP "Queued for the next agent patch cycle"):
 *
 *   1. platform_settings.call_limits.bursting_enabled: true -> FALSE
 *      (burst runs overflow calls at 2x the per-minute rate).
 *   2. platform_settings.call_limits.daily_limit: 100000 -> 50
 *      (per-agent daily call cap — the platform-side abuse bound; far
 *      above any demo day, far below a redial attack).
 *   3. conversation_config.conversation.max_duration_seconds: 600 -> 300
 *      (real calls run 60-110s; 5 minutes caps a rambler/abuser).
 *   4. conversation_config.turn.silence_end_call_timeout: -1 -> 15
 *      (the hangup backstop: end_call invocation is intermittent; this
 *      converts an unbounded open line after a goodbye into a bounded
 *      ~15s pause, whatever the model does).
 *
 * Each sub-object is fetched, modified in place, and sent back whole so
 * sibling settings are preserved exactly (same pattern as
 * update-agent-endcall.ts, verified non-clobbering on 2026-08-26).
 *
 * Requires ELEVENLABS_ADMIN_API_KEY (temp ElevenAgents-Write key —
 * create, run, delete). After a successful run: re-arm the gate on the
 * printed new version, run verify:agent, then delete the temp key.
 *
 * Usage: npm run update:agent-limits
 */

import "dotenv/config";

const AGENT_ID = "agent_3301kzecrhn3ea4rvtc06p89z10m";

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
    conversation_config?: {
      conversation?: Record<string, unknown>;
      turn?: Record<string, unknown>;
    };
    platform_settings?: { call_limits?: Record<string, unknown> };
  };

  const callLimits = agent.platform_settings?.call_limits;
  if (!callLimits) throw new Error("platform_settings.call_limits missing from agent response");
  const before = JSON.stringify(callLimits);
  callLimits.bursting_enabled = false;
  callLimits.daily_limit = 50;

  const conversation = agent.conversation_config?.conversation;
  if (!conversation) throw new Error("conversation_config.conversation missing from agent response");
  const durationBefore = conversation.max_duration_seconds;
  conversation.max_duration_seconds = 300;

  const turn = agent.conversation_config?.turn;
  if (!turn) throw new Error("conversation_config.turn missing from agent response");
  const silenceBefore = turn.silence_end_call_timeout;
  turn.silence_end_call_timeout = 15;

  const patch = await fetch(`https://api.elevenlabs.io/v1/convai/agents/${AGENT_ID}`, {
    method: "PATCH",
    headers: { "xi-api-key": adminKey, "Content-Type": "application/json" },
    body: JSON.stringify({
      conversation_config: { conversation, turn },
      platform_settings: { call_limits: callLimits },
    }),
  });
  const result = (await patch.json()) as { version_id?: string; detail?: unknown };
  if (!patch.ok) throw new Error(`PATCH failed: ${JSON.stringify(result.detail ?? result).slice(0, 300)}`);

  console.log(`PATCH OK — call_limits ${before} -> ${JSON.stringify(callLimits)}`);
  console.log(`max_duration_seconds ${String(durationBefore)} -> 300; silence_end_call_timeout ${String(silenceBefore)} -> 15`);
  console.log(`new version_id: ${result.version_id}`);
  console.log("NEXT: re-arm the approval gate on this version, run verify:agent, then delete the temp key.");
}

main().catch((err) => {
  console.error("update:agent-limits failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
