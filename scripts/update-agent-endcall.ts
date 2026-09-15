/**
 * end_call hygiene + optional speculative turn (2026-09-14, from
 * ElevenLabs support's reply):
 *
 *   1. Prompt: the hang-up rule is rewritten as POSITIVE instructions
 *      with the goodbye passed as end_call's `message` parameter (the
 *      repo file is the source; this pushes prompt.prompt).
 *   2. end_call is registered under built_in_tools (already true on
 *      both agents). LEARNED THE HARD WAY (first run, 2026-09-14): the
 *      `{"type":"system","name":"end_call"}` entry on the deprecated
 *      prompt.tools array is a READ-ONLY MIRROR of built_in_tools —
 *      sending `tools` without it DELETED end_call from built_in_tools
 *      on the demo agent (restored within minutes). So this script never
 *      sends `tools` at all; only built_in_tools is written.
 *   3. built_in_tools.end_call.description is rewritten positively and
 *      names THIS business (Sabrina's copy said "Harborview Realty").
 *   4. `--speculative` sets turn.speculative_turn = true (support's
 *      suggestion for perceived delay on turn stalls; test on the demo
 *      line first).
 *
 * Drift guard as every agent script: key + signature checked BEFORE the
 * PATCH; live version must be the approved one; arm right after.
 *
 * Requires ELEVENLABS_ADMIN_API_KEY (temp ElevenAgents-Write key —
 * create, run, delete).
 *
 * Usage: npm run update:agent-endcall -- <demo|sabrina> [--speculative]
 */

import "dotenv/config";
import { readFileSync } from "node:fs";
import { AGENT_PROMPT_FILES, extractSpokenPrompt } from "../src/lib/liveAgentConsistency";
import { agentIdForKillSwitchLabel } from "../src/lib/agentLabels";

type Dict = Record<string, unknown>;

const BUSINESS_NAME: Record<string, string> = {
  agent_3301kzecrhn3ea4rvtc06p89z10m: "Harborview Realty",
  agent_8101m1y03f22fnwb4q5z5vjpa7vm: "Sabrina McKinney with Keller Williams",
};

