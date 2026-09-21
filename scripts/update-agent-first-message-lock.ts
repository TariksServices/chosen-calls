/**
 * Make the first message uninterruptible (queued 2026-09-21): sets
 * conversation_config.agent.disable_first_message_interruptions = true
 * so the greeting — which carries the "automated assistant" disclosure
 * — always finishes even when the caller talks over it (a 2026-09-21
 * test call cut it at "this is an automated...").
 *
 * PATCHes ONLY that field, reads back, re-arms the gate. Drift guard as
 * every agent script. No prompt/config file changes, so the readiness
 * fingerprint is unchanged.
 *
 * Requires ELEVENLABS_ADMIN_API_KEY (temp ElevenAgents-Write key —
 * create, run, delete).
 *
 * Usage: npm run update:agent-first-message-lock -- <demo|sabrina>
 */

import "dotenv/config";
import { agentIdForKillSwitchLabel } from "../src/lib/agentLabels";

type Dict = Record<string, unknown>;

async function api(key: string, method: string, path: string, body?: unknown): Promise<{ status: number; json: Dict }> {
  const r = await fetch(`https://api.elevenlabs.io${path}`, {
    method,
    headers: { "xi-api-key": key, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json: Dict;
  try {
    json = JSON.parse(text) as Dict;
  } catch {
    json = { raw: text.slice(0, 300) };
  }
  return { status: r.status, json };
}

async function main(): Promise<void> {
  const label = (process.argv[2] ?? "").trim().toLowerCase();
  const agentId = agentIdForKillSwitchLabel(label);
  if (agentId === null) {
    console.error("Usage: npm run update:agent-first-message-lock -- <demo|sabrina>");
    process.exit(1);
  }
  const adminKey = process.env.ELEVENLABS_ADMIN_API_KEY?.trim() ?? "";
  if (adminKey === "") {
    console.error("ELEVENLABS_ADMIN_API_KEY is not set — create a temp ElevenAgents-Write key, add it to .env, re-run, then delete the key.");
    process.exit(1);
  }

  const { assertArmable, armApprovedAgentVersion, describeArmResult, manualArmRemedy } = await import("../src/lib/armAgentVersion");
  const { getOperatorScriptHmacKey } = await import("../src/lib/approvedConfigSignature");
  const { supabase } = await import("../src/lib/supabase");
  const hmacKey = getOperatorScriptHmacKey();
  const { approvedVersionId: approvedBefore } = await assertArmable({ supabase, agentId, hmacKey });

  const agent = await api(adminKey, "GET", `/v1/convai/agents/${agentId}`);
  if (agent.status !== 200) throw new Error(`agent read failed: HTTP ${agent.status}`);
  const liveVersionBefore = typeof agent.json.version_id === "string" ? agent.json.version_id : null;
  if (liveVersionBefore === null || liveVersionBefore !== approvedBefore) {
    console.error(`REFUSED — live version ${String(liveVersionBefore)} is not the approved version ${String(approvedBefore)}: the live config contains unapproved changes. Run npm run verify:agent, resolve the drift, then re-run. Nothing was patched.`);
    process.exit(1);
  }
  const agentCfg = ((agent.json.conversation_config as Dict).agent as Dict | undefined) ?? {};
  const before = agentCfg.disable_first_message_interruptions;
  if (before === true) {
    console.log(`disable_first_message_interruptions is already true — nothing to do (version ${liveVersionBefore} stays armed).`);
    return;
  }

  const patch = await api(adminKey, "PATCH", `/v1/convai/agents/${agentId}`, {
    conversation_config: { agent: { disable_first_message_interruptions: true } },
  });
  if (patch.status !== 200) throw new Error(`PATCH failed: HTTP ${patch.status} ${JSON.stringify(patch.json).slice(0, 300)}`);
  const versionId = String(patch.json.version_id ?? "");
  console.log(`PATCH OK — disable_first_message_interruptions ${String(before)} -> true | new version: ${versionId}`);

  const check = await api(adminKey, "GET", `/v1/convai/agents/${agentId}`);
  const cfg2 = ((check.json.conversation_config as Dict).agent as Dict | undefined) ?? {};
  const verify: [string, boolean][] = [
    ["disable_first_message_interruptions is true", cfg2.disable_first_message_interruptions === true],
    ["first_message unchanged", cfg2.first_message === agentCfg.first_message],
    ["prompt unchanged", JSON.stringify((cfg2.prompt as Dict | undefined)?.prompt) === JSON.stringify((agentCfg.prompt as Dict | undefined)?.prompt)],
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
  console.log("NEXT: npm run verify:agent (must PASS); make a test call and talk over the greeting — it should finish; delete the temp key. (No file changed, so the readiness fingerprint is unchanged.)");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
