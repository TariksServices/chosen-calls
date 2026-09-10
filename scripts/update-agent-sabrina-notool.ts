/**
 * Sabrina's agent: remove end_call — the zero-tool configuration
 * (2026-09-07, Option 1 against the spoken-tool-syntax bug).
 *
 * WHY: twice in four days (2026-09-04 demo, 2026-09-07 her line)
 * Gemini emitted the end_call invocation as TEXT and the TTS read tool
 * syntax aloud to the caller — the worst-looking failure the product
 * has. Her agent's only tool was end_call; with NO tools there is
 * nothing to recite, structurally. Cost: the call ends when the caller
 * hangs up (they nearly always do within seconds of the goodbye) or
 * via the existing 15s silence backstop — never by the agent.
 *
 * The prompt's HANG-UP RULE was rewritten in the same change (goodbye
 * then total silence; "end the call" redefined prompt-wide), so this
 * script pushes prompt AND tools together — shipping one without the
 * other would leave the model instructed to use a tool it doesn't
 * have, which is exactly the text-emission trigger.
 *
 * DEMO AGENT UNTOUCHED — it keeps end_call and the Cal.com tools.
 *
 * Auto re-arms her gate (any PATCH bumps the version). Placeholder
 * guard enforced as always.
 *
 * Requires ELEVENLABS_ADMIN_API_KEY (temp key — create, run, delete).
 * Usage: npx tsx scripts/update-agent-sabrina-notool.ts
 */

import "dotenv/config";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { extractSpokenPrompt } from "../src/lib/liveAgentConsistency";

const AGENT_ID = "agent_8101m1y03f22fnwb4q5z5vjpa7vm";