async function api(key: string, method: string, path: string, body?: unknown): Promise<Dict> {
  const r = await fetch(`https://api.elevenlabs.io${path}`, {
    method,
    headers: { "xi-api-key": key, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path} failed: HTTP ${r.status} ${text.slice(0, 300)}`);
  return JSON.parse(text) as Dict;
}

async function main(): Promise<void> {
  const label = (process.argv[2] ?? "").trim().toLowerCase();
  const speculative = process.argv.includes("--speculative");
  const agentId = agentIdForKillSwitchLabel(label);
  if (agentId === null) {
    console.error("Usage: npm run update:agent-endcall -- <demo|sabrina> [--speculative]");
    process.exit(1);
  }
  const adminKey = process.env.ELEVENLABS_ADMIN_API_KEY?.trim() ?? "";
  if (adminKey === "") {
    console.error("ELEVENLABS_ADMIN_API_KEY is not set — create a temp ElevenAgents-Write key, add it to .env, re-run, then delete the key.");
    process.exit(1);
  }
  const promptFile = AGENT_PROMPT_FILES[agentId];
  const spokenPrompt = extractSpokenPrompt(readFileSync(promptFile, "utf8"));
  if (!spokenPrompt.includes("end the call")) throw new Error("REFUSING: the repo prompt no longer describes ending the call");
  const businessName = BUSINESS_NAME[agentId];

  const { assertArmable, armApprovedAgentVersion, describeArmResult, manualArmRemedy } = await import("../src/lib/armAgentVersion");
  const { getOperatorScriptHmacKey } = await import("../src/lib/approvedConfigSignature");
  const { supabase } = await import("../src/lib/supabase");
  const hmacKey = getOperatorScriptHmacKey();
  const { approvedVersionId: approvedBefore } = await assertArmable({ supabase, agentId, hmacKey });

  const agent = await api(adminKey, "GET", `/v1/convai/agents/${agentId}`);
  const liveVersionBefore = typeof agent.version_id === "string" ? agent.version_id : null;
  if (liveVersionBefore === null || liveVersionBefore !== approvedBefore) {
    console.error(`REFUSED — live version ${String(liveVersionBefore)} is not the approved version ${String(approvedBefore)}: the live config contains unapproved changes. Run npm run verify:agent, resolve the drift, then re-run. Nothing was patched.`);
    process.exit(1);
  }

  const cc = agent.conversation_config as Dict;
  const prompt = (cc.agent as Dict).prompt as Dict;
  const toolsBefore = ((prompt.tools as Dict[] | undefined) ?? []).map((t) => `${String(t.type)}:${String(t.name)}`);
  const builtIn = (prompt.built_in_tools as Dict | undefined) ?? {};
  const endCall = builtIn.end_call as Dict | undefined;
  if (!endCall) throw new Error("REFUSING: built_in_tools.end_call is not registered on this agent — register it in the dashboard first");

  // Positive description, this business's name, goodbye via message.
  endCall.description =
    `End the phone call. Invoke this in the same turn as your wrap-up, right after it, and pass the goodbye as the message parameter ("Thanks for calling ${businessName} — have a good day"). The tool speaks the message and closes the line. If the caller starts saying something new before you invoke it, answer them, give the wrap-up again, then invoke this with the goodbye.`;
  // Only the fields we mean to change. `tools` is deliberately NOT sent
  // (see header): the system entry there mirrors built_in_tools.
  const nextPrompt: Dict = { prompt: spokenPrompt, built_in_tools: { ...builtIn, end_call: endCall } };

  const turn = { ...((cc.turn as Dict | undefined) ?? {}) };
  const speculativeBefore = turn.speculative_turn;
  if (speculative) turn.speculative_turn = true;

  const patch = await api(adminKey, "PATCH", `/v1/convai/agents/${agentId}`, {
    conversation_config: { agent: { prompt: nextPrompt }, ...(speculative ? { turn } : {}) },
  });
  const versionId = String(patch.version_id ?? "");
  console.log(`PATCH OK — tools untouched ${JSON.stringify(toolsBefore)} | end_call description rewritten (${businessName}) | prompt pushed${speculative ? ` | speculative_turn ${String(speculativeBefore)} -> true` : ""} | new version: ${versionId}`);

  // Read back and verify before arming.
  const check = await api(adminKey, "GET", `/v1/convai/agents/${agentId}`);
  const p2 = ((check.conversation_config as Dict).agent as Dict).prompt as Dict;
  const webhookToolsAfter = ((p2.tools as Dict[] | undefined) ?? []).filter((t) => t.type !== "system").length;
  const webhookToolsBefore = ((prompt.tools as Dict[] | undefined) ?? []).filter((t) => t.type !== "system").length;
  const bi2 = ((p2.built_in_tools as Dict | undefined) ?? {}).end_call as Dict | undefined;
  const verify: [string, boolean][] = [
    ["prompt matches repo byte-for-byte", p2.prompt === spokenPrompt],
    ["webhook tools untouched", webhookToolsAfter === webhookToolsBefore],
    ["end_call registered under built_in_tools", Boolean(bi2)],
    ["end_call description names this business", typeof bi2?.description === "string" && (bi2.description as string).includes(businessName)],
    ...(speculative ? ([["speculative_turn is true", ((check.conversation_config as Dict).turn as Dict)?.speculative_turn === true]] as [string, boolean][]) : []),
  ];
  let ok = true;
  for (const [what, pass] of verify) {
    console.log(`  ${pass ? "PASS" : "FAIL"}  ${what}`);
    if (!pass) ok = false;
  }
  if (!ok || versionId === "") {
    console.error("Verification failed — gate NOT re-armed (fail-closed on the previous version). Inspect, then arm manually if the live config is what you approved:");
    console.error(`  ${manualArmRemedy(agentId, versionId || "<new version>")}`);
    process.exit(1);
  }
  try {
    const armed = await armApprovedAgentVersion({ supabase, agentId, versionId, hmacKey });
    console.log(describeArmResult(armed, agentId, versionId));
  } catch (err) {
    console.error(`gate re-arm FAILED (${err instanceof Error ? err.message : String(err)}) — fail-closed on the previous version. Arm manually once verify:agent passes:`);
    console.error(`  ${manualArmRemedy(agentId, versionId)}`);
    process.exit(1);
  }
  console.log("NEXT: npm run verify:agent (must PASS); then npm run readiness:fingerprint and set READINESS_APPROVED_FINGERPRINT on Render to the printed value (the prompt changed, so the fingerprint changed) BEFORE you commit + push the prompt files; make test calls; delete the temp key.");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
