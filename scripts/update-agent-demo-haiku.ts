/**
 * Demo agent: adopt Claude Haiku 4.5 + bake-off prompt fixes, and
 * revert the demo number (2026-09-08, bake-off verdict).
 *
 * Bake-off result (6 calls, 15 tool invocations): zero tool-syntax
 * emissions, all safety gates passed, latency mean 1.71s vs Gemini's
 * 4.25s with no stalls (Gemini worst turn: 73s). Decision: demo runs
 * Haiku WITH tools; Sabrina stays zero-tool Gemini for launch (one
 * change at a time).
 *
 * Does, in order:
 *   1. PATCH the demo agent: prompt.prompt from the repo file (with
 *      the three bake-off fixes: weekday-date double-check, email
 *      no-spaces rule, speakable business-hours gloss), llm ->
 *      claude-haiku-4-5, Gemini reasoning knobs cleared.
 *   2. Re-arm the demo business's gate on the new version.
 *   3. Point +15717081709 back at the demo agent (ending the bake-off
 *      window; the bake-off agent is kept, unattached, for records).
 *
 * NOTE: the Section 6 business-hours text changed, so the local .env's
 * FAQ_ANSWER_BUSINESS_HOURS was synced byte-identically in the same
 * change — the RENDER ENV GROUP needs the same value pasted by the
 * operator, or the web service's FAQ equality check fails on next
 * deploy.
 *
 * Requires ELEVENLABS_ADMIN_API_KEY (temp key — create, run, delete).
 * Usage: npx tsx scripts/update-agent-demo-haiku.ts
 */

import "dotenv/config";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { extractSpokenPrompt } from "../src/lib/liveAgentConsistency";

const DEMO_AGENT_ID = "agent_3301kzecrhn3ea4rvtc06p89z10m";
const DEMO_NUMBER = "+15717081709";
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
    readFileSync(join(__dirname, "..", "agent", "checkmate-group", "system-prompt.md"), "utf8")
  );

  const demo = await api(adminKey, "GET", `/v1/convai/agents/${DEMO_AGENT_ID}`);

  // Drift guard (review pass 14): this script reads the WHOLE live prompt
  // object and PATCHes it back, then re-arms — so anything unapproved
  // already on the live agent (a dashboard Publish) would be carried
  // into the PATCH and then blessed. Refuse unless the live version IS
  // the armed one. Nothing has been patched at this point.
  const { assertArmable, armApprovedAgentVersion, describeArmResult, manualArmRemedy } = await import("../src/lib/armAgentVersion");
  const { getApprovedConfigHmacKey } = await import("../src/lib/approvedConfigSignature");
  const { supabase } = await import("../src/lib/supabase");
  const hmacKey = getApprovedConfigHmacKey(); // resolved BEFORE the PATCH: a missing key must refuse here, not after
  const liveVersionBefore = typeof demo.version_id === "string" ? demo.version_id : null;
  // Signature checked BEFORE the PATCH too (review pass 15): an unsigned/
  // invalid row would make the post-PATCH arm refuse, stranding the
  // live agent on a new version with the gate stuck on the old one.
  const { approvedVersionId: approvedBefore } = await assertArmable({ supabase, agentId: DEMO_AGENT_ID, hmacKey });
  if (liveVersionBefore === null || liveVersionBefore !== approvedBefore) {
    console.error(`REFUSED — live version ${String(liveVersionBefore)} is not the approved version ${String(approvedBefore)}: the live config contains unapproved changes (a dashboard Publish?). Run npm run verify:agent, resolve the drift, then re-run. Nothing was patched.`);
    process.exit(1);
  }
  const prompt = ((demo.conversation_config as Dict).agent as Dict).prompt as Dict;
  const llmBefore = prompt.llm;
  prompt.prompt = spokenPrompt;
  prompt.llm = NEW_LLM;
  prompt.reasoning_effort = null;
  prompt.thinking_budget = null;
  prompt.enable_reasoning_summary = false;
  // The agent GET returns both tools (full defs) and tool_ids; a PATCH
  // accepts only one of the two. Send the defs, drop the id list.
  delete prompt.tool_ids;

  const patch = await api(adminKey, "PATCH", `/v1/convai/agents/${DEMO_AGENT_ID}`, {
    conversation_config: { agent: { prompt } },
  });
  const versionId = String(patch.version_id ?? "");
  console.log(`PATCH OK — llm ${String(llmBefore)} -> ${NEW_LLM} | new version: ${versionId}`);

  const check = await api(adminKey, "GET", `/v1/convai/agents/${DEMO_AGENT_ID}`);
  const p2 = ((check.conversation_config as Dict).agent as Dict).prompt as Dict;
  const tools = ((p2.tools as Dict[]) ?? []).map((t) => t.name).sort();
  const verify: [string, boolean][] = [
    ["llm is claude-haiku-4-5", p2.llm === NEW_LLM],
    ["prompt matches repo (with fixes)", p2.prompt === spokenPrompt],
    ["all 3 tools still present", JSON.stringify(tools) === JSON.stringify(["book_meeting", "end_call", "get_available_slots"])],
  ];
  let ok = true;
  for (const [label, pass] of verify) {
    console.log(`  ${pass ? "PASS" : "FAIL"}  ${label}`);
    if (!pass) ok = false;
  }
  if (!ok || versionId === "") {
    console.error("Verification failed — gate NOT re-armed, number NOT reverted.");
    process.exit(1);
  }

  try {
    const armed = await armApprovedAgentVersion({ supabase, agentId: DEMO_AGENT_ID, versionId, hmacKey });
    console.log(describeArmResult(armed, DEMO_AGENT_ID, versionId));
  } catch (err) {
    console.error(`gate re-arm FAILED (${err instanceof Error ? err.message : String(err)}) — the gate stays fail-closed on the previous version. Arm manually once verify:agent passes:`);
    console.error(`  ${manualArmRemedy(DEMO_AGENT_ID, versionId)}`);
    process.exit(1);
  }

  const numbers = await api(adminKey, "GET", "/v1/convai/phone-numbers");
  const list = (Array.isArray(numbers) ? numbers : (numbers.phone_numbers as Dict[])) ?? [];
  const target = (list as Dict[]).find((n) => n.phone_number === DEMO_NUMBER);
  if (!target) throw new Error(`${DEMO_NUMBER} not found`);
  const phoneId = String(target.phone_number_id);
  await api(adminKey, "PATCH", `/v1/convai/phone-numbers/${phoneId}`, { agent_id: DEMO_AGENT_ID });
  const numCheck = await api(adminKey, "GET", `/v1/convai/phone-numbers/${phoneId}`);
  const assigned = (numCheck.assigned_agent as Dict | null)?.agent_id ?? numCheck.agent_id ?? null;
  console.log(`number reverted: ${DEMO_NUMBER} -> ${String(assigned)} ${String(assigned) === DEMO_AGENT_ID ? "(demo agent, OK)" : "(UNEXPECTED)"}`);
  console.log("NEXT: npm run verify:agent, cancel test bookings, paste the new FAQ_ANSWER_BUSINESS_HOURS into the Render env group, delete the temp key.");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
