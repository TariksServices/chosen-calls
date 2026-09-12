/**
 * Revert the backup-LLM drift on Sabrina's agent (2026-09-08).
 *
 * verify:agent (first run of the multi-business live check, review pass
 * 13) caught real drift: live version agtvrsn_6801m1yzavebefjt2vw50c5c61ma
 * vs armed agtvrsn_8701m1yntra0fh7rbcdcprs3hnqt. Deep diff of the two
 * versions (GET ?version_id= vs bare GET) showed exactly two content
 * changes, made ~6:20pm ET Sep 7, most likely via the ElevenLabs
 * dashboard UI:
 *   1. prompt.backup_llm_config: preference "default" -> "override",
 *      order [gemini-2.5-flash, gpt-4o, gemini-2.5-flash-lite,
 *      claude-sonnet-4-5]. REVERTED HERE by operator decision (Tarik,
 *      2026-09-08): a Gemini-first fallback could resurrect the
 *      spoken-tool-syntax bug her line was moved to Haiku to escape.
 *   2. platform_settings.data_collection_scopes.buyer_financing_type
 *      removed — an orphan scope with no matching extraction field on
 *      her agent (copied from the demo). Accepted as-is, NOT restored:
 *      almost certainly platform-side cleanup, and re-adding an orphan
 *      buys nothing.
 *
 * This script deliberately RUNS on a drifted agent (reverting drift is
 * its whole purpose — the update-agent-* drift guards don't apply), but
 * it verifies the full known diff is resolved before arming: after the
 * PATCH it read-back-checks backup_llm_config, llm, tools, AND the
 * prompt against the repo file, then re-arms the gate on exactly one
 * business row.
 *
 * Requires ELEVENLABS_ADMIN_API_KEY (temp key — create, run, delete).
 * Usage: npx tsx scripts/revert-sabrina-backup-llm.ts
 */

import "dotenv/config";
import { readFileSync } from "node:fs";
import { extractSpokenPrompt, AGENT_PROMPT_FILES } from "../src/lib/liveAgentConsistency";

const SABRINA_AGENT_ID = "agent_8101m1y03f22fnwb4q5z5vjpa7vm";
const EXPECTED_DRIFTED_VERSION = "agtvrsn_6801m1yzavebefjt2vw50c5c61ma";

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
  const promptFile = AGENT_PROMPT_FILES[SABRINA_AGENT_ID];
  if (promptFile === undefined) throw new Error("Sabrina's agent is missing from AGENT_PROMPT_FILES");
  const repoPrompt = extractSpokenPrompt(readFileSync(promptFile, "utf8"));

  const agent = await api(adminKey, "GET", `/v1/convai/agents/${SABRINA_AGENT_ID}`);
  const liveVersion = String(agent.version_id ?? "");
  if (liveVersion !== EXPECTED_DRIFTED_VERSION) {
    console.error(
      `REFUSING: live version is ${liveVersion}, not the analyzed drifted version ${EXPECTED_DRIFTED_VERSION} — the agent changed again since the diff. Re-run the diff before reverting.`
    );
    process.exit(1);
  }
  // Arming re-signs the row (approved_agent_version_id is a signed field
  // since review pass 14) — src/lib/armAgentVersion.ts is the only writer.
  // Key and signature are checked BEFORE the PATCH (review pass 15) so a
  // refusal never lands after the live agent has already changed.
  const { assertArmable, armApprovedAgentVersion, describeArmResult, manualArmRemedy } = await import("../src/lib/armAgentVersion");
  const { getOperatorScriptHmacKey } = await import("../src/lib/approvedConfigSignature");
  const { supabase } = await import("../src/lib/supabase");
  const hmacKey = getOperatorScriptHmacKey();
  await assertArmable({ supabase, agentId: SABRINA_AGENT_ID, hmacKey });
  const prompt = ((agent.conversation_config as Dict).agent as Dict).prompt as Dict;
  const backupBefore = JSON.stringify(prompt.backup_llm_config);
  prompt.backup_llm_config = { preference: "default" };
  delete prompt.tool_ids;

  const patch = await api(adminKey, "PATCH", `/v1/convai/agents/${SABRINA_AGENT_ID}`, {
    conversation_config: { agent: { prompt } },
  });
  const versionId = String(patch.version_id ?? "");
  console.log(`PATCH OK — backup_llm_config ${backupBefore} -> {"preference":"default"} | new version: ${versionId}`);

  const check = await api(adminKey, "GET", `/v1/convai/agents/${SABRINA_AGENT_ID}`);
  const p2 = ((check.conversation_config as Dict).agent as Dict).prompt as Dict;
  const backup = (p2.backup_llm_config ?? {}) as Dict;
  const tools = ((p2.tools as Dict[]) ?? []).map((t) => t.name);
  const verify: [string, boolean][] = [
    ["backup_llm_config.preference is default", backup.preference === "default"],
    ["no custom backup order remains", backup.order === undefined || (Array.isArray(backup.order) && backup.order.length === 0)],
    ["llm is claude-haiku-4-5", p2.llm === "claude-haiku-4-5"],
    ["tools are exactly [end_call]", JSON.stringify(tools) === JSON.stringify(["end_call"])],
    ["prompt matches repo byte-for-byte", p2.prompt === repoPrompt],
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
  console.log("NEXT: npm run verify:agent (both must PASS), then delete the temp key.");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
