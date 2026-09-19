/**
 * One-shot agent creator for Sabrina McKinney with Keller Williams —
 * first real client (Phase 2, 2026-09-07).
 *
 * Copies the DEMO agent's live, tuned configuration (ASR keywords, turn
 * settings, voice, call limits, all 25 data-collection fields with
 * their amended descriptions, analysis/webhook settings) and creates a
 * NEW agent with exactly these differences:
 *   - name: "Sabrina McKinney with Keller Williams"
 *   - first_message: her confirmed greeting
 *   - prompt.prompt: agent/sabrina/system-prompt.md's spoken region
 *   - NO Cal.com tools (get_available_slots / book_meeting are filtered
 *     out; end_call is kept) and no tool_ids — no booking at her launch
 *
 * PLACEHOLDER GUARD (permanent rule from her onboarding README): this
 * script REFUSES to run if the '⟦' placeholder character appears
 * anywhere in the spoken prompt — an unswapped business-name token must
 * never reach a live line.
 *
 * The demo agent is never written to — it is read once, only as the
 * copy source.
 *
 * After a successful run this prints her agent_id + version_id: those
 * feed Phase 3 (businesses row + approval gate arming). The phone
 * number +15555550182 (imported 2026-09-07) is attached by this script
 * as its final step.
 *
 * Requires ELEVENLABS_ADMIN_API_KEY (temp ElevenAgents-Write key —
 * create, run, delete).
 *
 * Usage: npx tsx scripts/create-agent-sabrina.ts
 */

import "dotenv/config";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { extractSpokenPrompt } from "../src/lib/liveAgentConsistency";

const DEMO_AGENT_ID = "agent_3301kzecrhn3ea4rvtc06p89z10m";
const SABRINA_NAME = "Sabrina McKinney with Keller Williams";
const SABRINA_NUMBER = "+15555550182";
const SABRINA_GREETING =
  "Thank you for calling Sabrina McKinney with Keller Williams, this is an automated assistant. How can I help you today?";
// The two Cal.com webhook tools are removed for her launch; end_call
// (the system hangup tool) is the only tool her agent keeps.
const REMOVED_TOOLS = new Set(["get_available_slots", "book_meeting"]);
// platform_settings keys copied to the new agent. Deliberately an
// allowlist, not "everything": server-managed/bookkeeping keys
// (archived, smb_metadata, trust_context, testing, dashboards) are the
// platform's business, and cosmetic ones fall back to defaults fine.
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

type Dict = Record<string, unknown>;

