/**
 * Live agent-prompt binding verification (audit #2, 2026-08-13 third
 * pass; extended fourth pass with recording/retention state, audit #1) —
 * the operator-invoked form of the SAME check /health now runs
 * continuously through src/lib/liveAgentConsistency.ts.
 *
 * Proves, on demand:
 *   1. the live agent's current version_id equals the armed
 *      approved_agent_version_id;
 *   2. the live prompt content equals the repo's spoken prompt region
 *      (blank-line-insensitive — the ElevenLabs editor strips them);
 *   3. the live first_message contains the required disclosure phrase;
 *   4. ElevenLabs' own platform privacy settings match the approved
 *      recording/retention policy (record_voice, retention_days) — the
 *      state audit #1 found silently divergent (recording on, retention
 *      forever, while the approved policy is off/90 days).
 *
 * Run after every prompt paste/publish, BEFORE re-arming
 * approved_agent_version_id, and again after arming to confirm the
 * binding closes.
 *
 * Requires ELEVENLABS_API_KEY plus the Supabase credentials
 * src/lib/supabase.ts already needs. Usage: npm run verify:agent
 */

import "dotenv/config";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { supabase } from "../src/lib/supabase";
import { evaluateLiveAgent, extractSpokenPrompt } from "../src/lib/liveAgentConsistency";

const PROMPT_FILE = join(__dirname, "..", "agent", "checkmate-group", "system-prompt.md");

function getRequiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`${name} is required to run this script. See .env.example.`);
  }
  return value;
}

async function main(): Promise<void> {
  const apiKey = getRequiredEnv("ELEVENLABS_API_KEY");

  const { data: businesses, error } = await supabase
    .from("businesses")
    .select(
      "business_id, agent_id, approved_agent_version_id, required_automated_disclosure_phrase, greeting, calls_recorded, data_retention_days"
    )
    .not("agent_id", "is", null);
  if (error) throw new Error(`businesses lookup failed: ${error.message}`);
  if (!businesses || businesses.length !== 1) {
    throw new Error(
      `expected exactly one business with an agent_id, found ${businesses?.length ?? 0} — per-business verification must replace this script before a second business is added`
    );
  }
  const business = businesses[0];
  if (business.agent_id === null) throw new Error("business has no agent_id");

  const response = await fetch(`https://api.elevenlabs.io/v1/convai/agents/${business.agent_id}`, {
    headers: { "xi-api-key": apiKey },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    throw new Error(`ElevenLabs agent fetch failed: HTTP ${response.status}`);
  }
  const agent = (await response.json()) as Record<string, unknown>;

  const problems = evaluateLiveAgent({
    agent,
    approvedVersionId: business.approved_agent_version_id,
    requiredDisclosurePhrase: business.required_automated_disclosure_phrase,
    approvedGreeting: business.greeting,
    callsRecorded: business.calls_recorded === true,
    dataRetentionDays: business.data_retention_days ?? 90,
    repoSpokenPrompt: extractSpokenPrompt(readFileSync(PROMPT_FILE, "utf8")),
  });

  const conversationConfig = (agent.conversation_config ?? {}) as Record<string, unknown>;
  const agentSection = (conversationConfig.agent ?? {}) as Record<string, unknown>;
  const promptSection = (agentSection.prompt ?? {}) as Record<string, unknown>;
  const platformSettings = (agent.platform_settings ?? {}) as Record<string, unknown>;
  const privacy = (platformSettings.privacy ?? {}) as Record<string, unknown>;

  console.log(`agent_id: ${business.agent_id}`);
  console.log(`live version_id: ${String(agent.version_id ?? "(none)")}`);
  console.log(`approved version: ${business.approved_agent_version_id ?? "(none)"}`);
  console.log(`llm: ${String(promptSection.llm ?? "(unknown)")}`);
  console.log(
    `elevenlabs privacy: record_voice=${String(privacy.record_voice)} retention_days=${String(privacy.retention_days)}`
  );
  console.log(
    `approved policy: calls_recorded=${String(business.calls_recorded)} data_retention_days=${String(business.data_retention_days)}`
  );
  if (problems.length === 0) {
    console.log(
      "PASS — live agent version, prompt content, disclosure greeting, and recording/retention state all match the approved policy."
    );
    return;
  }
  for (const problem of problems) console.error(`FAIL — ${problem}`);
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