async function main(): Promise<void> {
  const adminKey = process.env.ELEVENLABS_ADMIN_API_KEY?.trim() ?? "";
  if (adminKey === "") {
    console.error("ELEVENLABS_ADMIN_API_KEY is not set — create a temp ElevenAgents-Write key, add it to .env, re-run, then delete the key.");
    process.exit(1);
  }

  const promptFile = join(__dirname, "..", "agent", "sabrina", "system-prompt.md");
  const spokenPrompt = extractSpokenPrompt(readFileSync(promptFile, "utf8"));
  if (spokenPrompt.includes("⟦")) {
    console.error("REFUSING: placeholder token present in the spoken prompt.");
    process.exit(1);
  }
  if (spokenPrompt.includes("end_call")) {
    console.error("REFUSING: the spoken prompt still references end_call — the zero-tool prompt must not instruct tool use.");
    process.exit(1);
  }

  const get = await fetch(`https://api.elevenlabs.io/v1/convai/agents/${AGENT_ID}`, {
    headers: { "xi-api-key": adminKey },
  });
  if (!get.ok) throw new Error(`agent read failed: HTTP ${get.status}`);
  const agent = (await get.json()) as {
    version_id?: string;
    conversation_config?: {
      agent?: Record<string, unknown> & { prompt?: Record<string, unknown> };
      conversation?: Record<string, unknown>;
    };
  };
  const prompt = agent.conversation_config?.agent?.prompt;
  if (!prompt) throw new Error("conversation_config.agent.prompt missing");

  // Drift guard (review pass 14): this script reads the WHOLE live prompt
  // object and PATCHes it back, then re-arms — so anything unapproved
  // already on the live agent (a dashboard Publish) would be carried
  // into the PATCH and then blessed. Refuse unless the live version IS
  // the armed one. Nothing has been patched at this point.
  const { assertArmable, armApprovedAgentVersion, describeArmResult, manualArmRemedy } = await import("../src/lib/armAgentVersion");
  const { getApprovedConfigHmacKey } = await import("../src/lib/approvedConfigSignature");
  const { supabase } = await import("../src/lib/supabase");
  const hmacKey = getApprovedConfigHmacKey(); // resolved BEFORE the PATCH: a missing key must refuse here, not after
  const liveVersionBefore = typeof agent.version_id === "string" ? agent.version_id : null;
  // Signature checked BEFORE the PATCH too (review pass 15): an unsigned/
  // invalid row would make the post-PATCH arm refuse, stranding the
  // live agent on a new version with the gate stuck on the old one.
  const { approvedVersionId: approvedBefore } = await assertArmable({ supabase, agentId: AGENT_ID, hmacKey });
  if (liveVersionBefore === null || liveVersionBefore !== approvedBefore) {
    console.error(`REFUSED — live version ${String(liveVersionBefore)} is not the approved version ${String(approvedBefore)}: the live config contains unapproved changes (a dashboard Publish?). Run npm run verify:agent, resolve the drift, then re-run. Nothing was patched.`);
    process.exit(1);
  }

  // Abandoned-call bound (2026-09-07): the muted-phone test proved the
  // 15s silence backstop does not fire on every abandoned call (it
  // fired on 3 of 4; a muted line ran to the cap). max_duration is the
  // only reliable bound, so it drops 300 -> 240: real completed flows
  // have run up to ~182s, so 240 keeps ~1min headroom for a hesitant
  // caller with detours while cutting the worst abandoned call by a
  // minute. The cutoff also gets a graceful spoken line instead of a
  // dead click — worded with NO callback promise (the cap can hit
  // callers whose number was never confirmed; a promise here could be
  // false).
  const conversation = agent.conversation_config?.conversation;
  if (!conversation) throw new Error("conversation_config.conversation missing");
  const durationBefore = conversation.max_duration_seconds;
  conversation.max_duration_seconds = 240;
  const agentSection = agent.conversation_config?.agent as Record<string, unknown>;
  agentSection.max_conversation_duration_message =
    "I'm sorry — we've reached the time limit for this call. Please feel free to call back any time. Goodbye!";
  const toolsBefore = ((prompt.tools as { name?: unknown }[] | undefined) ?? []).map((t) => t.name);
  prompt.prompt = spokenPrompt;
  prompt.tools = [];
  prompt.tool_ids = [];
  // end_call can also live as a built-in tool config — clear it there too.
  const builtIn = prompt.built_in_tools as Record<string, unknown> | undefined;
  if (builtIn && "end_call" in builtIn) builtIn.end_call = null;

  const patch = await fetch(`https://api.elevenlabs.io/v1/convai/agents/${AGENT_ID}`, {
    method: "PATCH",
    headers: { "xi-api-key": adminKey, "Content-Type": "application/json" },
    body: JSON.stringify({
      conversation_config: {
        agent: { prompt, max_conversation_duration_message: agentSection.max_conversation_duration_message },
        conversation,
      },
    }),
  });
  const result = (await patch.json()) as { version_id?: string; detail?: unknown };
  if (!patch.ok) throw new Error(`PATCH failed: ${JSON.stringify(result.detail ?? result).slice(0, 300)}`);
  const versionId = String(result.version_id ?? "");
  console.log(`PATCH OK — tools ${JSON.stringify(toolsBefore)} -> [] | max_duration ${String(durationBefore)} -> 240 | new version: ${versionId}`);

  // Read back: zero tools, prompt byte-identical.
  const check = await fetch(`https://api.elevenlabs.io/v1/convai/agents/${AGENT_ID}`, {
    headers: { "xi-api-key": adminKey },
  });
  const after = (await check.json()) as { conversation_config?: { agent?: { prompt?: Record<string, unknown> } } };
  const p2 = after.conversation_config?.agent?.prompt ?? {};
  const toolsAfter = ((p2.tools as unknown[] | undefined) ?? []).length;
  const promptMatches = p2.prompt === spokenPrompt;
  console.log(`  read-back: tools=${toolsAfter} (want 0) | prompt matches repo: ${promptMatches}`);
  if (toolsAfter !== 0 || !promptMatches) {
    console.error("READ-BACK FAILED — inspect the agent before arming.");
    process.exit(1);
  }

  try {
    const armed = await armApprovedAgentVersion({ supabase, agentId: AGENT_ID, versionId, hmacKey });
    console.log(describeArmResult(armed, AGENT_ID, versionId));
  } catch (err) {
    console.error(`gate re-arm FAILED (${err instanceof Error ? err.message : String(err)}) — the gate stays fail-closed on the previous version. Arm manually once verify:agent passes:`);
    console.error(`  ${manualArmRemedy(AGENT_ID, versionId)}`);
    process.exit(1);
  }
  console.log("NEXT: npm run verify:agent, test call (hesitate AND let the goodbye play out), delete the temp key.");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
