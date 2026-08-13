/**
 * Live agent-prompt binding verification (audit #2, 2026-08-13 third
 * pass) — makes the previously-manual "does the live ElevenLabs agent
 * actually run the approved prompt?" check executable and repeatable.
 *
 * The approval chain has a gap this script closes operationally: the
 * readiness fingerprint hashes the LOCAL prompt file, and the webhook/
 * reconciliation gates compare only version_id/environment strings — no
 * runtime component ever proves the approved version's CONTENT matches
 * the repository. This script proves exactly that, on demand:
 *
 *   1. Reads THE business row (agent_id + approved_agent_version_id) —
 *      the same source webhook routing trusts.
 *   2. Fetches the live agent config from the ElevenLabs API with the
 *      operator's own key (authenticated outbound request, same trust
 *      model as the reconciliation worker).
 *   3. FAILS unless the live agent's current version_id equals the
 *      approved_agent_version_id the gate is armed with.
 *   4. FAILS unless the live prompt's content equals the repo's spoken
 *      prompt region (agent/checkmate-group/system-prompt.md between the
 *      spoken-prompt markers, HTML comments stripped) — compared line by
 *      line ignoring blank lines, because the ElevenLabs editor strips
 *      them from pastes without changing meaning.
 *   5. FAILS unless the live first_message contains the required
 *      automated-disclosure phrase (case-insensitive).
 *
 * Run it after every prompt paste/publish, BEFORE re-arming
 * approved_agent_version_id — and any time an audit needs proof the live
 * agent matches what was reviewed. This is an operator tool, not a
 * runtime gate: continuous enforcement would put an external API on the
 * webhook hot path and is deliberately out of scope (documented in the
 * audit disposition).
 *
 * Requires ELEVENLABS_API_KEY plus the Supabase credentials
 * src/lib/supabase.ts already needs. Usage: npm run verify:agent
 */

import "dotenv/config";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { supabase } from "../src/lib/supabase";

const PROMPT_FILE = join(__dirname, "..", "agent", "checkmate-group", "system-prompt.md");
const SPOKEN_START = "<!-- spoken-prompt:start -->";
const SPOKEN_END = "<!-- spoken-prompt:end -->";

function getRequiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`${name} is required to run this script. See .env.example.`);
  }
  return value;
}

// Same extraction the paste flow performs: the region between the exact
// marker lines, with HTML comments (single- and multi-line) removed.
export function extractSpokenPrompt(markdown: string): string {
  const lines = markdown.split("\n");
  const out: string[] = [];
  let inPrompt = false;
  let inComment = false;
  for (const line of lines) {
    if (line === SPOKEN_START) {
      inPrompt = true;
      continue;
    }
    if (line === SPOKEN_END) {
      inPrompt = false;
      continue;
    }
    if (!inPrompt) continue;
    if (inComment) {
      if (line.includes("-->")) inComment = false;
      continue;
    }
    if (/^\s*<!--/.test(line)) {
      if (!line.includes("-->")) inComment = true;
      continue;
    }
    out.push(line);
  }
  return out.join("\n");
}

// Blank lines are insignificant: the ElevenLabs editor strips them from
// pasted prompts without changing what the model reads.
function significantLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== "");
}

async function main(): Promise<void> {
  const apiKey = getRequiredEnv("ELEVENLABS_API_KEY");
  const failures: string[] = [];

  const { data: businesses, error } = await supabase
    .from("businesses")
    .select("business_id, agent_id, approved_agent_version_id, required_automated_disclosure_phrase")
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
  const agent = (await response.json()) as {
    version_id?: unknown;
    conversation_config?: {
      agent?: { first_message?: unknown; prompt?: { prompt?: unknown; llm?: unknown } };
    };
  };

  const liveVersionId = typeof agent.version_id === "string" ? agent.version_id : null;
  const livePrompt =
    typeof agent.conversation_config?.agent?.prompt?.prompt === "string"
      ? agent.conversation_config.agent.prompt.prompt
      : null;
  const liveFirstMessage =
    typeof agent.conversation_config?.agent?.first_message === "string"
      ? agent.conversation_config.agent.first_message
      : null;

  // 1. Version binding: what's live must be what the gate is armed with.
  if (business.approved_agent_version_id === null) {
    failures.push("approved_agent_version_id is NULL — the gate is not armed; nothing is approved");
  } else if (liveVersionId === null) {
    failures.push("live agent response carried no version_id string");
  } else if (liveVersionId !== business.approved_agent_version_id) {
    failures.push(
      `live agent version ${liveVersionId} is NOT the approved version ${business.approved_agent_version_id} — the live agent's current config was never approved (or the gate needs re-arming after a deliberate publish)`
    );
  }

  // 2. Content binding: the live prompt must match the repo's spoken region.
  if (livePrompt === null) {
    failures.push("live agent response carried no prompt string");
  } else {
    const repoLines = significantLines(extractSpokenPrompt(readFileSync(PROMPT_FILE, "utf8")));
    const liveLines = significantLines(livePrompt);
    if (repoLines.length !== liveLines.length) {
      failures.push(
        `live prompt has ${liveLines.length} significant lines, repo spoken region has ${repoLines.length} — content differs`
      );
    } else {
      const firstDiff = repoLines.findIndex((line, i) => line !== liveLines[i]);
      if (firstDiff !== -1) {
        failures.push(
          `live prompt differs from the repo spoken region at significant line ${firstDiff + 1}:\n  repo: ${repoLines[firstDiff]}\n  live: ${liveLines[firstDiff]}`
        );
      }
    }
  }

  // 3. Disclosure binding: the live greeting must contain the phrase.
  const phrase = business.required_automated_disclosure_phrase;
  if (typeof phrase === "string" && phrase.trim() !== "") {
    if (liveFirstMessage === null) {
      failures.push("live agent response carried no first_message string");
    } else if (!liveFirstMessage.toLowerCase().includes(phrase.toLowerCase())) {
      failures.push(
        `live first_message does not contain the required disclosure phrase ("${phrase}", case-insensitive)`
      );
    }
  }

  console.log(`agent_id: ${business.agent_id}`);
  console.log(`live version_id: ${liveVersionId ?? "(none)"}`);
  console.log(`approved version: ${business.approved_agent_version_id ?? "(none)"}`);
  console.log(`llm: ${String(agent.conversation_config?.agent?.prompt?.llm ?? "(unknown)")}`);
  if (failures.length === 0) {
    console.log("PASS — live agent version, prompt content, and disclosure greeting all match the approved state.");
    return;
  }
  for (const failure of failures) console.error(`FAIL — ${failure}`);
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
