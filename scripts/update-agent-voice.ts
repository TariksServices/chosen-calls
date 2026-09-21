/**
 * Change an agent's TTS voice (2026-09-21, Sabrina asked for a female
 * voice). PATCHes ONLY conversation_config.tts.voice_id, then reads
 * back and re-arms the gate.
 *
 * The voice is VERIFIED before the PATCH: GET /v1/voices/{id} must
 * return a voice whose name matches --expect-name (a typo'd or retired
 * id would otherwise be pushed live and only fail on the first call).
 * That lookup needs the "Voices: Read" permission on the temp key —
 * create it with ElevenAgents Write + Voices Read. Without Voices Read
 * the script REFUSES (never patches an unverified id).
 *
 * Drift guard as every agent script: key + signature checked BEFORE the
 * PATCH; live version must be the approved one; arm right after.
 *
 * Usage: npm run update:agent-voice -- <demo|sabrina> --voice <voice_id> --expect-name <Name>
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

function arg(flag: string): string | null {
  const i = process.argv.indexOf(flag);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1].trim() : null;
}

async function main(): Promise<void> {
  const label = (process.argv[2] ?? "").trim().toLowerCase();
  const agentId = agentIdForKillSwitchLabel(label);
  const voiceId = arg("--voice");
  const expectName = arg("--expect-name");
  if (agentId === null || voiceId === null || expectName === null || !/^[A-Za-z0-9]{10,40}$/.test(voiceId)) {
    console.error("Usage: npm run update:agent-voice -- <demo|sabrina> --voice <voice_id> --expect-name <Name>");
    process.exit(1);
  }
  const adminKey = process.env.ELEVENLABS_ADMIN_API_KEY?.trim() ?? "";
  if (adminKey === "") {
    console.error("ELEVENLABS_ADMIN_API_KEY is not set — create a temp key (ElevenAgents Write + Voices Read), add it to .env, re-run, then delete the key.");
    process.exit(1);
  }

  // 1. Verify the voice exists and is what we think it is.
  const voice = await api(adminKey, "GET", `/v1/voices/${voiceId}`);
  if (voice.status !== 200 || typeof voice.json.name !== "string") {
    console.error(`REFUSING: could not verify voice ${voiceId} (HTTP ${voice.status}: ${JSON.stringify(voice.json).slice(0, 200)}). The temp key needs Voices: Read, and the id must exist. Nothing was patched.`);
    process.exit(1);
  }
  const labels = (voice.json.labels as Dict | undefined) ?? {};
  console.log(`voice ${voiceId}: "${String(voice.json.name)}" (${String(voice.json.category)}) labels=${JSON.stringify(labels)}`);
  // Premade names carry a descriptor suffix ("Sarah - Mature, Reassuring,
  // Confident"); the plain name is enough to prove it is the right voice.
  if (!String(voice.json.name).toLowerCase().startsWith(expectName.toLowerCase())) {
    console.error(`REFUSING: voice name is "${String(voice.json.name)}", expected "${expectName}". Nothing was patched.`);
    process.exit(1);
  }

  // 2. Drift guard.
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
  const tts = ((agent.json.conversation_config as Dict).tts as Dict | undefined) ?? {};
  const before = String(tts.voice_id);
  if (before === voiceId) {
    console.log(`voice already ${voiceId} — nothing to do (version ${liveVersionBefore} stays armed).`);
    return;
  }

  // 3. PATCH only the voice id.
  const patch = await api(adminKey, "PATCH", `/v1/convai/agents/${agentId}`, {
    conversation_config: { tts: { voice_id: voiceId } },
  });
  if (patch.status !== 200) throw new Error(`PATCH failed: HTTP ${patch.status} ${JSON.stringify(patch.json).slice(0, 300)}`);
  const versionId = String(patch.json.version_id ?? "");
  console.log(`PATCH OK — voice ${before} -> ${voiceId} ("${String(voice.json.name)}") | new version: ${versionId}`);

  // 4. Read back: voice changed, nothing else in tts drifted.
  const check = await api(adminKey, "GET", `/v1/convai/agents/${agentId}`);
  const tts2 = ((check.json.conversation_config as Dict).tts as Dict | undefined) ?? {};
  const untouched = ["model_id", "stability", "similarity_boost", "speed", "optimize_streaming_latency"] as const;
  const verify: [string, boolean][] = [
    ["voice_id is the requested voice", tts2.voice_id === voiceId],
    ...untouched.map((k): [string, boolean] => [`tts.${k} unchanged`, JSON.stringify(tts2[k]) === JSON.stringify(tts[k])]),
    ["first_message unchanged", ((check.json.conversation_config as Dict).agent as Dict).first_message === ((agent.json.conversation_config as Dict).agent as Dict).first_message],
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
  console.log("NEXT: npm run verify:agent (must PASS); make a test call; delete the temp key. (No prompt/config file changed, so the readiness fingerprint is unchanged.)");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