async function api(adminKey: string, method: string, path: string, body?: unknown): Promise<Dict> {
  const res = await fetch(`https://api.elevenlabs.io${path}`, {
    method,
    headers: { "xi-api-key": adminKey, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as Dict;
  if (!res.ok) {
    // No secrets travel through these endpoints (the Cal.com tools and
    // their Authorization refs are exactly what this script REMOVES),
    // so printing validation detail is safe here — unlike the secrets
    // endpoint in update-agent-calcom.ts.
    throw new Error(`${method} ${path} failed: HTTP ${res.status} — ${JSON.stringify(json.detail ?? json).slice(0, 400)}`);
  }
  return json;
}

async function main(): Promise<void> {
  const adminKey = process.env.ELEVENLABS_ADMIN_API_KEY?.trim() ?? "";
  if (adminKey === "") {
    console.error("ELEVENLABS_ADMIN_API_KEY is not set — create a temp ElevenAgents-Write key, add it to .env, re-run, then delete the key.");
    process.exit(1);
  }

  const promptFile = join(__dirname, "..", "agent", "sabrina", "system-prompt.md");
  const spokenPrompt = extractSpokenPrompt(readFileSync(promptFile, "utf8"));
  if (spokenPrompt.includes("⟦")) {
    console.error("REFUSING: the spoken prompt still contains a ⟦placeholder⟧ token — swap it before pushing anything live.");
    process.exit(1);
  }
  if (!spokenPrompt.includes(SABRINA_GREETING.slice(0, 60))) {
    console.error("REFUSING: the spoken prompt's greeting does not match SABRINA_GREETING — keep prompt file and script in sync.");
    process.exit(1);
  }

  console.log("Reading demo agent config (read-only copy source)...");
  const demo = await api(adminKey, "GET", `/v1/convai/agents/${DEMO_AGENT_ID}`);

  const cc = structuredClone(demo.conversation_config) as Dict;
  const agent = cc.agent as Dict;
  agent.first_message = SABRINA_GREETING;
  const prompt = agent.prompt as Dict;
  prompt.prompt = spokenPrompt;
  const demoTools = (prompt.tools as Dict[] | undefined) ?? [];
  prompt.tools = demoTools.filter((t) => !REMOVED_TOOLS.has(String(t.name)));
  prompt.tool_ids = [];
  const keptTools = (prompt.tools as Dict[]).map((t) => t.name);
  if (keptTools.length !== 1 || keptTools[0] !== "end_call") {
    throw new Error(`unexpected tool set after filtering: ${JSON.stringify(keptTools)} — expected exactly [end_call]`);
  }

  const demoPs = demo.platform_settings as Dict;
  const ps: Dict = {};
  for (const key of PLATFORM_SETTINGS_KEYS) {
    if (demoPs[key] !== undefined && demoPs[key] !== null) ps[key] = demoPs[key];
  }
  const dcCount = Object.keys((ps.data_collection as Dict) ?? {}).length;
  if (dcCount !== 25) {
    throw new Error(`expected 25 data-collection fields copied from demo, got ${dcCount}`);
  }

  // ALREADY-EXISTS GUARD (review pass 19, 2026-09-19, finding 3). This
  // script is one-shot: a second run would create a second agent and
  // move her number onto it — callers answered by an agent with no
  // businesses row (every webhook refused 404), and the number census
  // turning that into a 503 for EVERY tenant's processing. Refuse when
  // her number is already assigned to any agent, or an agent already
  // carries her name.
  console.log("Checking that this has not already been run...");
  const existingNumbers = await api(adminKey, "GET", "/v1/convai/phone-numbers");
  const existingList = (Array.isArray(existingNumbers) ? existingNumbers : (existingNumbers.phone_numbers as Dict[])) ?? [];
  const existingTarget = (existingList as Dict[]).find((n) => n.phone_number === SABRINA_NUMBER);
  const alreadyAssigned = (existingTarget?.assigned_agent as Dict | null)?.agent_id ?? existingTarget?.agent_id ?? null;
  if (alreadyAssigned !== null && alreadyAssigned !== undefined && String(alreadyAssigned) !== "") {
    console.error(
      `REFUSING: ${SABRINA_NUMBER} is already assigned to agent ${String(alreadyAssigned)} — this script has already been run. Re-running would create a duplicate agent and steal the live number. Nothing was changed.`
    );
    process.exit(1);
  }
  const agentSearch = await api(adminKey, "GET", `/v1/convai/agents?search=${encodeURIComponent(SABRINA_NAME)}&page_size=30`);
  const agentsFound = ((agentSearch.agents as Dict[] | undefined) ?? []).filter((a) => a.name === SABRINA_NAME);
  if (agentsFound.length > 0) {
    console.error(
      `REFUSING: an agent named "${SABRINA_NAME}" already exists (${agentsFound.map((a) => String(a.agent_id)).join(", ")}). Nothing was changed.`
    );
    process.exit(1);
  }

  console.log("Creating Sabrina's agent...");
  const created = await api(adminKey, "POST", "/v1/convai/agents/create", {
    name: SABRINA_NAME,
    conversation_config: cc,
    platform_settings: ps,
  });
  const agentId = String(created.agent_id ?? "");
  if (agentId === "") throw new Error(`create returned no agent_id: ${JSON.stringify(created).slice(0, 200)}`);
  console.log(`created agent_id: ${agentId}`);

  // Read back and verify the parts that matter before attaching a number.
  const check = await api(adminKey, "GET", `/v1/convai/agents/${agentId}`);
  const ccBack = check.conversation_config as Dict;
  const agentBack = ccBack.agent as Dict;
  const promptBack = agentBack.prompt as Dict;
  const toolsBack = ((promptBack.tools as Dict[] | undefined) ?? []).map((t) => t.name);
  const backPs = check.platform_settings as Dict;
  const backLimits = (backPs.call_limits as Dict) ?? {};
  const verify: [string, boolean][] = [
    ["greeting matches", agentBack.first_message === SABRINA_GREETING],
    ["prompt matches repo spoken region byte-for-byte", promptBack.prompt === spokenPrompt],
    ["tools are exactly [end_call]", JSON.stringify(toolsBack) === JSON.stringify(["end_call"])],
    ["no tool_ids", ((promptBack.tool_ids as unknown[]) ?? []).length === 0],
    ["25 data-collection fields", Object.keys((backPs.data_collection as Dict) ?? {}).length === 25],
    ["bursting disabled", backLimits.bursting_enabled === false],
    ["daily call limit 50", backLimits.daily_limit === 50],
    ["LLM copied", promptBack.llm === (demo.conversation_config as Dict & { agent: { prompt: Dict } }).agent.prompt.llm],
  ];
  let allOk = true;
  for (const [label, ok] of verify) {
    console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}`);
    if (!ok) allOk = false;
  }
  if (!allOk) {
    console.error("Read-back verification FAILED — number NOT attached. Inspect the agent in the dashboard before retrying.");
    process.exit(1);
  }

  console.log("Attaching phone number...");
  const numbers = await api(adminKey, "GET", "/v1/convai/phone-numbers");
  const list = (Array.isArray(numbers) ? numbers : (numbers.phone_numbers as Dict[])) ?? [];
  const target = (list as Dict[]).find((n) => n.phone_number === SABRINA_NUMBER);
  if (!target) throw new Error(`${SABRINA_NUMBER} not found among imported phone numbers — was the ElevenLabs import completed?`);
  const phoneId = String(target.phone_number_id);
  await api(adminKey, "PATCH", `/v1/convai/phone-numbers/${phoneId}`, { agent_id: agentId });
  const numCheck = await api(adminKey, "GET", `/v1/convai/phone-numbers/${phoneId}`);
  const assigned = (numCheck.assigned_agent as Dict | null)?.agent_id ?? numCheck.agent_id ?? null;
  console.log(`  number ${SABRINA_NUMBER} (${phoneId}) -> agent ${String(assigned)}`);
  if (String(assigned) !== agentId) {
    console.error("WARNING: number read-back does not show her agent — check the Phone Numbers page in the dashboard.");
    process.exitCode = 1;
  }

  console.log("\nDONE. For Phase 3 (businesses row + gate arming):");
  console.log(`  agent_id:   ${agentId}`);
  console.log(`  version_id: ${String(check.version_id)}`);
  console.log("NEXT: delete the temp admin key from the ElevenLabs dashboard and strip it from .env.");
}

main().catch((err) => {
  console.error("create-agent-sabrina failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
