/**
 * Model bake-off setup (2026-09-08): create a FULL COPY of the demo
 * agent — same prompt, same 25 extraction fields, ALL tools ON
 * (get_available_slots, book_meeting, end_call; the point is to see
 * whether the candidate model ever emits tool syntax as text) — with
 * the LLM swapped to the candidate, then point the DEMO phone number
 * (+15717081709) at it for the test window.
 *
 * The demo agent itself is never written to; its gate stays armed.
 * Sabrina's line is untouched. Calls on the bake-off agent bypass the
 * lead pipeline by design (no business row) — results are read from
 * the ElevenLabs API.
 *
 * REVERT (end of test): point the number back at the demo agent —
 *   PATCH /v1/convai/phone-numbers/<phone_id> {"agent_id": DEMO_AGENT_ID}
 * (this script prints the exact phone_id).
 *
 * Requires ELEVENLABS_ADMIN_API_KEY (temp key — create, run, delete).
 * Usage: npx tsx scripts/create-bakeoff-agent.ts
 */

import "dotenv/config";

const DEMO_AGENT_ID = "agent_3301kzecrhn3ea4rvtc06p89z10m";
const CANDIDATE_LLM = "claude-haiku-4-5";
const BAKEOFF_NAME = "BAKEOFF — Claude Haiku 4.5 (demo copy)";
const DEMO_NUMBER = "+15717081709";

type Dict = Record<string, unknown>;

async function api(adminKey: string, method: string, path: string, body?: unknown): Promise<Dict> {
  const res = await fetch(`https://api.elevenlabs.io${path}`, {
    method,
    headers: { "xi-api-key": adminKey, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as Dict;
  if (!res.ok) {
    throw new Error(`${method} ${path} failed: HTTP ${res.status} — ${JSON.stringify(json.detail ?? json).slice(0, 400)}`);
  }
  return json;
}

const PLATFORM_SETTINGS_KEYS = [
  "evaluation",
  "data_collection",
  "data_collection_scopes",
  "analysis_items",
  "analysis_llm",
  "overrides",
  "workspace_overrides",
  "auth",
  "call_limits",
  "privacy",
  "guardrails",
  "safety",
  "summary_language",
] as const;

async function main(): Promise<void> {
  const adminKey = process.env.ELEVENLABS_ADMIN_API_KEY?.trim() ?? "";
  if (adminKey === "") {
    console.error("ELEVENLABS_ADMIN_API_KEY is not set.");
    process.exit(1);
  }

  console.log("Reading demo agent (read-only copy source)...");
  const demo = await api(adminKey, "GET", `/v1/convai/agents/${DEMO_AGENT_ID}`);
  const cc = structuredClone(demo.conversation_config) as Dict;
  const prompt = (cc.agent as Dict).prompt as Dict;
  const llmBefore = prompt.llm;
  prompt.llm = CANDIDATE_LLM;
  // Gemini-specific reasoning knobs are rejected by Claude models
  // (422 "Reasoning effort is not supported for this LLM").
  prompt.reasoning_effort = null;
  prompt.thinking_budget = null;
  prompt.enable_reasoning_summary = false;
  // Tools: keep the full demo tool defs (incl. Cal.com webhook tools
  // with their workspace-secret Authorization refs); let the server
  // register fresh tool ids for the new agent.
  prompt.tool_ids = [];
  const toolNames = ((prompt.tools as Dict[]) ?? []).map((t) => t.name);

  const demoPs = demo.platform_settings as Dict;
  const ps: Dict = {};
  for (const key of PLATFORM_SETTINGS_KEYS) {
    if (demoPs[key] !== undefined && demoPs[key] !== null) ps[key] = demoPs[key];
  }

  console.log(`Creating bake-off agent (llm ${String(llmBefore)} -> ${CANDIDATE_LLM}; tools: ${toolNames.join(", ")})...`);
  const created = await api(adminKey, "POST", "/v1/convai/agents/create", {
    name: BAKEOFF_NAME,
    conversation_config: cc,
    platform_settings: ps,
  });
  const agentId = String(created.agent_id ?? "");
  if (agentId === "") throw new Error("create returned no agent_id");
  console.log(`bake-off agent_id: ${agentId}`);

  const check = await api(adminKey, "GET", `/v1/convai/agents/${agentId}`);
  const p2 = ((check.conversation_config as Dict).agent as Dict).prompt as Dict;
  const backTools = ((p2.tools as Dict[]) ?? []).map((t) => t.name).sort();
  const verify: [string, boolean][] = [
    ["llm is claude-haiku-4-5", p2.llm === CANDIDATE_LLM],
    ["prompt matches demo byte-for-byte", p2.prompt === prompt.prompt],
    ["all 3 tools present", JSON.stringify(backTools) === JSON.stringify(["book_meeting", "end_call", "get_available_slots"])],
    ["25 data-collection fields", Object.keys(((check.platform_settings as Dict).data_collection as Dict) ?? {}).length === 25],
  ];
  let ok = true;
  for (const [label, pass] of verify) {
    console.log(`  ${pass ? "PASS" : "FAIL"}  ${label}`);
    if (!pass) ok = false;
  }
  if (!ok) {
    console.error("Verification failed — number NOT flipped.");
    process.exit(1);
  }

  console.log("Pointing the demo number at the bake-off agent...");
  const numbers = await api(adminKey, "GET", "/v1/convai/phone-numbers");
  const list = (Array.isArray(numbers) ? numbers : (numbers.phone_numbers as Dict[])) ?? [];
  const target = (list as Dict[]).find((n) => n.phone_number === DEMO_NUMBER);
  if (!target) throw new Error(`${DEMO_NUMBER} not found among imported numbers`);
  const phoneId = String(target.phone_number_id);
  await api(adminKey, "PATCH", `/v1/convai/phone-numbers/${phoneId}`, { agent_id: agentId });
  const numCheck = await api(adminKey, "GET", `/v1/convai/phone-numbers/${phoneId}`);
  const assigned = (numCheck.assigned_agent as Dict | null)?.agent_id ?? numCheck.agent_id ?? null;
  console.log(`  ${DEMO_NUMBER} (${phoneId}) -> ${String(assigned)}`);
  if (String(assigned) !== agentId) {
    console.error("WARNING: number read-back does not show the bake-off agent.");
    process.exitCode = 1;
    return;
  }
  console.log(`\nLINE IS HOT. Revert when done:`);
  console.log(`  PATCH /v1/convai/phone-numbers/${phoneId} {"agent_id": "${DEMO_AGENT_ID}"}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
