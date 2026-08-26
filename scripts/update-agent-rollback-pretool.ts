/**
 * EMERGENCY ROLLBACK (2026-08-26): force_pre_tool_speech=false on
 * end_call.
 *
 * The dead-air experiment (update-agent-spamvendor.ts) backfired: with
 * forced pre-tool speech, the model vocalized its internal tool-call
 * intent to a live caller — the goodbye was followed by the spoken text
 * "severe_call_ending_intent: caller_path_comple..." (conv_3201m0zhbkjb,
 * 85s mark) — and teardown took ~19s instead of the 3-5s baseline.
 * Internal tool metadata must never reach a caller's ears; the flag
 * goes back to false and stays there.
 *
 * Usage: npm run update:agent-rollback-pretool (temp key ritual).
 */

import "dotenv/config";

const AGENT_ID = "agent_3301kzecrhn3ea4rvtc06p89z10m";

async function main(): Promise<void> {
  const adminKey = process.env.ELEVENLABS_ADMIN_API_KEY?.trim() ?? "";
  if (adminKey === "") {
    console.error("ELEVENLABS_ADMIN_API_KEY is not set.");
    process.exit(1);
  }

  const get = await fetch(`https://api.elevenlabs.io/v1/convai/agents/${AGENT_ID}`, {
    headers: { "xi-api-key": adminKey },
  });
  if (!get.ok) throw new Error(`agent read failed: HTTP ${get.status}`);
  const agent = (await get.json()) as {
    conversation_config?: { agent?: { prompt?: { built_in_tools?: Record<string, unknown> } } };
  };

  const builtIn = agent.conversation_config?.agent?.prompt?.built_in_tools as
    | Record<string, { force_pre_tool_speech?: boolean } | null>
    | undefined;
  const endCall = builtIn?.end_call;
  if (!endCall || typeof endCall !== "object") throw new Error("end_call not found in built_in_tools");
  endCall.force_pre_tool_speech = false;

  const patch = await fetch(`https://api.elevenlabs.io/v1/convai/agents/${AGENT_ID}`, {
    method: "PATCH",
    headers: { "xi-api-key": adminKey, "Content-Type": "application/json" },
    body: JSON.stringify({ conversation_config: { agent: { prompt: { built_in_tools: builtIn } } } }),
  });
  const result = (await patch.json()) as { version_id?: string; detail?: unknown };
  if (!patch.ok) throw new Error(`PATCH failed: ${JSON.stringify(result.detail ?? result).slice(0, 300)}`);

  console.log("ROLLBACK OK — end_call.force_pre_tool_speech=false");
  console.log(`new version_id: ${result.version_id}`);
  console.log("NEXT: re-arm the gate on this version, verify:agent, delete the temp key.");
}

main().catch((err) => {
  console.error("rollback failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
