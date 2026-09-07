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

  const { supabase } = await import("../src/lib/supabase");
  const { data, error } = await supabase
    .from("businesses")
    .update({ approved_agent_version_id: versionId })
    .eq("agent_id", SABRINA_AGENT_ID)
    .select("business_id");
  if (error) throw new Error(`gate re-arm failed: ${error.message}`);
  // Zero rows = gate still armed on the OLD version; webhooks for this
  // agent fail-close. Never report that as success (review pass 13).
  if ((data?.length ?? 0) !== 1) {
    console.error(`gate re-arm matched ${data?.length ?? 0} business rows (expected exactly 1) — arm manually:`);
    console.error(`  update businesses set approved_agent_version_id = '${versionId}' where agent_id = '${SABRINA_AGENT_ID}';`);
    process.exit(1);
  }
  console.log(`gate re-armed on 1 business row -> ${versionId}`);
  console.log("NEXT: npm run verify:agent, test calls, delete the temp key.");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
