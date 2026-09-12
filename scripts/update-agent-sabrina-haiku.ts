/**
 * Sabrina's agent: adopt Claude Haiku 4.5 and restore end_call
 * (2026-09-08, after the bake-off verdict and the demo's switch).
 *
 * The zero-tool Gemini configuration was the conservative launch
 * posture against the spoken-tool-syntax bug; with Haiku showing 0
 * emissions across 15 tool invocations and the demo now running it,
 * her line gets the same model WITH the hangup tool back — instant,
 * clean call endings instead of the wait-for-caller-hangup dance.
 *
 * Does, in order:
 *   1. Reads the demo agent's end_call tool definition (copy source).
 *   2. PATCHes her agent: prompt.prompt from the repo file (hang-up
 *      rule restored to the end_call form, post-goodbye bans kept),
 *      tools = [end_call], llm -> claude-haiku-4-5, Gemini reasoning
 *      knobs cleared.
 *   3. Re-arms her gate on the new version.
 *
 * Guards: placeholder token refusal; the prompt MUST reference
 * end_call (pushing a tool without its instruction — or vice versa —
 * is the text-emission trigger).
 *
 * Requires ELEVENLABS_ADMIN_API_KEY (temp key — create, run, delete).
 * Usage: npx tsx scripts/update-agent-sabrina-haiku.ts
 */

import "dotenv/config";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { extractSpokenPrompt } from "../src/lib/liveAgentConsistency";

const SABRINA_AGENT_ID = "agent_8101m1y03f22fnwb4q5z5vjpa7vm";
const DEMO_AGENT_ID = "agent_3301kzecrhn3ea4rvtc06p89z10m";
const NEW_LLM = "claude-haiku-4-5";

type Dict = Record<string, unknown>;

async function api(adminKey: string, method: string, path: string, body?: unknown): Promise<Dict> {
  const res = await fetch(`https://api.elevenlabs.io${path}`, {
    method,
    headers: { "xi-api-key": adminKey, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as Dict;
  if (!res.ok) throw new Error(`${method} ${path} failed: HTTP ${res.status} — ${JSON.stringify(json.detail ?? json).slice(0, 300)}`);
  return json;
}

async function main(): Promise<void> {
  const adminKey = process.env.ELEVENLABS_ADMIN_API_KEY?.trim() ?? "";
  if (adminKey === "") {
    console.error("ELEVENLABS_ADMIN_API_KEY is not set.");
    process.exit(1);
  }
  const spokenPrompt = extractSpokenPrompt(
    readFileSync(join(__dirname, "..", "agent", "sabrina", "system-prompt.md"), "utf8")
  );
  if (spokenPrompt.includes("⟦")) {
    console.error("REFUSING: placeholder token present in the spoken prompt.");
    process.exit(1);
  }
  if (!spokenPrompt.includes("end_call")) {
    console.error("REFUSING: the prompt does not reference end_call — restoring the tool without its instruction is the text-emission trigger.");
    process.exit(1);
  }

  const demo = await api(adminKey, "GET", `/v1/convai/agents/${DEMO_AGENT_ID}`);
  const demoTools = (((demo.conversation_config as Dict).agent as Dict).prompt as Dict).tools as Dict[];
  const endCallDef = demoTools.find((t) => t.name === "end_call");
  if (!endCallDef) throw new Error("end_call tool definition not found on the demo agent");

  const her = await api(adminKey, "GET", `/v1/convai/agents/${SABRINA_AGENT_ID}`);

  // Drift guard (review pass 14): this script reads the WHOLE live prompt
  // object and PATCHes it back, then re-arms — so anything unapproved
  // already on the live agent (a dashboard Publish) would be carried
  // into the PATCH and then blessed. Refuse unless the live version IS
  // the armed one. Nothing has been patched at this point.
  const { assertArmable, armApprovedAgentVersion, describeArmResult, manualArmRemedy } = await import("../src/lib/armAgentVersion");
  const { getOperatorScriptHmacKey } = await import("../src/lib/approvedConfigSignature");
  const { supabase } = await import("../src/lib/supabase");
  const hmacKey = getOperatorScriptHmacKey(); // resolved BEFORE the PATCH: a missing key must refuse here, not after
  const liveVersionBefore = typeof her.version_id === "string" ? her.version_id : null;
  // Signature checked BEFORE the PATCH too (review pass 15): an unsigned/
  // invalid row would make the post-PATCH arm refuse, stranding the
  // live agent on a new version with the gate stuck on the old one.
  const { approvedVersionId: approvedBefore } = await assertArmable({ supabase, agentId: SABRINA_AGENT_ID, hmacKey });
  if (liveVersionBefore === null || liveVersionBefore !== approvedBefore) {
    console.error(`REFUSED — live version ${String(liveVersionBefore)} is not the approved version ${String(approvedBefore)}: the live config contains unapproved changes (a dashboard Publish?). Run npm run verify:agent, resolve the drift, then re-run. Nothing was patched.`);
    process.exit(1);
  }
  const prompt = ((her.conversation_config as Dict).agent as Dict).prompt as Dict;
  const llmBefore = prompt.llm;
  prompt.prompt = spokenPrompt;
  prompt.llm = NEW_LLM;
  prompt.reasoning_effort = null;
  prompt.thinking_budget = null;
  prompt.enable_reasoning_summary = false;
  prompt.tools = [endCallDef];
  delete prompt.tool_ids;

  const patch = await api(adminKey, "PATCH", `/v1/convai/agents/${SABRINA_AGENT_ID}`, {
    conversation_config: { agent: { prompt } },
  });
  const versionId = String(patch.version_id ?? "");
  console.log(`PATCH OK — llm ${String(llmBefore)} -> ${NEW_LLM}, end_call restored | new version: ${versionId}`);

  const check = await api(adminKey, "GET", `/v1/convai/agents/${SABRINA_AGENT_ID}`);
  const p2 = ((check.conversation_config as Dict).agent as Dict).prompt as Dict;
  const tools = ((p2.tools as Dict[]) ?? []).map((t) => t.name);
  const verify: [string, boolean][] = [
    ["llm is claude-haiku-4-5", p2.llm === NEW_LLM],
    ["prompt matches repo byte-for-byte", p2.prompt === spokenPrompt],
    ["tools are exactly [end_call]", JSON.stringify(tools) === JSON.stringify(["end_call"])],
  ];
  let ok = true;
  for (const [label, pass] of verify) {
    console.log(`  ${pass ? "PASS" : "FAIL"}  ${label}`);
    if (!pass) ok = false;
  }
  if (!ok || versionId === "") {
    console.error("Verification failed — gate NOT re-armed.");
    process.exit(1);
  }

  try {
    const armed = await armApprovedAgentVersion({ supabase, agentId: SABRINA_AGENT_ID, versionId, hmacKey });
    console.log(describeArmResult(armed, SABRINA_AGENT_ID, versionId));
  } catch (err) {
    console.error(`gate re-arm FAILED (${err instanceof Error ? err.message : String(err)}) — the gate stays fail-closed on the previous version. Arm manually once verify:agent passes:`);
    console.error(`  ${manualArmRemedy(SABRINA_AGENT_ID, versionId)}`);
    process.exit(1);
  }
  console.log("NEXT: npm run verify:agent, test calls, delete the temp key.");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
