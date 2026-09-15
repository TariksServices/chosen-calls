/**
 * Generic prompt-only agent updater (2026-08-26): PATCHes the live
 * agent's prompt.prompt from the repo's spoken region
 * (extractSpokenPrompt on agent/checkmate-group/system-prompt.md) and
 * nothing else. Use this for prompt-only cycles instead of writing a
 * bespoke script each time — tool config, extraction descriptions, and
 * ASR keywords are deliberately untouched.
 *
 * Requires ELEVENLABS_ADMIN_API_KEY (temp ElevenAgents-Write key —
 * create, run, delete). After a successful run: re-arm the gate on the
 * printed new version, run verify:agent, then delete the temp key.
 *
 * Usage: npm run update:agent-prompt
 */

import "dotenv/config";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { extractSpokenPrompt } from "../src/lib/liveAgentConsistency";

const AGENT_ID = "agent_3301kzecrhn3ea4rvtc06p89z10m";

async function main(): Promise<void> {
  const adminKey = process.env.ELEVENLABS_ADMIN_API_KEY?.trim() ?? "";
  if (adminKey === "") {
    console.error("ELEVENLABS_ADMIN_API_KEY is not set — create a temp ElevenAgents-Write key, add it to .env, re-run, then delete the key.");
    process.exit(1);
  }

  const promptFile = join(__dirname, "..", "agent", "checkmate-group", "system-prompt.md");
  const spokenPrompt = extractSpokenPrompt(readFileSync(promptFile, "utf8"));

  const patch = await fetch(`https://api.elevenlabs.io/v1/convai/agents/${AGENT_ID}`, {
    method: "PATCH",
    headers: { "xi-api-key": adminKey, "Content-Type": "application/json" },
    body: JSON.stringify({ conversation_config: { agent: { prompt: { prompt: spokenPrompt } } } }),
  });
  const result = (await patch.json()) as { version_id?: string; detail?: unknown };
  if (!patch.ok) throw new Error(`PATCH failed: ${JSON.stringify(result.detail ?? result).slice(0, 300)}`);

  console.log("PATCH OK — prompt updated from repo spoken region");
  console.log(`new version_id: ${result.version_id}`);
  console.log("NEXT: re-arm the approval gate on this version (npm run arm:agent-version), run verify:agent, then npm run readiness:fingerprint and set READINESS_APPROVED_FINGERPRINT on Render to the printed value BEFORE pushing the prompt file (the fingerprint covers it), then delete the temp key.");
}

main().catch((err) => {
  console.error("update:agent-prompt failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
